import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { PlanModeState } from "@oh-my-pi/pi-coding-agent/plan-mode/state";
import type { AgentSession, AgentSessionEvent, PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as messagingHost from "@oh-my-pi/pi-coding-agent/session/messaging-host";
import type { TextOutputSink } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import type { PlanProposalHandler } from "@oh-my-pi/pi-coding-agent/tools/resolve";

function makeAssistantMessage(text: string): AssistantMessage {
	const timestamp = Date.now();
	const usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage,
		timestamp,
	};
}

interface DelayedSession {
	session: AgentSession;
	promptStarted: Promise<void>;
	resolvePrompt: () => void;
	getPlanModeAtPrompt: () => PlanModeState | undefined;
	getTextOutputCommitted: () => boolean;
	getModeChanges: () => Array<{ mode: string; data?: Record<string, unknown> }>;
	getPlanProposalHandler: () => PlanProposalHandler | undefined;
	getCurrentPlanMode: () => PlanModeState | undefined;
	emit: (event: AgentSessionEvent) => void;
	getAbortCalls: () => number;
}

function createDelayedSession(
	finalMessage: AssistantMessage,
	options: { defaultPlanMode?: boolean } = {},
): DelayedSession {
	const messages: AssistantMessage[] = [];
	const { promise: promptStarted, resolve: markPromptStarted } = Promise.withResolvers<void>();
	const { promise: promptReleased, resolve: resolvePrompt } = Promise.withResolvers<void>();
	let advisorDrainPrepared = false;
	let planModeState: PlanModeState | undefined;
	let planModeAtPrompt: PlanModeState | undefined;
	let enabledToolNames = ["read"];
	const modeChanges: Array<{ mode: string; data?: Record<string, unknown> }> = [];
	let planProposalHandler: PlanProposalHandler | undefined;
	let subscriber: ((event: AgentSessionEvent) => void) | undefined;
	let textOutputCommitted = true;
	let abortCalls = 0;

	const session = {
		state: { messages },
		getLastAssistantMessage: () => messages.findLast(message => message.role === "assistant"),
		sessionManager: {
			getHeader: () => undefined,
			buildSessionContext: () => ({ messages: [] }),
			getEntries: () => [],
			onPersistenceError: () => () => {},
			onPersistenceNotice: () => () => {},
			appendModeChange: (mode: string, data?: Record<string, unknown>) => {
				modeChanges.push({ mode, data });
				return "mode-change";
			},
		},
		settings: Settings.isolated({
			"plan.enabled": true,
			"plan.defaultOnStartup": options.defaultPlanMode === true,
		}),
		model: undefined,
		isStreaming: false,
		getPlanReferencePath: () => "",
		getEnabledToolNames: () => enabledToolNames,
		hasBuiltInTool: (name: string) => name === "write",
		setActiveToolsByName: async (names: string[]) => {
			enabledToolNames = names;
		},
		getPlanModeState: () => planModeState,
		setPlanModeState: (state: PlanModeState | undefined) => {
			planModeState = state;
		},
		preparePlanForReview: async (title: string) => {
			const details = { planFilePath: `local://${title}-plan.md`, title, planExists: true };
			return { content: [{ type: "text" as const, text: "Plan ready for review." }], details };
		},
		setPlanProposalHandler: (handler: PlanProposalHandler | null) => {
			planProposalHandler = handler ?? undefined;
		},
		resolveRoleModelWithThinking: () => ({
			model: undefined,
			thinkingLevel: undefined,
			explicitThinkingLevel: false,
		}),
		extensionRunner: undefined,
		markPlanInternalAbortPending: () => {},
		clearPlanInternalAbortPending: () => {},
		abort: async () => {
			abortCalls++;
		},
		setTextOutput: (sink: TextOutputSink) => {
			textOutputCommitted = sink === "committed";
		},
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			subscriber = listener;
			return () => {};
		},
		prompt: async () => {
			planModeAtPrompt = planModeState;
			if (advisorDrainPrepared) throw new Error("headless advisor delivery armed before prompt completion");
			markPromptStarted();
			await promptReleased;
			messages.push(finalMessage);
			return true;
		},
		disableStopTimeTodoReminders: () => {},
		waitForRunEnd: async () => {},
		prepareForHeadlessAdvisorDrain: () => {
			advisorDrainPrepared = true;
		},
		waitForIdle: async () => {},
		waitForAdvisorCatchup: async () => {
			if (!advisorDrainPrepared) throw new Error("advisor catch-up started before headless delivery was armed");
		},
		dispose: async () => {},
	} as unknown as AgentSession;

	return {
		session,
		promptStarted,
		resolvePrompt,
		getPlanModeAtPrompt: () => planModeAtPrompt,
		getModeChanges: () => modeChanges,
		getPlanProposalHandler: () => planProposalHandler,
		getTextOutputCommitted: () => textOutputCommitted,
		getCurrentPlanMode: () => planModeState,
		emit: event => subscriber?.(event),
		getAbortCalls: () => abortCalls,
	};
}

