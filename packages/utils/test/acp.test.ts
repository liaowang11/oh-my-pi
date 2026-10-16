import { describe, expect, it } from "bun:test";
import {
	type Agent,
	AgentSideConnection,
	type AnyMessage,
	type Client,
	ClientSideConnection,
	ndJsonStream,
	RequestError,
	RpcConnection,
	schema,
} from "../src/acp";

function transportPair() {
	const leftToRight = new TransformStream<Uint8Array, Uint8Array>();
	const rightToLeft = new TransformStream<Uint8Array, Uint8Array>();
	return {
		left: ndJsonStream(leftToRight.writable, rightToLeft.readable),
		right: ndJsonStream(rightToLeft.writable, leftToRight.readable),
	};
}

function rpcPair() {
	const inbound = new TransformStream<AnyMessage, AnyMessage>();
	const outbound = new TransformStream<AnyMessage, AnyMessage>();
	return {
		stream: { writable: outbound.writable, readable: inbound.readable },
		reader: outbound.readable.getReader(),
		writer: inbound.writable.getWriter(),
	};
}

function agent(prompt: Agent["prompt"]): Agent {
	return {
		initialize: ({ protocolVersion }) => ({ protocolVersion }),
		newSession: async () => ({ sessionId: "session-1" }),
		prompt,
		cancel: async () => {},
	};
}

const permission = { sessionId: "session-1", toolCall: { toolCallId: "tool-1" }, options: [] };

