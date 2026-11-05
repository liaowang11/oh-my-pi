/**
 * `/tree` re-answer for a past `ask` toolResult (issue #5642).
 *
 * Selecting an `ask` toolResult in the tree must not silently reposition the
 * leaf onto the old answer. `navigateTree()` instead hands back the original
 * form `html` (`reopenAsk`) so the caller can re-open the form, then a
 * follow-up call with `reanswerAskResult` branches a *new* sibling toolResult
 * off the same `ask` toolCall — leaving the original answer's branch intact.
 *
 * The two-phase protocol is opt-in via `allowAskReopen`: only the
 * interactive `/tree` selector understands `reopenAsk`, so every other
 * `navigateTree()` caller (extensions, hooks, ACP, session-extension
 * actions) must keep getting the pre-#5642 plain leaf move instead of
 * silently reporting a successful no-op navigation (review on #5895).
 */
import { describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const TEST_MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;

async function createTestSession(
	options: {
		inMemory?: boolean;
		extensionRunner?: ExtensionRunner;
		obfuscator?: SecretObfuscator;
		beginSessionFork?: () => Promise<void>;
		completeSessionFork?: () => Promise<void>;
	} = {},
) {
	const sessionManager = SessionManager.inMemory();
	const settings = Settings.isolated();
	const modelRegistry = {} as never;
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: TEST_MODEL,
				systemPrompt: ["test"],
				tools: [],
			},
		}),
		sessionManager,
		settings,
		modelRegistry,
		extensionRunner: options.extensionRunner,
		obfuscator: options.obfuscator,
		beginSessionFork: options.beginSessionFork,
		completeSessionFork: options.completeSessionFork,
	});
	return {
		session,
		sessionManager,
		cleanup: () => session.dispose(),
	};
}

function userMsg(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

function assistantMsg(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "anthropic-messages" as const,
		provider: "anthropic",
		model: "test",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

describe("AgentSession tree navigation service lifecycle", () => {
	it("suspends session services before running tree hooks", async () => {
		const order: string[] = [];
		const extensionRunner = {
			hasHandlers: (eventType: string) => eventType === "session_before_tree",
			emit: async () => {
				order.push("hook");
				return undefined;
			},
		} as unknown as ExtensionRunner;
		const ctx = await createTestSession({
			inMemory: true,
			extensionRunner,
			beginSessionFork: async () => {
				order.push("suspend");
			},
			completeSessionFork: async () => {
				order.push("resume");
			},
		});
		try {
			const { session, sessionManager } = ctx;
			const targetId = sessionManager.appendMessage(userMsg("first"));
			sessionManager.appendMessage(assistantMsg("second"));

			await session.navigateTree(targetId);

			expect(order).toEqual(["suspend", "hook", "resume"]);
		} finally {
			await ctx.cleanup();
		}
	});
});
