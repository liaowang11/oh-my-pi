import { afterEach, expect, test } from "bun:test";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../../src/ui/styles/tools/irc";
import { IrcMessageCard } from "../../../src/ui/tools/irc";
import { ircMessage } from "../../../src/ui/transcript/messages/async-cards";

const originalTheme = currentTheme();
afterEach(() => setCurrentTheme(originalTheme));

test("IRC message cards use the active preset's directional glyphs in native and terminal headings", () => {
	const theme = loadThemeSync("dark", { symbolPreset: "nerd" });
	setCurrentTheme(theme);
	const env = staticEnvironment(theme);
	createRoot(dispose => {
		try {
			const node = IrcMessageCard({ message: { kind: "relay", from: "Anna", to: "Ben" } });
			if (!isUiNode(node)) throw new Error("Expected an IRC message card");
			expect(describeTree(node, env)).toMatchObject({
				k: "card",
				p: { role: "omp.irc.relay", head: [{ s: "toolTitle strong", t: "IRC Anna  Ben" }] },
			});
			const ascii = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
			expect(paintNode(ascii, node, 100).rows.map(row => Bun.stripANSI(row))).toEqual(["# IRC Anna -> Ben"]);
		} finally {
			dispose();
		}
	});
});

/** A delivered `irc:incoming` message as the transcript draws it: its terminal rows and its native node. */
function incoming(details: { from: string; message: string; remote?: boolean }, expanded: boolean, width = 100) {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "unicode" }));
	return createRoot(dispose => {
		try {
			const node = IrcMessageCard({ message: ircMessage("irc:incoming", details, 1)!, expanded: () => expanded });
			if (!isUiNode(node)) throw new Error("Expected an IRC message card");
			const painted = paintNode(env, node, width).rows;
			return { painted, rows: painted.map(row => Bun.stripANSI(row).trimEnd()), native: describeTree(node, env) };
		} finally {
			dispose();
		}
	});
}

test("a message from another session stays on one line until expanded", () => {
	const details = {
		from: "release notes",
		message: "\nFirst line of a message\n\n**Second line**\nLast line",
		remote: true,
	};
	const collapsed = incoming(details, false);
	expect(collapsed.rows).toHaveLength(1);
	expect(collapsed.rows[0]).toMatch(/^IRC \S+ @release notes: First line of a message$/);
	expect(collapsed.native).toMatchObject({ k: "card", p: { preview: { lines: 0 } } });
	const narrow = incoming(details, false, 30);
	expect(narrow.rows).toHaveLength(1);
	expect(narrow.rows[0]).toEndWith("…");
	const expanded = incoming(details, true).rows.join("\n");
	expect(expanded).toContain("Second line");
	expect(expanded).toContain("Last line");
	// A message between this session's own agents keeps its three-line preview.
	const local = incoming({ from: "Worker", message: "one\ntwo\nthree\nfour" }, false).rows.join("\n");
	expect(local).toContain("three");
	expect(local).toContain("… +1 more line");
});

test("a message from another session cannot send terminal controls", () => {
	const attack = "\x1b]0;PWNED\x07\x1b]52;c;SGVsbG8=\x07\x1b[31mpeer\x1b[0m\rreturn\n**second line**";
	const { painted, rows, native } = incoming({ from: attack, message: attack, remote: true }, true, 200);
	const terminal = painted.join("\n");
	expect(terminal).not.toContain("\x1b]");
	expect(terminal).not.toContain("PWNED");
	expect(terminal).not.toContain("SGVsbG8=");
	expect(rows.join("\n")).toContain("peer return");
	expect(rows.join("\n")).toContain("second line");
	const sent = JSON.stringify(native);
	expect(sent).not.toContain("\\u001b");
	expect(sent).not.toContain("\\r");
	expect(sent).not.toContain("PWNED");
});