describe("ACP JSON-RPC transport", () => {
	it("round-trips requests, notifications, and errors", async () => {
		const pair = transportPair();
		const updates: unknown[] = [];
		const updateReceived = Promise.withResolvers<void>();
		const client: Client = {
			requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
			sessionUpdate: async update => {
				updates.push(update);
				updateReceived.resolve();
			},
		};
		const clientConnection = new ClientSideConnection(() => client, pair.left);
		const agentConnection = new AgentSideConnection(
			connection =>
				agent(async params => {
					if (params.prompt.length === 0) throw RequestError.invalidParams({ field: "prompt" });
					await connection.requestPermission(permission);
					return { stopReason: "end_turn" };
				}),
			pair.right,
		);

		await expect(clientConnection.initialize({ protocolVersion: 1, clientCapabilities: {} })).resolves.toEqual({
			protocolVersion: 1,
		});
		await agentConnection.sessionUpdate({ sessionId: "session-1", update: { sessionUpdate: "plan", entries: [] } });
		await updateReceived.promise;
		expect(updates).toHaveLength(1);
		await expect(
			clientConnection.prompt({
				sessionId: "session-1",
				prompt: [{ type: "text", text: "nested request" }],
			}),
		).resolves.toEqual({ stopReason: "end_turn" });
		await expect(clientConnection.prompt({ sessionId: "session-1", prompt: [] })).rejects.toMatchObject({
			code: -32602,
			data: { field: "prompt" },
		});
	});

	it("correlates out-of-order responses", async () => {
		const { stream, reader, writer } = rpcPair();
		const connection = new RpcConnection(stream, () => undefined);
		const first = connection.request<string>("first");
		const second = connection.request<string>("second");
		const firstMessage = await reader.read();
		const secondMessage = await reader.read();
		if (firstMessage.done || secondMessage.done || !("id" in firstMessage.value) || !("id" in secondMessage.value))
			throw new Error("Expected requests");
		await writer.write({ jsonrpc: "2.0", id: secondMessage.value.id, result: "two" });
		await writer.write({ jsonrpc: "2.0", id: firstMessage.value.id, result: "one" });
		await expect(Promise.all([first, second])).resolves.toEqual(["one", "two"]);
		reader.releaseLock();
		writer.releaseLock();
	});

	it("decodes split and batched NDJSON frames", async () => {
		const bytes = new TransformStream<Uint8Array, Uint8Array>();
		const output = new TransformStream<Uint8Array, Uint8Array>();
		const stream = ndJsonStream(output.writable, bytes.readable);
		const writer = bytes.writable.getWriter();
		const reader = stream.readable.getReader();
		await writer.write(new TextEncoder().encode('{"jsonrpc":"2.0","method":"a","par'));
		await writer.write(new TextEncoder().encode('ams":{}}\n{"jsonrpc":"2.0","method":"b"}\n'));
		expect(await reader.read()).toMatchObject({ value: { method: "a", params: {} } });
		expect(await reader.read()).toMatchObject({ value: { method: "b" } });
		writer.releaseLock();
		reader.releaseLock();
	});

	it("writes a notification with U+0085/U+2028/U+2029 as one splitlines-safe record", async () => {
		const output = new TransformStream<Uint8Array, Uint8Array>();
		const stream = ndJsonStream(output.writable, new TransformStream<Uint8Array, Uint8Array>().readable);
		const notification: AnyMessage = {
			jsonrpc: "2.0",
			method: "session/update",
			params: { text: `N:\u0085 L:\u2028 P:\u2029`, [`k\u2028`]: "v" },
		};
		const writer = stream.writable.getWriter();
		const reader = output.readable.getReader();
		const [chunk] = await Promise.all([reader.read(), writer.write(notification)]);
		const wire = new TextDecoder().decode(chunk.value);
		expect(wire.endsWith("\n")).toBe(true);
		// Python `str.splitlines()` boundaries, as httpx `iter_lines` uses.
		const records = wire.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/).filter(line => line.length > 0);
		expect(records).toHaveLength(1);
		expect(JSON.parse(records[0])).toEqual(notification);
		writer.releaseLock();
		reader.releaseLock();
	});
	it("drains accepted inbound requests before resolving closed on clean EOF", async () => {
		const { stream, reader, writer } = rpcPair();
		const sessionStarted = Promise.withResolvers<void>();
		const releaseSession = Promise.withResolvers<void>();
		const connection = new RpcConnection(stream, async method => {
			if (method === "initialize") return { protocolVersion: 1 };
			if (method === "session/new") {
				sessionStarted.resolve();
				await releaseSession.promise;
				return { sessionId: "session-1" };
			}
			throw RequestError.methodNotFound(method);
		});
		await writer.write({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
		await writer.write({ jsonrpc: "2.0", id: 2, method: "session/new", params: {} });
		await sessionStarted.promise;
		await writer.close();

		expect((await reader.read()).value).toEqual({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } });

		const closedBeforeDrain = await Promise.race([
			connection.closed.then(() => true),
			Bun.sleep(0).then(() => false),
		]);
		expect(closedBeforeDrain).toBe(false);

		releaseSession.resolve();
		expect((await reader.read()).value).toEqual({ jsonrpc: "2.0", id: 2, result: { sessionId: "session-1" } });
		await connection.closed;
		reader.releaseLock();
	});

	it("still fail-fast closes on read errors without waiting for inbound handlers", async () => {
		const { stream, writer } = rpcPair();
		const started = Promise.withResolvers<void>();
		const hold = Promise.withResolvers<void>();
		const connection = new RpcConnection(stream, async () => {
			started.resolve();
			await hold.promise;
			return {};
		});
		await writer.write({ jsonrpc: "2.0", id: 1, method: "slow" });
		await started.promise;
		await writer.abort(new Error("broken pipe"));
		await connection.closed;
		hold.resolve();
	});

	it("requestCancellable rejects the pending entry, notifies $/cancel_request, and ignores late responses", async () => {
		const { stream, reader, writer } = rpcPair();
		const connection = new RpcConnection(stream, async () => {
			throw RequestError.methodNotFound("unused");
		});

		const { promise, cancel } = connection.requestCancellable<{ outcome: unknown }>("session/request_permission", {
			sessionId: "session-1",
		});

		const requestFrame = await reader.read();
		expect(requestFrame.value).toMatchObject({ jsonrpc: "2.0", method: "session/request_permission" });
		const requestId = (requestFrame.value as { id: number }).id;

		cancel();

		await expect(promise).rejects.toBeInstanceOf(RequestError);
		await expect(promise).rejects.toMatchObject({ code: -32800 });

		const cancelFrame = await reader.read();
		expect(cancelFrame.value).toEqual({
			jsonrpc: "2.0",
			method: "$/cancel_request",
			params: { requestId },
		});

		await writer.write({
			jsonrpc: "2.0",
			id: requestId,
			result: { outcome: { outcome: "selected", optionId: "x" } },
		});
		await Bun.sleep(0);
		expect(connection.signal.aborted).toBe(false);

		cancel();
		await Bun.sleep(0);
		await connection.close();
		reader.releaseLock();
		writer.releaseLock();
	});

	it("requestPermissionWithCancel ends the client's inbound handler via its abort signal", async () => {
		// Cancelling a permission dialog must release the handler so EOF can drain.
		const pair = transportPair();
		const handlerStarted = Promise.withResolvers<void>();
		const handlerEnded = Promise.withResolvers<void>();
		let handlerSignal: AbortSignal | undefined;
		const client: Client = {
			requestPermission(_params, options) {
				handlerSignal = options?.signal;
				handlerStarted.resolve();
				const gate = Promise.withResolvers<void>();
				if (options?.signal?.aborted) gate.resolve();
				else options?.signal?.addEventListener("abort", () => gate.resolve(), { once: true });
				return gate.promise.then(() => {
					handlerEnded.resolve();
					return { outcome: { outcome: "cancelled" as const } };
				});
			},
			sessionUpdate: async () => {},
		};
		new ClientSideConnection(() => client, pair.left);
		const connection = new AgentSideConnection(() => agent(async () => ({ stopReason: "end_turn" })), pair.right);
		const { promise, cancel } = connection.requestPermissionWithCancel(permission);
		await handlerStarted.promise;
		expect(handlerSignal).toBeDefined();

		cancel();
		await handlerEnded.promise;

		await expect(promise).rejects.toBeInstanceOf(RequestError);
		await expect(promise).rejects.toMatchObject({ code: -32800 });
	});

	it("answers a peer $/cancel_request with -32800 on the wire when the dispatcher honors cancellation", async () => {
		// ACP still requires a wire response for cancelled inbound requests.
		const { stream, reader, writer } = rpcPair();
		const handlerAborted = Promise.withResolvers<void>();
		const connection = new RpcConnection(
			stream,
			async (_method: string, _params: unknown, _notification: boolean, signal?: AbortSignal) => {
				signal?.addEventListener("abort", () => handlerAborted.resolve(), { once: true });
				await handlerAborted.promise;
				return {};
			},
			{ honorsInboundCancellation: true },
		);
		await writer.write({ jsonrpc: "2.0", id: 41, method: "session/request_permission" });
		await writer.write({
			jsonrpc: "2.0",
			method: "$/cancel_request",
			params: { requestId: 41 },
		});
		expect((await reader.read()).value).toMatchObject({ id: 41, error: { code: -32800 } });
		await handlerAborted.promise;
		await connection.close();
		writer.releaseLock();
		reader.releaseLock();
	});

	it("keeps an agent request running and answers with its real result after a peer $/cancel_request", async () => {
		// Prompts cancel through session/cancel, not through request cancellation.
		const { stream, reader, writer } = rpcPair();
		const finishPrompt = Promise.withResolvers<void>();
		const promptStarted = Promise.withResolvers<void>();
		new AgentSideConnection(
			() =>
				agent(async () => {
					promptStarted.resolve();
					await finishPrompt.promise;
					return { stopReason: "end_turn" };
				}),
			stream,
		);
		await writer.write({
			jsonrpc: "2.0",
			id: 7,
			method: "session/prompt",
			params: { sessionId: "session-1", prompt: [{ type: "text", text: "hi" }] },
		});
		await promptStarted.promise;
		await writer.write({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 7 } });
		finishPrompt.resolve();
		const response = (await reader.read()).value;
		expect(response).toEqual({ jsonrpc: "2.0", id: 7, result: { stopReason: "end_turn" } });
		writer.releaseLock();
		reader.releaseLock();
	});
	it("withdraws an aborted request with $/cancel_request and ignores its late reply", async () => {
		const toClient = new TransformStream<AnyMessage, AnyMessage>();
		const fromClient = new TransformStream<AnyMessage, AnyMessage>();
		const agent = new AgentSideConnection(
			() => ({
				initialize: params => ({ protocolVersion: params.protocolVersion }),
				newSession: async () => ({ sessionId: "s" }),
				prompt: async () => ({ stopReason: "end_turn" }),
				cancel: async () => {},
			}),
			{ writable: toClient.writable, readable: fromClient.readable },
		);
		const reader = toClient.readable.getReader();
		const writer = fromClient.writable.getWriter();
		const controller = new AbortController();
		const elicitation = agent.unstable_createElicitation(
			{ mode: "form", sessionId: "s", message: "Pick", requestedSchema: { type: "object", properties: {} } },
			controller.signal,
		);
		const sent = await reader.read();
		if (sent.done || !("id" in sent.value) || !("method" in sent.value)) throw new Error("Expected a request");
		expect(sent.value.method).toBe("elicitation/create");

		controller.abort();
		await expect(elicitation).rejects.toMatchObject({ code: -32800 });
		const cancel = await reader.read();
		expect(cancel.value).toEqual({
			jsonrpc: "2.0",
			method: "$/cancel_request",
			params: { requestId: sent.value.id },
		});

		// The client's late answer to the withdrawn request is dropped; the connection keeps working.
		await writer.write({ jsonrpc: "2.0", id: sent.value.id, result: { action: "accept", content: {} } });
		const next = agent.request<string>("ping");
		const ping = await reader.read();
		if (ping.done || !("id" in ping.value)) throw new Error("Expected a request");
		await writer.write({ jsonrpc: "2.0", id: ping.value.id, result: "pong" });
		await expect(next).resolves.toBe("pong");

		// An already-aborted signal rejects without sending anything.
		await expect(agent.request("never", {}, { signal: AbortSignal.abort() })).rejects.toMatchObject({
			code: -32800,
		});
		const probe = agent.request<string>("probe");
		const probeFrame = await reader.read();
		expect(probeFrame.value).toMatchObject({ method: "probe" });
		if (probeFrame.done || !("id" in probeFrame.value)) throw new Error("Expected a request");
		await writer.write({ jsonrpc: "2.0", id: probeFrame.value.id, result: "ok" });
		await expect(probe).resolves.toBe("ok");
		reader.releaseLock();
		writer.releaseLock();
	});

	it("routes session/delete to the agent and answers -32601 when the agent has none", async () => {
		const deleted: string[] = [];
		const connect = (deleteSession?: (params: { sessionId: string }) => Promise<{}>) => {
			const pair = transportPair();
			const client = new ClientSideConnection(
				() => ({
					requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
					sessionUpdate: async () => {},
				}),
				pair.left,
			);
			new AgentSideConnection(
				() => ({
					initialize: params => ({ protocolVersion: params.protocolVersion }),
					newSession: async () => ({ sessionId: "s" }),
					prompt: async () => ({ stopReason: "end_turn" }),
					cancel: async () => {},
					deleteSession,
				}),
				pair.right,
			);
			return client;
		};

		const withDelete = connect(async params => {
			deleted.push(params.sessionId);
			return {};
		});
		await expect(withDelete.deleteSession({ sessionId: "gone" })).resolves.toEqual({});
		expect(deleted).toEqual(["gone"]);
		await expect(connect().deleteSession({ sessionId: "gone" })).rejects.toMatchObject({ code: -32601 });
	});

	it("withdraws an open permission request when its signal aborts", async () => {
		const toClient = new TransformStream<AnyMessage, AnyMessage>();
		const fromClient = new TransformStream<AnyMessage, AnyMessage>();
		const agent = new AgentSideConnection(
			() => ({
				initialize: params => ({ protocolVersion: params.protocolVersion }),
				newSession: async () => ({ sessionId: "s" }),
				prompt: async () => ({ stopReason: "end_turn" }),
				cancel: async () => {},
			}),
			{ writable: toClient.writable, readable: fromClient.readable },
		);
		const reader = toClient.readable.getReader();
		const controller = new AbortController();
		const permission = agent.requestPermission(
			{
				sessionId: "s",
				toolCall: { toolCallId: "call-1", title: "rm -rf build" },
				options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
			},
			controller.signal,
		);
		const sent = await reader.read();
		if (sent.done || !("id" in sent.value) || !("method" in sent.value)) throw new Error("Expected a request");
		expect(sent.value.method).toBe("session/request_permission");

		controller.abort();
		await expect(permission).rejects.toMatchObject({ code: -32800 });
		const cancel = await reader.read();
		expect(cancel.value).toEqual({
			jsonrpc: "2.0",
			method: "$/cancel_request",
			params: { requestId: sent.value.id },
		});
		reader.releaseLock();
	});
});

