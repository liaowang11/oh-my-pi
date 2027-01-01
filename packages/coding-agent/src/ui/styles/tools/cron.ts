/** The `cron` look (`cron_create`, `cron_list`, `cron_delete`): a status head, then one row per job. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { COLLAPSED_JOBS, type CronTerm } from "../../tools/cron";
import { expandHint, statusIcon, statusLine } from "./frame";
import { defineToolLook, isExpanded, toolProps } from "./look";

/** Subject characters the head shows. */
const SUBJECT_CHARS = 60;

function paintCron(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as CronTerm | undefined;
	if (!term) return { rows: [] };
	const theme = cx.theme;
	const head = statusLine(theme, {
		glyph:
			term.status === "done" ? theme.fg("accent", theme.symbols.symbol("status.done")) : statusIcon(cx, term.status),
		title: term.title,
		description: term.subject ? truncate(term.subject, SUBJECT_CHARS) : undefined,
		meta: term.facts,
	});
	const shown = isExpanded(props) ? term.rows : term.rows.slice(0, COLLAPSED_JOBS);
	const rows = [head, ...shown.map(spans => `  ${spans.map(span => theme.fg(span.s ?? "text", span.t)).join("")}`)];
	const hidden = term.rows.length - shown.length;
	if (hidden > 0) {
		const more = theme.fg("dim", `${theme.symbols.ellipsis} ${hidden} more ${hidden === 1 ? "job" : "jobs"}`);
		rows.push(`  ${more} ${expandHint(theme)}`);
	}
	return { rows: rows.map(row => truncate(row, cx.width)) };
}

defineToolLook("cron", { paint: paintCron });
