import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const VISUALS_MARKERS = ["```mermaid", "```svg", "charts it underneath"];

describe("visuals guidance in the system prompt", () => {
	it("is offered to the top-level TUI session only, not to RPC or subagent sessions", async () => {
		await using kit = new LeanSessionKit("omp-sdk-visuals-prompt-");
		const promptFor = async (options: Partial<CreateAgentSessionOptions>) =>
			(await kit.start({ agentDir: kit.dir.join("agent"), ...options })).systemPrompt.join("\n");
		const tui = await promptFor({ hasUI: true, tuiTranscript: true });
		for (const marker of VISUALS_MARKERS) expect(tui).toContain(marker);

		// rpc-ui: a UI for dialogs, but replies are read by the client as text.
		for (const options of [{ hasUI: true }, { hasUI: true, tuiTranscript: true, taskDepth: 1 }]) {
			const prompt = await promptFor(options);
			for (const marker of VISUALS_MARKERS) expect(prompt).not.toContain(marker);
		}
	});

	it("renders a print run's prompt without the TUI-only template branches; the TUI and RPC keep theirs", async () => {
		await using kit = new LeanSessionKit("omp-sdk-print-chrome-");
		// One marker per TUI-only branch the default template gates, so its wording can change freely.
		const systemPromptTemplate = [
			"Branches:",
			"{% if interactiveChrome %}branch:chrome{% endif %}",
			"{% if personality %}branch:personality{% endif %}",
			"{% if renderMermaid or renderSvg or renderEmbeds or autoGraph %}branch:visuals{% endif %}",
			"{% if reactions %}branch:reactions{% endif %}",
		].join("\n");
		const branchesFor = async (options: Partial<CreateAgentSessionOptions>) => {
			const session = await kit.start({ agentDir: kit.dir.join("agent"), systemPromptTemplate, ...options });
			const prompt = session.systemPrompt.join("\n");
			return ["chrome", "personality", "visuals", "reactions"].filter(branch => prompt.includes(`branch:${branch}`));
		};
		expect(await branchesFor({ hasUI: true, tuiTranscript: true })).toEqual([
			"chrome",
			"personality",
			"visuals",
			"reactions",
		]);
		expect(await branchesFor({ printMode: true })).toEqual([]);

		// An RPC client renders replies itself: it keeps the formatting line and personality.
		const rpc = await branchesFor({ hasUI: true });
		expect(rpc).toContain("chrome");
		expect(rpc).toContain("personality");
	});

	it("is offered to an ACP session per figure the user turned on for ACP clients", async () => {
		await using kit = new LeanSessionKit("@omp-sdk-visuals-prompt-acp-");
		const promptFor = async (
			options: Partial<CreateAgentSessionOptions>,
			overrides: Readonly<Record<string, unknown>> = {},
		) =>
			(
				await kit.start({ agentDir: kit.dir.join("agent"), settings: Settings.isolated(overrides), ...options })
			).systemPrompt.join("\n");
		const acpOn = { "acp.renderMermaid": true, "acp.renderSvg": true };

		const both = await promptFor({ hasUI: true, acpTranscript: true }, acpOn);
		expect(both).toContain("```mermaid");
		expect(both).toContain("```svg");
		// Table charts are a TUI-only feature; ACP never invites them.
		expect(both).not.toContain("charts it underneath");

		const mermaidOnly = await promptFor({ hasUI: true, acpTranscript: true }, { "acp.renderMermaid": true });
		expect(mermaidOnly).toContain("```mermaid");
		expect(mermaidOnly).not.toContain("```svg");

		// Off by default, ignored outside ACP, and never reaches ACP subagents.
		const acpDefault = await promptFor({ hasUI: true, acpTranscript: true });
		const rpc = await promptFor({ hasUI: true }, acpOn);
		const subagent = await promptFor({ hasUI: true, acpTranscript: true, taskDepth: 1 }, acpOn);
		for (const prompt of [acpDefault, rpc, subagent]) {
			expect(prompt).not.toContain("```mermaid");
			expect(prompt).not.toContain("```svg");
		}
	});

	it("invites markdown images, never <iframe>, in an ACP session that turned them on", async () => {
		await using kit = new LeanSessionKit("@omp-sdk-visuals-prompt-images-");
		const promptFor = async (
			options: Partial<CreateAgentSessionOptions>,
			overrides: Readonly<Record<string, unknown>> = {},
		) =>
			(
				await kit.start({ agentDir: kit.dir.join("agent"), settings: Settings.isolated(overrides), ...options })
			).systemPrompt.join("\n");
		const acp = await promptFor({ hasUI: true, acpTranscript: true }, { "acp.renderEmbeds": true });
		expect(acp).toContain("`![alt](src)`");
		expect(acp).not.toContain("<img");
		expect(acp).not.toContain("<iframe");

		// Off by default, ignored outside ACP, and never reaches ACP subagents.
		const acpDefault = await promptFor({ hasUI: true, acpTranscript: true });
		const rpc = await promptFor({ hasUI: true }, { "acp.renderEmbeds": true });
		const subagent = await promptFor(
			{ hasUI: true, acpTranscript: true, taskDepth: 1 },
			{ "acp.renderEmbeds": true },
		);
		for (const prompt of [acpDefault, rpc, subagent]) {
			expect(prompt).not.toContain("`![alt](src)`");
		}

		// The TUI keeps its own invitation, iframes included.
		const tui = await promptFor({ hasUI: true, tuiTranscript: true }, { "acp.renderEmbeds": true });
		expect(tui).toContain("<iframe");
	});
});
