import { describe, expect, test } from "bun:test";
import * as os from "node:os";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { CronJob } from "../../../src/tools/details/cron";
import "../../../src/ui/tools";
import { ToolCall, type ToolCallResult } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));

function job(id: string, overrides: Partial<CronJob> = {}): CronJob {
	return {
		id,
		expression: "0 9 * * 1-5",
		prompt: "Check the build",
		recurring: true,
		durable: false,
		createdAt: 0,
		nextFireAt: 1_800_000_000_000,
		...overrides,
	};
}

/** What the transcript shows for a cron call, its presenter found by tool name. */
function rows(name: string, args: unknown, result?: ToolCallResult, expanded = false, width = 200): string[] {
	const call = new ToolCall({ id: `${name}-1`, name, args });
	try {
		if (result) call.updateResult(result, false);
		call.setExpanded(expanded);
		return plainToolRows(call, env, width);
	} finally {
		call.dispose();
	}
}

const done = (text: string, details: unknown): ToolCallResult => ({ content: [{ type: "text", text }], details });

describe("cron tool cards", () => {
	test("pending create and delete calls shorten home paths in their arguments", () => {
		const privatePath = `${os.homedir()}/private/schedule`;
		const create = rows("cron_create", { expression: privatePath, prompt: "p", recurring: false }).join("\n");
		const remove = rows("cron_delete", { id: privatePath }).join("\n");
		expect(create).toContain("Cron create: ~/private/schedule");
		expect(create).toContain("one-shot");
		expect(create).toContain("session-only");
		expect(remove).toContain("Cron delete: ~/private/schedule");
		expect(create + remove).not.toContain(os.homedir());
	});

	test("a created job shows its schedule, next run and lifetime over one row with its id and prompt", () => {
		const created = job("job-1", {
			prompt: `Read ${os.homedir()}/notes\nthen \x1b]0;PWNED\x07report`,
			durable: true,
			expiresAt: 1_900_000_000_000,
		});
		const shown = rows("cron_create", { expression: created.expression }, done("Scheduled.", created));
		expect(shown).toHaveLength(2);
		expect(shown[0]).toContain("Cron create: 0 9 * * 1-5");
		expect(shown[0]).toContain(`next ${new Date(created.nextFireAt).toLocaleString()}`);
		expect(shown[0]).toContain("recurring");
		expect(shown[0]).toContain("durable");
		expect(shown[0]).toContain(`expires ${new Date(created.expiresAt!).toLocaleString()}`);
		expect(shown[1]!.trim()).toBe("job-1 Read ~/notes then report");
	});

	test("a job list stays at eight rows until expanded", () => {
		const jobs = Array.from({ length: 10 }, (_, i) => job(`job-${i}`));
		const result = done("…", { jobs });
		const collapsed = rows("cron_list", {}, result);
		expect(collapsed[0]).toContain("Cron list: 10 jobs");
		expect(collapsed.filter(row => row.includes("Check the build"))).toHaveLength(8);
		expect(collapsed.at(-1)).toContain("2 more jobs");
		const expanded = rows("cron_list", {}, result, true);
		expect(expanded.filter(row => row.includes("Check the build"))).toHaveLength(10);
		expect(expanded.join("\n")).not.toContain("more jobs");
		expect(rows("cron_list", {}, done("…", { jobs: [job("only")] }))[0]).toContain("Cron list: 1 job");
	});

	test("a delete says whether the job existed", () => {
		const args = { id: "job-1" };
		expect(rows("cron_delete", args, done("Deleted job-1.", { deleted: true }))).toEqual([
			expect.stringMatching(/Cron delete: job-1 deleted$/),
		]);
		expect(rows("cron_delete", args, done("No job found for job-1.", { deleted: false }))).toEqual([
			expect.stringMatching(/Cron delete: job-1 not found$/),
		]);
	});

	test("a failed call keeps what was asked and shows its error without home paths", () => {
		const shown = rows(
			"cron_create",
			{ expression: "61 * * * *" },
			{ content: [{ type: "text", text: `Invalid minute in ${os.homedir()}/cron.json` }], isError: true },
		).join("\n");
		expect(shown).toContain("Cron create: 61 * * * *");
		expect(shown).toContain("Invalid minute in ~/cron.json");
	});
});
