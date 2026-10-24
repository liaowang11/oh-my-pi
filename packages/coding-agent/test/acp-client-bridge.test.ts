import { expect, it } from "bun:test";
import { createAcpClientBridge } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-client-bridge";
import {
	RequestError,
	type AgentSideConnection,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
} from "@oh-my-pi/pi-utils/acp";

it("cancels an ACP permission request on steer and preserves the pending tool-call wire fields", async () => {
	const requests: RequestPermissionRequest[] = [];
	let cancellations = 0;
	let answer: RequestPermissionResponse | undefined = undefined;
	const connection = {
		requestPermissionWithCancel(params: RequestPermissionRequest) {
			requests.push(params);
			const wire = Promise.withResolvers<RequestPermissionResponse>();
			if (answer) wire.resolve(answer);
			return {
				promise: wire.promise,
				cancel() {
					cancellations++;
					wire.reject(RequestError.requestCancelled());
				},
			};
		},
	} as unknown as AgentSideConnection;
	const bridge = createAcpClientBridge(connection, "session-1", {});
	const { requestPermission } = bridge;
	if (!requestPermission) throw new Error("Missing ACP permission bridge");
	const toolCall = {
		toolCallId: "call-1",
		title: "echo hi",
		kind: "execute",
		status: "pending",
		rawInput: { command: "echo hi" },
		content: [{ type: "content", content: { type: "text", text: "$ echo hi" } }],
	} as const;
	const options = [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" as const }];
	const ask = (signal?: AbortSignal) =>
		requestPermission({ ...toolCall, toolName: "bash", content: [...toolCall.content] }, options, undefined, signal);
	const steer = new AbortController();

	const pending = ask(steer.signal);
	expect(requests.at(-1)?.toolCall).toMatchObject(toolCall);
	steer.abort();
	await expect(pending).resolves.toEqual({ outcome: "cancelled" });
	expect(cancellations).toBe(1);
	await expect(ask(steer.signal)).resolves.toEqual({ outcome: "cancelled" });
	expect(cancellations).toBe(2);

	answer = { outcome: { outcome: "selected", optionId: "allow_once" } };
	await expect(ask()).resolves.toEqual({ outcome: "selected", optionId: "allow_once", kind: "allow_once" });
});

it("sends an AIR client the prompt's reason and defaultToNo as claude-agent-acp does", async () => {
	const requests: RequestPermissionRequest[] = [];
	const connection = {
		requestPermissionWithCancel(params: RequestPermissionRequest) {
			requests.push(params);
			return {
				promise: Promise.resolve({ outcome: { outcome: "selected", optionId: "allow_once" } }),
				cancel: () => {},
			};
		},
	} as unknown as AgentSideConnection;
	const toolCall = {
		toolCallId: "call-1",
		title: "echo hi",
		kind: "execute",
		status: "pending",
		rawInput: { command: "echo hi" },
		toolName: "bash",
	} as const;
	const options = [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" as const }];
	const presentation = { defaultToNo: true, reason: "Critical pattern detected" };
	const airCapabilities = { _meta: { jetbrains: { air: { version: 1, capabilities: [] } } } };

	await createAcpClientBridge(connection, "session-1", airCapabilities).requestPermission!(
		{ ...toolCall, presentation },
		options,
	);
	await createAcpClientBridge(connection, "session-1", airCapabilities).requestPermission!({ ...toolCall }, options);
	await createAcpClientBridge(connection, "session-1", {}).requestPermission!({ ...toolCall, presentation }, options);

	expect(requests[0]._meta).toEqual({
		jetbrains: {
			air: {
				version: 1,
				permission: {
					version: 1,
					title: "echo hi",
					description: "Reason: Critical pattern detected",
					defaultToNo: true,
				},
			},
		},
	});
	expect(requests[0].toolCall).not.toHaveProperty("presentation");
	// Nothing to present, or a client that does not speak AIR: no `_meta`.
	expect(requests[1]._meta).toBeUndefined();
	expect(requests[2]._meta).toBeUndefined();
});
