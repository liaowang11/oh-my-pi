/**
 * Fork contract: `/schedule` works from ACP. It is advertised to ACP clients, schedules, lists and
 * cancels prompts on the session's scheduler, and reports errors as text instead of falling through
 * as a prompt to the model.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { buildAvailableSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/available-commands";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

async function run(session: AgentSession, text: string) {
	const outputs: string[] = [];
	const result = await executeAcpBuiltinSlashCommand(text, {
		session,
		sessionManager: session.sessionManager,
		settings: session.settings,
		cwd: session.sessionManager.getCwd(),
		output: message => {
			outputs.push(message);
		},
		refreshCommands: () => {},
		reloadPlugins: async () => {},
	});
	return { result, outputs };
}

describe("/schedule over ACP", () => {
	it("is advertised to ACP clients", async () => {
		const session = {
			customCommands: [],
			skills: [],
			sessionManager: { getCwd: () => process.cwd() },
			setSlashCommands() {},
			isSpotlightCompactionAvailable: () => false,
		};
		const commands = await buildAvailableSlashCommands(
			session as never,
			{ plan: true, loop: true, goal: true },
			async () => [],
			"acp",
		);
		expect(commands.some(command => command.name === "schedule")).toBe(true);
	});

	it("schedules, lists and cancels a prompt", async () => {
		const { session } = createTestSession();
		const added = await run(session, "/schedule 2h30m check the deploy");
		expect(added.result).toEqual({ consumed: true });
		expect(session.scheduledPrompts.prompts.map(prompt => prompt.text)).toEqual(["check the deploy"]);
		const dueIn = session.scheduledPrompts.prompts[0]!.dueAt - Date.now();
		expect(dueIn).toBeGreaterThan(2 * 60 * 60_000);
		expect(dueIn).toBeLessThanOrEqual(2.5 * 60 * 60_000);
		expect(added.outputs.join("\n")).toContain("#1");

		const listed = await run(session, "/schedule");
		expect(listed.outputs.join("\n")).toContain("check the deploy");

		const cancelled = await run(session, "/schedule cancel 1");
		expect(cancelled.result).toEqual({ consumed: true });
		expect(session.scheduledPrompts.prompts).toEqual([]);
	});

	it("reports a bad time or a missing prompt without scheduling", async () => {
		const { session } = createTestSession();
		const badTime = await run(session, "/schedule soonish do it");
		expect(badTime.result).toEqual({ consumed: true });
		expect(badTime.outputs.join("\n")).not.toBe("");
		const noText = await run(session, "/schedule 10m");
		expect(noText.result).toEqual({ consumed: true });
		expect(noText.outputs.join("\n")).toContain("Write the prompt after the time");
		expect(session.scheduledPrompts.prompts).toEqual([]);
	});
});
