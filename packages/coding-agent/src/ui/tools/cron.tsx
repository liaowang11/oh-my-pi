/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Scheduled prompts: `cron_create` (the schedule, its next run and lifetime,
 * then the job's id and prompt), `cron_list` (one row per job) and
 * `cron_delete` (the id and whether it existed).
 *
 * Terminal look: `cron` (`src/ui/styles/tools/cron.ts`).
 */
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { type CronJob, type CronToolDetails, cronDisplayLine } from "../../tools/details/cron";
import { shortenEmbeddedPaths } from "../../utils/render-utils";
import type { ToolPresenter, ToolView } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";

type CronOperation = "create" | "list" | "delete";

/** Args of the cron tools (each uses its own subset). */
export interface CronArgs {
	readonly expression?: string;
	readonly recurring?: boolean;
	readonly durable?: boolean;
	readonly id?: string;
}

/** Terminal facts of the `cron` look. */
export type CronTerm = {
	readonly look: "cron";
	/** `Cron create`. */
	readonly title: string;
	/** What the call is about: a schedule, a job id, a job count. */
	readonly subject?: string;
	/** Facts after the subject. */
	readonly facts: readonly string[];
	readonly status: "pending" | "done" | "warning" | "error";
	/** Body rows, one per job. */
	readonly rows: readonly (readonly TspSpan[])[];
};

/** Jobs listed while collapsed. */
export const COLLAPSED_JOBS = 8;

function displayLine(text: string | undefined): string {
	return shortenEmbeddedPaths(cronDisplayLine(text ?? "")).trim();
}

/** How long a job lives: `recurring`, `session-only`, `expires …`. */
function lifetime(job: Pick<CronJob, "recurring" | "durable" | "expiresAt">): string[] {
	const facts = [job.recurring ? "recurring" : "one-shot", job.durable ? "durable" : "session-only"];
	if (job.expiresAt !== undefined) facts.push(`expires ${new Date(job.expiresAt).toLocaleString()}`);
	return facts;
}

function nextRun(job: CronJob): string {
	return `next ${new Date(job.nextFireAt).toLocaleString()}`;
}

function jobRow(job: CronJob): TspSpan[] {
	const facts = [displayLine(job.id), displayLine(job.prompt), nextRun(job), ...lifetime(job)];
	return [{ s: "accent", t: displayLine(job.expression) }, ...facts.map(t => ({ s: "dim", t: ` · ${t}` }))];
}

function cronView(
	op: CronOperation,
	facts: Omit<CronTerm, "look" | "title" | "facts"> & { facts?: string[] },
): ToolView {
	const term: CronTerm = { look: "cron", title: `Cron ${op}`, ...facts, facts: facts.facts ?? [] };
	return {
		head: { title: term.title, target: term.subject || undefined, targetKind: "text", meta: term.facts },
		...(term.status === "error" || term.status === "warning" ? { tone: term.status } : {}),
		preview: { lines: COLLAPSED_JOBS },
		body: term.rows.length > 0 ? term.rows.map((spans, i) => <text key={String(i)} spans={spans} />) : undefined,
		term,
	};
}

function cronPresenter(op: CronOperation): ToolPresenter<CronArgs, CronToolDetails> {
	const asked = (args: CronArgs | undefined) =>
		op === "create" ? displayLine(args?.expression) : op === "delete" ? displayLine(args?.id) : undefined;
	return {
		inline: true,
		merge: true,
		call: args =>
			cronView(op, {
				subject: asked(args),
				facts:
					op === "create"
						? lifetime({ recurring: args?.recurring !== false, durable: args?.durable === true })
						: [],
				status: "pending",
				rows: [],
			}),
		result(result, _state, args) {
			const details = result.details;
			const text = displayLine(resultText(result));
			if (result.isError) {
				const message = text || "Unknown error";
				return cronView(op, { subject: asked(args), status: "error", rows: [[{ s: "error", t: message }]] });
			}
			if (details && "expression" in details) {
				return cronView(op, {
					subject: displayLine(details.expression),
					facts: [nextRun(details), ...lifetime(details)],
					status: "done",
					rows: [
						[
							{ s: "accent", t: displayLine(details.id) },
							{ s: "dim", t: ` ${displayLine(details.prompt)}` },
						],
					],
				});
			}
			if (details && "jobs" in details) {
				const count = details.jobs.length;
				return cronView(op, {
					subject: `${count} ${count === 1 ? "job" : "jobs"}`,
					status: "done",
					rows: details.jobs.map(jobRow),
				});
			}
			if (details && "deleted" in details) {
				return cronView(op, {
					subject: asked(args),
					facts: [details.deleted ? "deleted" : "not found"],
					status: details.deleted ? "done" : "warning",
					rows: [],
				});
			}
			return cronView(op, {
				subject: asked(args),
				status: "done",
				rows: text ? [[{ s: "toolOutput", t: text }]] : [],
			});
		},
	};
}

registerToolPresenter("cron_create", cronPresenter("create"));
registerToolPresenter("cron_list", cronPresenter("list"));
registerToolPresenter("cron_delete", cronPresenter("delete"));