function createExtensionCommandSession(
	finalMessage: AssistantMessage,
	command: (actions: ExtensionActions, nestedTurn: Promise<void>) => Promise<void>,
): DelayedSession {
	const delayed = createDelayedSession(finalMessage);
	const nestedPrompt = delayed.session.prompt.bind(delayed.session);
	const { promise: nestedTurn, resolve: finishNestedTurn } = Promise.withResolvers<void>();
	let extensionActions: ExtensionActions | undefined;
	const sendNestedMessage = async (): Promise<void> => {
		delayed.emit({ type: "agent_start" });
		await nestedPrompt("nested prompt");
		delayed.emit({ type: "message_end", message: finalMessage });
		delayed.emit({ type: "agent_end", messages: [finalMessage] });
		finishNestedTurn();
	};
	Object.assign(delayed.session, {
		messaging: {},
		agent: { hasQueuedMessages: () => false },
		extensionRunner: {
			initialize: (actions: ExtensionActions) => {
				extensionActions = actions;
			},
			onError: () => {},
			emit: async () => {},
		},
		sendUserMessage: sendNestedMessage,
		sendCustomMessage: async () => {
			await sendNestedMessage();
			return true;
		},
		prompt: async (_text: string, options?: PromptOptions) => {
			if (!extensionActions) throw new Error("extensions not initialized");
			options?.onPromptAdmitted?.();
			await command(extensionActions, nestedTurn);
			return false;
		},
		waitForIdle: async () => {},
	});
	vi.spyOn(messagingHost, "bindSessionMessaging").mockResolvedValue({
		ready: () => {},
		stopReceiving: () => {},
		dispose: async () => {},
	});
	return delayed;
}

describe("print mode working indicator", () => {
	let stderrOutput: string[];
	let stdoutOutput: string[];
	let stdoutEvents: Array<"write" | "flush">;

	beforeEach(() => {
		stderrOutput = [];
		stdoutOutput = [];
		stdoutEvents = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
			stderrOutput.push(String(chunk));
			return true;
		});
		vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
			const chunk = args[0];
			if (typeof chunk === "string") {
				stdoutOutput.push(chunk);
				if (chunk.length > 0) stdoutEvents.push("write");
			}
			const last = args[args.length - 1];
			if (typeof last === "function") {
				stdoutEvents.push("flush");
				last();
			}
			return true;
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("prints the nested answer when an extension command finishes locally after its user-message turn", async () => {
		const delayed = createExtensionCommandSession(makeAssistantMessage("nested answer"), async (actions, turn) => {
			actions.sendUserMessage("answer me");
			await turn;
		});
		const run = runPrintMode(delayed.session, { mode: "text", initialMessage: "/nested" });
		await delayed.promptStarted;
		delayed.resolvePrompt();

		expect(await run).toBe(0);
		expect(stdoutOutput.join("")).toBe("nested answer\n");
	});

	for (const mode of ["text", "json"] as const) {
		it(`returns a failure for an extension command's nested provider error in ${mode} mode`, async () => {
			const message = makeAssistantMessage("");
			message.stopReason = "error";
			message.errorMessage = "nested provider failure";
			const delayed = createExtensionCommandSession(message, async (actions, turn) => {
				actions.sendUserMessage("answer me");
				await turn;
			});
			const run = runPrintMode(delayed.session, { mode, initialMessage: "/nested" });
			await delayed.promptStarted;
			delayed.resolvePrompt();

			expect(await run).toBe(1);
			if (mode === "text") {
				expect(stdoutOutput.join("")).toBe("");
				expect(stderrOutput.join("")).toContain("nested provider failure");
			} else {
				const events = stdoutOutput
					.join("")
					.split("\n")
					.filter(line => line.length > 0)
					.map(line => JSON.parse(line));
				expect(events).toContainEqual({ type: "message_end", message });
				expect(stderrOutput.join("")).toBe("");
			}
		});
	}

	it("waits for a delayed custom-message turn after the outer extension command has returned", async () => {
		const { promise: outerReturned, resolve: markOuterReturned } = Promise.withResolvers<void>();
		const delayed = createExtensionCommandSession(makeAssistantMessage("delayed nested answer"), async actions => {
			actions.sendMessage(
				{ customType: "test", content: "answer me", display: true, details: undefined, attribution: "agent" },
				{ triggerTurn: true },
			);
			markOuterReturned();
		});
		const run = runPrintMode(delayed.session, { mode: "text", initialMessage: "/nested" });
		await outerReturned;
		delayed.resolvePrompt();

		expect(await run).toBe(0);
		expect(stdoutOutput.join("")).toBe("delayed nested answer\n");
	});

	it.each([
		["genuinely local extension command", false],
		["custom send that starts no turn", true],
	])("does not attribute an agent answer to a %s", async (_name, send) => {
		const delayed = createExtensionCommandSession(makeAssistantMessage("not an answer"), async actions => {
			if (send) {
				actions.sendMessage(
					{ customType: "test", content: "context", display: true, details: undefined, attribution: "agent" },
					{ deliverAs: "aside" },
				);
			}
		});
		vi.spyOn(delayed.session, "sendCustomMessage").mockResolvedValue(false);

		expect(await runPrintMode(delayed.session, { mode: "text", initialMessage: "/context" })).toBe(0);
		expect(stdoutOutput.join("")).toBe("");
		expect(stderrOutput.join("")).not.toContain("failed");
	});

	it("reports a rejected nested send without waiting for a nonexistent turn", async () => {
		const delayed = createExtensionCommandSession(makeAssistantMessage("not an answer"), async actions => {
			actions.sendUserMessage("answer me");
		});
		vi.spyOn(delayed.session, "sendUserMessage").mockRejectedValue(new Error("missing model"));

		expect(await runPrintMode(delayed.session, { mode: "text", initialMessage: "/nested" })).toBe(0);
		expect(stdoutOutput.join("")).toBe("");
		expect(stderrOutput.join("")).toContain("sendUserMessage failed: missing model");
	});
});
