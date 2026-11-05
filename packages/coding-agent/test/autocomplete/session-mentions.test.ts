import { describe, expect, it } from "bun:test";
import type { MentionItem } from "../../src/autocomplete/mentions";
import type { SessionMentionCandidate } from "@oh-my-pi/pi-coding-agent/autocomplete/prompt-actions";
import { createPromptActionAutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/prompt-actions";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";

function providerWithSessions(sessions: SessionMentionCandidate[]) {
	return createPromptActionAutocompleteProvider({
		commands: [],
		basePath: "/nonexistent-omp-session-mentions",
		sessionMentions: async () => sessions,
		keybindings: KeybindingsManager.inMemory(),
		copyCurrentLine: () => {},
		copyPrompt: () => {},
		undo: () => {},
		moveCursorToMessageEnd: () => {},
		moveCursorToMessageStart: () => {},
		moveCursorToLineStart: () => {},
		moveCursorToLineEnd: () => {},
	});
}

async function peerRows(sessions: SessionMentionCandidate[], line: string): Promise<MentionItem[]> {
	const provider = providerWithSessions(sessions);
	const snapshot = await provider.getMentionSuggestions([line], 0, line.length);
	return (snapshot?.items ?? []).filter(item => item.category === "chat") as MentionItem[];
}

describe("session mention autocomplete in the unified @ palette", () => {
	it("lists messaging peers as chat rows that insert @name, quoting names that need it", async () => {
		const sessions = [
			{ name: "release notes", cwd: "/project" },
			{ name: 'release "draft"', cwd: "/draft" },
			{ name: "release-bot", cwd: "/bot" },
		];
		const provider = providerWithSessions(sessions);
		const line = "tell @rele and wait";
		const caret = "tell @rele".length;
		const snapshot = await provider.getMentionSuggestions([line], 0, caret);
		if (!snapshot) throw new Error("expected a mention snapshot");
		const byName = (name: string) => snapshot.items.find(item => item.label === name);
		const notes = byName("release notes");
		expect(notes?.category).toBe("chat");
		expect(notes?.insertText).toBe('@"release notes"');
		expect(notes?.description).toBe("session · /project");
		expect(byName("release-bot")?.insertText).toBe("@release-bot");
		expect(byName('release "draft"')?.insertText).toBe('@"release \\"draft\\""');

		const applied = provider.applyMentionCompletion([line], 0, caret, notes!, snapshot.prefix);
		expect(applied.lines).toEqual(['tell @"release notes"  and wait']);
		expect(applied.cursorCol).toBe('tell @"release notes" '.length);
	});

	it("lists every peer under the @chat: scope", async () => {
		const rows = await peerRows(
			[
				{ name: "alpha", cwd: "/a" },
				{ name: "beta", cwd: "/b" },
			],
			"@chat:",
		);
		expect(
			rows
				.map(row => row.insertText)
				.filter(token => token.startsWith("@"))
				.sort(),
		).toEqual(["@alpha", "@beta"]);
	});

	it("lists no peers when the session offers none (subagent view or list policy deny)", async () => {
		expect(await peerRows([], "@chat:")).toEqual([]);
	});

	it("sanitizes and bounds peer labels while keeping the raw name in the inserted token", async () => {
		const attack = "\x1b]0;PWNED\x07\x1b]52;c;SGVsbG8=\x07\x1b[31mpeer\x1b[0m\nrow\rreturn";
		const name = `${attack}${"x".repeat(500)}`;
		const rows = await peerRows([{ name, cwd: name }], "@chat:");
		const item = rows.find(row => row.insertText === `@"${name}"`);
		expect(item).toBeDefined();
		for (const text of [
			item!.label,
			item!.description ?? "",
			item!.pickerItem.label,
			item!.pickerItem.detail ?? "",
		]) {
			expect(text).not.toContain("\x1b");
			expect(text).not.toContain("\n");
			expect(text).not.toContain("\r");
			expect(text.length).toBeLessThan(name.length);
		}
		expect((await peerRows([{ name, cwd: name }], "@PWNED")).some(row => row.insertText === item!.insertText)).toBe(
			true,
		);
	});
});