it.each([
	[schema.zNewSessionResponse, { sessionId: "s" }, { sessionId: 4 }],
	[schema.zPromptResponse, { stopReason: "end_turn" }, { stopReason: "done" }],
	[
		schema.zSessionNotification,
		{ sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
		{ sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text" } } },
	],
] as const)("validates protocol vector %#", (validator, valid, malformed) => {
	expect(validator.safeParse(valid).success).toBe(true);
	expect(validator.safeParse(malformed).success).toBe(false);
});

describe("ACP runtime schemas", () => {
	it("accepts RFD subagent updates and session messages and rejects malformed fields", () => {
		const update = {
			sessionId: "parent",
			update: {
				sessionUpdate: "subagent_update",
				sessionId: "child",
				title: "Inspect",
				description: "Trace labels",
				state: { state: "idle", stopReason: "end_turn" },
			},
		};
		const message = {
			sessionId: "child",
			update: {
				sessionUpdate: "session_message",
				messageId: "child:prompt:1",
				senderSessionId: "parent",
				recipientSessionId: "child",
				content: [{ type: "text", text: "Trace labels" }],
			},
		};
		expect(schema.zSessionNotification.safeParse(update).success).toBe(true);
		expect(schema.zSessionNotification.safeParse(message).success).toBe(true);
		const malformed = [
			{ ...update.update, sessionId: 42 },
			{ ...update.update, title: 42 },
			{ ...update.update, state: "completed" },
			{ ...update.update, state: { state: "idle", stopReason: 1 } },
			{ ...message.update, messageId: undefined },
			{ ...message.update, content: [{ type: "text" }] },
		];
		for (const bad of malformed) {
			expect(schema.zSessionNotification.safeParse({ sessionId: "parent", update: bad }).success).toBe(false);
		}
	});

	it("accepts unstable plan, notice, and compaction updates and rejects malformed fields", () => {
		const valid = [
			{ sessionUpdate: "plan_update", plan: { type: "markdown", planId: "plan-mode", content: "# Plan" } },
			{ sessionUpdate: "plan_update", plan: { type: "file", planId: "p", uri: "file:///plan.md" } },
			{
				sessionUpdate: "plan_update",
				plan: { type: "items", planId: "p", entries: [{ content: "a", priority: "high", status: "pending" }] },
			},
			{ sessionUpdate: "plan_removed", planId: "plan-mode" },
			{ sessionUpdate: "notice", severity: "warning", title: "Fallback", description: "a -> b" },
			{ sessionUpdate: "notice", severity: "info", title: "Retrying" },
			{ sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" },
			{
				sessionUpdate: "compaction_update",
				compactionId: "c1",
				status: "completed",
				summary: [{ type: "text", text: "Summary" }],
			},
			{ sessionUpdate: "compaction_update", compactionId: "c1", status: "failed", error: "boom" },
			{ sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: "Sum" } },
			{ sessionUpdate: "subagent_update", sessionId: "child", capabilities: { cancel: {} } },
			{ sessionUpdate: "subagent_update", sessionId: "child", capabilities: null },
		];
		for (const update of valid) {
			expect(schema.zSessionNotification.safeParse({ sessionId: "s", update }).success).toBe(true);
		}
		const malformed = [
			{ sessionUpdate: "plan_update", plan: { type: "markdown", planId: "p" } },
			{ sessionUpdate: "plan_update", plan: { type: "file", planId: "p", uri: 1 } },
			{ sessionUpdate: "plan_update", plan: { type: "items", planId: "p" } },
			{ sessionUpdate: "plan_update", plan: { type: "markdown", content: "# Plan" } },
			{ sessionUpdate: "plan_update", plan: { type: "html", planId: "p", content: "x" } },
			{ sessionUpdate: "plan_removed" },
			{ sessionUpdate: "notice", severity: "info" },
			{ sessionUpdate: "notice", title: "No severity" },
			{ sessionUpdate: "notice", severity: "info", title: "t", description: 1 },
			{ sessionUpdate: "compaction_update", status: "completed" },
			{ sessionUpdate: "compaction_update", compactionId: "c1" },
			{ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed", summary: [{ type: "text" }] },
			{ sessionUpdate: "compaction_update", compactionId: "c1", status: "failed", error: 1 },
			{ sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text" } },
			{ sessionUpdate: "compaction_summary_chunk", content: { type: "text", text: "Sum" } },
			{ sessionUpdate: "subagent_update", sessionId: "child", capabilities: "cancel" },
		];
		for (const update of malformed) {
			expect(schema.zSessionNotification.safeParse({ sessionId: "s", update }).success).toBe(false);
		}
	});
});
