/**
 * Contract: an ACP session opts in to idle maintenance. A session left idle
 * over the idle threshold is compacted after the idle delay. The idle recap
 * reaches a client that declares session notices as an info notice; any other
 * client has nowhere to show it, so the model is never asked for one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, ClientCapabilities, SessionNotification } from "@oh-my-pi/pi-utils/acp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { drive, elapse, flush, until, wait } from "./helpers/fake-clock";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const RECAP_SECONDS = 240;
const COMPACTION_SECONDS = 300;

/** Drive a turn of `session` to its result, with the clock standing still from the run's `agent_end` on. */
async function driveTurn<T>(session: Pick<AgentSession, "subscribe">, work: Promise<T>): Promise<T> {
	let ended = false;
	const stop = session.subscribe(event => {
		if (event.type === "agent_end") ended = true;
	});
	try {
		return await drive(work, () => ended);
	} finally {
		stop();
	}
}

describe("ACP idle maintenance", () => {
	let settingsState: SettingsTestState;
	let root: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeEach(async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-acp-idle-"));
		fs.mkdirSync(path.join(root, "cwd"), { recursive: true });
		settingsState = beginSettingsTest();
		setAgentDir(path.join(root, "agent"));
		await Settings.init({ inMemory: true, cwd: root });
		closeSessionIndex();
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
		vi.useFakeTimers();
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await drive(session.dispose());
		vi.useRealTimers();
		vi.restoreAllMocks();
		authStorage.close();
		closeSessionIndex();
		restoreSettingsTestState(settingsState);
		removeSyncWithRetries(root);
	});

	async function startIdleSession(clientCapabilities: ClientCapabilities) {
		const main = createMockModel({ handler: { content: ["Work finished."], usage: { input: 5_000, output: 20 } } });
		const side = createMockModel({ handler: { content: ["Shipping the parser fix; next, run the suite."] } });
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const updates: SessionNotification[] = [];
		const connection = {
			sessionUpdate: async (notification: SessionNotification) => {
				updates.push(notification);
			},
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const agent = new AcpAgent(connection, async sessionCwd => {
			const session = new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
					convertToLlm,
					streamFn: main.stream,
				}),
				sessionManager: SessionManager.create(sessionCwd, path.join(root, "sessions")),
				settings: Settings.isolated({
					"todo.reminders": false,
					// Predictions also run on the side model; keep them out of its call count.
					"composer.predictions": false,
					"recap.idleSeconds": RECAP_SECONDS,
					"compaction.idleEnabled": true,
					"compaction.idleThresholdTokens": 1_000,
					"compaction.idleTimeoutSeconds": COMPACTION_SECONDS,
					// Prefix-free methods (the default) defer to cold resumption; a warm-prefix one runs on the idle timer.
					"compaction.idleMethodOrder": ["soft"],
				}),
				modelRegistry,
				sideStreamFn: side.stream,
			});
			sessions.push(session);
			return session;
		});
		await wait(agent.initialize({ protocolVersion: 1, clientCapabilities }));
		const { sessionId } = await wait(agent.newSession({ cwd: path.join(root, "cwd"), mcpServers: [] }));
		const session = sessions.find(candidate => candidate.sessionId === sessionId)!;
		const compaction = vi.spyOn(session, "runIdleCompaction").mockResolvedValue(undefined);

		await driveTurn(session, agent.prompt({ sessionId, prompt: [{ type: "text", text: "please work" }] }));
		await wait(session.waitForIdle());
		await flush();
		return { side, updates, compaction };
	}

	it("compacts an idle session over the threshold and never requests a recap without session.notices", async () => {
		const { side, compaction } = await startIdleSession({});
		await elapse(COMPACTION_SECONDS * 1000);
		await until(() => compaction.mock.calls.length === 1, "the idle compaction pass");

		expect(side.calls).toHaveLength(0);
	});

	it("sends the idle recap as an info notice to a client that declares session.notices", async () => {
		const { side, updates } = await startIdleSession({ session: { notices: {} } });
		const recapNotices = () => updates.filter(({ update }) => update.sessionUpdate === "notice");
		await elapse(RECAP_SECONDS * 1000);
		await until(() => recapNotices().length === 1, "the idle recap notice");

		expect(side.calls).toHaveLength(1);
		expect(recapNotices()[0].update).toEqual({
			sessionUpdate: "notice",
			severity: "info",
			title: "Recap",
			description: "Shipping the parser fix; next, run the suite.",
		});
	});
});
