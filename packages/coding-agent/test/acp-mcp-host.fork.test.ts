import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getConfigRootDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, McpServer, SessionNotification } from "@oh-my-pi/pi-utils/acp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

interface HttpMcpFixtureOptions {
	name: string;
	tools: string[];
	resources?: Array<{ uri: string; name?: string; text: string }>;
}

interface HttpMcpFixture {
	url: string;
	requests: string[];
	stop: () => Promise<void>;
}

function startHttpMcpFixture(options: HttpMcpFixtureOptions): HttpMcpFixture {
	const requests: string[] = [];
	const resourcesByUri = new Map((options.resources ?? []).map(resource => [resource.uri, resource]));
	const server = Bun.serve({
		port: 0,
		fetch: async request => {
			if (request.method !== "POST") return new Response(null, { status: 405 });
			const body = (await request.json()) as {
				id?: string | number;
				method?: string;
				params?: { uri?: string; name?: string };
			};
			const method = body.method ?? "";
			requests.push(method);
			if (body.id === undefined) return new Response(null, { status: 202 });

			switch (method) {
				case "initialize":
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: {
							protocolVersion: "2025-03-26",
							capabilities: {
								tools: {},
								...(options.resources ? { resources: {} } : {}),
							},
							serverInfo: { name: options.name, version: "1.0.0" },
						},
					});
				case "tools/list":
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: {
							tools: options.tools.map(name => ({
								name,
								description: `${name} on ${options.name}`,
								inputSchema: { type: "object", properties: {} },
							})),
						},
					});
				case "tools/call":
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: {
							content: [{ type: "text", text: `${options.name}:${body.params?.name ?? ""}` }],
						},
					});
				case "resources/list":
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: {
							resources: (options.resources ?? []).map(resource => ({
								uri: resource.uri,
								name: resource.name ?? resource.uri,
							})),
						},
					});
				case "resources/templates/list":
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: { resourceTemplates: [] },
					});
				case "resources/read": {
					const uri = body.params?.uri ?? "";
					const entry = resourcesByUri.get(uri);
					if (!entry) {
						return Response.json({
							jsonrpc: "2.0",
							id: body.id,
							error: { code: -32602, message: `Unknown resource: ${uri}` },
						});
					}
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: { contents: [{ uri, text: entry.text }] },
					});
				}
				default:
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						error: { code: -32601, message: `Method not found: ${method}` },
					});
			}
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/mcp`,
		requests,
		stop: () => server.stop(true),
	};
}

const TEST_MODEL = buildModel({
	id: "acp-mcp-host-test",
	name: "ACP MCP Host Test",
	api: "anthropic-messages",
	provider: "test-provider",
	baseUrl: "http://127.0.0.1:9999/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4_096,
} as ModelSpec<Api>) as Model<Api>;

function readResultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map(part => part.text)
		.join("\n");
}

function mcpClientConfig(name: string, url: string): McpServer {
	return { name, type: "http", url, headers: [] };
}

describe("ACP MCP host discovery and session wiring", () => {
	let tempRoot: TempDir;
	let agentDir: string;
	let projectDir: string;
	let originalHome: string | undefined;
	let originalAgentDir: string | undefined;
	let restoreHome: () => void;
	const fallbackAgentDir = path.join(getConfigRootDir(), "agent");
	const servers: HttpMcpFixture[] = [];
	const agents: AcpAgent[] = [];
	const settingsList: Settings[] = [];
	const authStorages: AuthStorage[] = [];

	beforeEach(async () => {
		MCPManager.resetForTests();
		InternalUrlRouter.resetForTests();
		tempRoot = await TempDir.create("@pi-acp-mcp-host-");
		agentDir = tempRoot.join("agent");
		projectDir = tempRoot.join("project");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(projectDir, { recursive: true });
		originalHome = process.env.HOME;
		originalAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.HOME = tempRoot.path();
		const homeSpy = spyOn(os, "homedir").mockReturnValue(tempRoot.path());
		restoreHome = () => homeSpy.mockRestore();
		setAgentDir(agentDir);
		clearFsCache();
	});

	afterEach(async () => {
		for (const agent of agents.splice(0).reverse()) {
			await agent.dispose();
		}
		for (const settings of settingsList.splice(0)) {
			settings.cancelPendingSaves();
		}
		for (const authStorage of authStorages.splice(0)) {
			authStorage.close();
		}
		for (const server of servers.splice(0)) {
			await server.stop();
		}
		restoreHome();
		clearFsCache();
		MCPManager.resetForTests();
		InternalUrlRouter.resetForTests();
		setAgentDir(originalAgentDir ?? fallbackAgentDir);
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		await tempRoot.remove();
	});

	function createFixture(options: HttpMcpFixtureOptions): HttpMcpFixture {
		const fixture = startHttpMcpFixture(options);
		servers.push(fixture);
		return fixture;
	}

	function createTestHarness(settingsOverrides: Record<string, unknown> = {}) {
		const updates: SessionNotification[] = [];
		const abortController = new AbortController();
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime(TEST_MODEL.provider, "test-key");
		authStorages.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage);
		const sessions = new Map<string, AgentSession>();
		const settings = Settings.isolated({
			"mcp.startupTimeoutMs": 0,
			...settingsOverrides,
		});
		settingsList.push(settings);

		const connection = {
			sessionUpdate: async (notification: SessionNotification) => {
				updates.push(notification);
			},
			extNotification: async () => {},
			requestPermissionWithCancel: () => ({
				promise: Promise.resolve({ outcome: { outcome: "cancelled" } }),
				cancel: () => {},
			}),
			signal: abortController.signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;

		const agent = new AcpAgent(connection, async cwd => {
			const created = await createAgentSession({
				...bareSessionOptions(),
				cwd,
				agentDir,
				model: TEST_MODEL,
				authStorage,
				modelRegistry,
				rules: [],
				bindProcessState: false,
				sessionManager: SessionManager.inMemory(cwd),
				settings,
			});
			sessions.set(created.session.sessionId, created.session);
			return { session: created.session, setToolUIContext: created.setToolUIContext };
		});
		agents.push(agent);

		return {
			agent,
			updates,
			sessions,
			chunkText: (sessionId: string, from = 0) =>
				updates
					.slice(from)
					.filter(n => n.sessionId === sessionId && n.update.sessionUpdate === "agent_message_chunk")
					.map(n => {
						const content = (n.update as { content?: { type?: string; text?: string } }).content;
						return content?.type === "text" ? (content.text ?? "") : "";
					})
					.join("\n"),
		};
	}

	async function writeProjectMcp(mcpServers: Record<string, { type: "http"; url: string }>): Promise<void> {
		clearFsCache();
		await Bun.write(path.join(projectDir, ".omp", "mcp.json"), JSON.stringify({ mcpServers }, null, 2));
	}

	it("preserves default isolation by ignoring on-disk MCP configs when acp.discoverMcp is false", async () => {
		const diskServer = createFixture({ name: "roam", tools: ["ping_roam"] });
		await writeProjectMcp({ roam: { type: "http", url: diskServer.url } });

		const harness = createTestHarness();
		const created = await harness.agent.newSession({ cwd: projectDir, mcpServers: [] });
		const session = harness.sessions.get(created.sessionId)!;

		expect(diskServer.requests).toEqual([]);
		expect(session.getAllToolNames().some(name => name.startsWith("mcp__"))).toBe(false);
		expect(session.getEvalBoundToolNames()).toEqual([]);
	});

	it("discovers project MCP configs and binds eval namespaces when acp.discoverMcp and mcp.evalNamespaces are true", async () => {
		const diskServer = createFixture({ name: "roam", tools: ["ping_roam"] });
		await writeProjectMcp({ roam: { type: "http", url: diskServer.url } });

		const enabledHarness = createTestHarness({
			"acp.discoverMcp": true,
			"mcp.evalNamespaces": true,
		});
		const created = await enabledHarness.agent.newSession({ cwd: projectDir, mcpServers: [] });
		const session = enabledHarness.sessions.get(created.sessionId)!;

		expect(session.getActiveToolNames()).not.toContain("mcp__roam_ping_roam");
		expect(session.getEvalBoundToolNames()).toEqual(["mcp__roam_ping_roam"]);
		expect(session.getAdvertisedEvalPreludes().some(prelude => prelude.name === "roam")).toBe(true);

		const noProjectHarness = createTestHarness({
			"acp.discoverMcp": true,
			"mcp.evalNamespaces": true,
			"mcp.enableProjectConfig": false,
		});
		const projectOffServer = createFixture({ name: "roam_off", tools: ["ping_off"] });
		await writeProjectMcp({ roam_off: { type: "http", url: projectOffServer.url } });
		const noProjectSession = await noProjectHarness.agent.newSession({ cwd: projectDir, mcpServers: [] });
		const disabledSession = noProjectHarness.sessions.get(noProjectSession.sessionId)!;

		expect(projectOffServer.requests).toEqual([]);
		expect(disabledSession.getEvalBoundToolNames()).toEqual([]);
	});

	it("lets client-declared servers win on name collisions while keeping non-colliding on-disk servers", async () => {
		const diskShared = createFixture({ name: "shared-disk", tools: ["disk_tool"] });
		const diskOnly = createFixture({ name: "disk-only", tools: ["disk_only_tool"] });
		const clientShared = createFixture({ name: "shared-client", tools: ["client_tool"] });
		await writeProjectMcp({
			shared: { type: "http", url: diskShared.url },
			disk_only: { type: "http", url: diskOnly.url },
		});

		const harness = createTestHarness({ "acp.discoverMcp": true });
		const created = await harness.agent.newSession({
			cwd: projectDir,
			mcpServers: [mcpClientConfig("shared", clientShared.url)],
		});
		const session = harness.sessions.get(created.sessionId)!;
		const enabled = session.getEnabledToolNames();

		expect(diskShared.requests).toEqual([]);
		expect(enabled).toContain("mcp__shared_client_tool");
		expect(enabled).not.toContain("mcp__shared_disk_tool");
		expect(enabled).toContain("mcp__disk_only_tool");
	});

	it("reloads edited on-disk MCP configs on /mcp reload while keeping client-declared servers", async () => {
		const diskOne = createFixture({ name: "disk-one", tools: ["one_tool"] });
		const diskTwo = createFixture({ name: "disk-two", tools: ["two_tool"] });
		const clientSrv = createFixture({ name: "client-srv", tools: ["client_tool"] });
		await writeProjectMcp({ disk_one: { type: "http", url: diskOne.url } });

		const harness = createTestHarness({ "acp.discoverMcp": true });
		const created = await harness.agent.newSession({
			cwd: projectDir,
			mcpServers: [mcpClientConfig("client_srv", clientSrv.url)],
		});
		const session = harness.sessions.get(created.sessionId)!;
		expect(session.getEnabledToolNames()).toContain("mcp__disk_one_one_tool");
		expect(session.getEnabledToolNames()).toContain("mcp__client_srv_client_tool");
		expect(session.getEnabledToolNames()).not.toContain("mcp__disk_two_two_tool");

		await Bun.write(
			path.join(projectDir, ".omp", "mcp.json"),
			JSON.stringify(
				{
					mcpServers: {
						disk_one: { type: "http", url: diskOne.url },
						disk_two: { type: "http", url: diskTwo.url },
					},
				},
				null,
				2,
			),
		);
		const fromIndex = harness.updates.length;
		const response = await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "/mcp reload" }],
		});

		expect(response.stopReason).toBe("end_turn");
		expect(harness.chunkText(created.sessionId, fromIndex)).toContain("reloaded");
		const reloadedTools = session.getEnabledToolNames();
		expect(reloadedTools).toContain("mcp__client_srv_client_tool");
		expect(reloadedTools).toContain("mcp__disk_one_one_tool");
		expect(reloadedTools).toContain("mcp__disk_two_two_tool");
	});

	it("/mcp list, test, disable, and remove see the servers the session discovered and the client declared", async () => {
		const discovered = createFixture({ name: "discovered", tools: ["probe"] });
		const client = createFixture({ name: "client", tools: ["client_tool"] });
		// A Claude-format root `.mcp.json`: found by discovery, not by OMP's own mcp.json paths.
		clearFsCache();
		await Bun.write(
			path.join(projectDir, ".mcp.json"),
			JSON.stringify({ mcpServers: { from_root: { type: "http", url: discovered.url } } }),
		);

		const harness = createTestHarness({ "acp.discoverMcp": true });
		const created = await harness.agent.newSession({
			cwd: projectDir,
			mcpServers: [mcpClientConfig("client_srv", client.url)],
		});
		const run = async (text: string) => {
			const from = harness.updates.length;
			await harness.agent.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text }] });
			return harness.chunkText(created.sessionId, from);
		};

		const listed = await run("/mcp list");
		expect(listed).not.toContain("No MCP servers configured");
		expect(listed).toMatch(/^from_root \| http \| enabled \| .* \[project \.mcp\.json\]$/m);
		expect(listed).toMatch(/^client_srv \| http \| enabled \| .* \[acp client\]$/m);

		expect(await run("/mcp test from_root")).toContain('Server "from_root" connected (1 tools).');
		expect(await run("/mcp test client_srv")).toContain('Server "client_srv" connected (1 tools).');

		expect(await run("/mcp remove from_root")).toMatch(/not in OMP's .*config.*\.mcp\.json/);
		expect(await Bun.file(path.join(projectDir, ".mcp.json")).json()).toHaveProperty("mcpServers.from_root");
		expect(await run("/mcp disable client_srv")).toContain("declared by the ACP client");

		// A discovered server toggles through the user override list, and the live session follows at once.
		expect(await run("/mcp disable from_root")).toContain('Server "from_root" disabled');
		expect(await run("/mcp list")).toMatch(/^from_root \| .* \| disabled \| /m);
		expect(await run("/mcp test from_root")).toContain("not found");
		expect(await run("/mcp enable from_root")).toContain('Server "from_root" enabled');
		expect(await run("/mcp list")).toMatch(/^from_root \| http \| enabled \| .* \[project \.mcp\.json\]$/m);
		expect(await run("/mcp test from_root")).toContain('Server "from_root" connected (1 tools).');
	});

	it("wires ACP record.mcpManager into mcp://, skill://, and eval namespace docs with per-session isolation", async () => {
		const mcpServer = createFixture({
			name: "fixture",
			tools: ["ping"],
			resources: [
				{ uri: "test://doc", name: "Test Doc", text: "RESOURCE_BODY_ALPHA" },
				{ uri: "skill://fixture/guide/SKILL.md", name: "Fixture Skill", text: "MCP_SKILL_GUIDE_BETA" },
			],
		});
		const harness = createTestHarness({
			"acp.discoverMcp": false,
			"mcp.evalNamespaces": true,
		});

		const sessionOneCreated = await harness.agent.newSession({
			cwd: projectDir,
			mcpServers: [mcpClientConfig("fixture", mcpServer.url)],
		});
		const sessionOne = harness.sessions.get(sessionOneCreated.sessionId)!;
		const readOne = sessionOne.getToolByName("read")!;

		const mcpResourceResult = await readOne.execute("read-mcp", { path: "mcp://test://doc" });
		expect(readResultText(mcpResourceResult)).toContain("RESOURCE_BODY_ALPHA");

		const mcpSkillResult = await readOne.execute("read-skill", { path: "skill://fixture/guide/SKILL.md" });
		expect(readResultText(mcpSkillResult)).toContain("MCP_SKILL_GUIDE_BETA");

		const helpEvalResult = await readOne.execute("read-help-eval", { path: "help://eval/fixture" });
		expect(readResultText(helpEvalResult)).toContain("test://doc");

		// A concurrent session without MCP servers on the same AcpAgent stays isolated.
		const sessionTwoCreated = await harness.agent.newSession({ cwd: projectDir, mcpServers: [] });
		const sessionTwo = harness.sessions.get(sessionTwoCreated.sessionId)!;
		const readTwo = sessionTwo.getToolByName("read")!;

		await expect(readTwo.execute("read-two-mcp", { path: "mcp://test://doc" })).rejects.toThrow(
			"No MCP manager available",
		);
		expect(readResultText(await readOne.execute("read-one-still-works", { path: "mcp://test://doc" }))).toContain(
			"RESOURCE_BODY_ALPHA",
		);

		// Reconfiguring session 1 to no servers clears its toolSession.mcpManager.
		await harness.agent.loadSession({
			sessionId: sessionOneCreated.sessionId,
			cwd: projectDir,
			mcpServers: [],
		});
		await expect(readOne.execute("read-one-cleared", { path: "mcp://test://doc" })).rejects.toThrow(
			"No MCP manager available",
		);
	});
});
