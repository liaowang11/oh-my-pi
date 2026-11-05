import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { CoordinationDetails } from "../tools/details/wait";
import type { Settings } from "../config/settings";
import type { MessagingService, SessionCandidate } from "../messaging/service";
import { peerDisplayText } from "../messaging/names";
import { IrcBus } from "./bus";
import { type AgentRegistryApi, agentTranscriptStorage } from "../registry/agent-registry";
import type { ToolSession } from "../tools/registry";
import { ensurePersistedRoster } from "../registry/persisted-agents";
import { canSpawnAtDepth } from "../task/types";

import { cfgTaskMaxRecursionDepth, cfgTaskPeerMessaging } from "../task/settings";

function coordinationErrorResult(text: string, details: CoordinationDetails): AgentToolResult<CoordinationDetails> {
	return { content: [{ type: "text", text }], details, isError: true };
}

/**
 * Messaging is available to subagents (unless `task.peerMessaging` is off) and to top-level sessions able
 * to spawn peers. `subagent` marks a subagent at depth 0 (a `/tan` clone), which depth alone misses.
 */
export function isIrcEnabled(settings: Settings, taskDepth: number, subagent?: boolean): boolean {
	if (taskDepth > 0 || subagent) return cfgTaskPeerMessaging.get(settings);
	const maxDepth = cfgTaskMaxRecursionDepth.get(settings);
	return canSpawnAtDepth(maxDepth, taskDepth);
}

type SessionIdentity = Pick<ToolSession, "taskDepth" | "tanFork" | "advisor">;

/** Whether a tool session acts as a subagent: nested, a `/tan` clone, or an advisor of the primary. */
export function isSubagentToolSession(session: SessionIdentity): boolean {
	return (session.taskDepth ?? 0) > 0 || session.tanFork === true || session.advisor === true;
}

/** {@link isIrcEnabled} for a tool session, recognizing every kind of subagent it may be. */
export function isSessionIrcEnabled(session: SessionIdentity & Pick<ToolSession, "settings">): boolean {
	return isIrcEnabled(session.settings, session.taskDepth ?? 0, isSubagentToolSession(session));
}

/** Send a direct message or, from a top-level agent only, a broadcast; delivery never waits for a reply. */
export async function executeSend(
	deps: {
		registry: AgentRegistryApi;
		senderId: string;
		sessionFileHint?: string | null;
		messaging?: MessagingService;
	},
	params: { to: string; message: string; progress?: boolean; remote?: boolean; notifyWhenIdle?: boolean },
): Promise<AgentToolResult<CoordinationDetails>> {
	const { registry, senderId, sessionFileHint, messaging } = deps;
	const to = params.to.trim();
	const message = params.message;
	const notifyWhenIdle = messaging !== undefined && params.notifyWhenIdle === true;
	if (!to) return coordinationErrorResult("A recipient is required.", { op: "send", from: senderId });
	if (!message.trim() && !notifyWhenIdle)
		return coordinationErrorResult("A non-empty message is required.", { op: "send", from: senderId });
	if (to === senderId && !messaging)
		return coordinationErrorResult("Cannot send a message to yourself.", { op: "send", from: senderId, to });
	const isBroadcast = to === "all";
	// A subagent's broadcast wakes every live peer for news that is almost never
	// theirs; it messages the one agent that can answer instead.
	if (isBroadcast && registry.get(senderId)?.kind !== "main")
		return coordinationErrorResult(
			"Only the main agent can broadcast. Message the one agent that can answer via `agent://<id>`.",
			{ op: "send", from: senderId, to },
		);
	// Restore parked recipients only when needed; never delay delivery to a live peer.
	if (!isBroadcast && sessionFileHint && !params.remote) {
		const recipient = registry.get(to);
		if (!recipient || recipient.status === "parked") {
			const sender = registry.get(senderId);
			await ensurePersistedRoster(registry, sessionFileHint, sender && agentTranscriptStorage(sender));
		}
	}
	// A pid-addressed peer (task.crossInstance) goes through the agent mesh below.
	if (!isBroadcast && messaging && !params.remote) {
		const local = registry.get(to);
		const localCandidate = local && local.id !== senderId && local.kind !== "advisor" && local.status !== "aborted";
		// A local agent match skips the saved-session disk scan; live sessions are still checked for a name clash.
		const resolution = await messaging.resolve(to, { includeOffline: !localCandidate });
		if (resolution.kind === "self") {
			return coordinationErrorResult("That is this session's own name.", { op: "send", from: senderId, to });
		}
		if (resolution.kind === "incompatible") {
			return coordinationErrorResult(
				`Not sent: ${peerDisplayText(resolution.name)} runs an incompatible omp version.`,
				{
					op: "send",
					from: senderId,
					to,
				},
			);
		}
		const sessions: SessionCandidate[] =
			resolution.kind === "found" || resolution.kind === "offline"
				? [resolution.target]
				: resolution.kind === "ambiguous"
					? resolution.candidates
					: [];
		if (sessions.length + (localCandidate ? 1 : 0) > 1) {
			const rows = sessions.map(
				session =>
					`- ${peerDisplayText(session.name ?? "(unnamed)")} (session ${session.shortId}, ${peerDisplayText(session.cwd)})`,
			);
			if (localCandidate) rows.push(`- ${peerDisplayText(to)} (local agent)`);
			return coordinationErrorResult(
				`Not sent: "${peerDisplayText(to)}" matches more than one agent:\n${rows.join("\n")}\nAddress one by its session short id.`,
				{ op: "send", from: senderId, to },
			);
		}
		if (resolution.kind === "found" || resolution.kind === "offline") {
			const outcome = await messaging.send(resolution.target, message, {
				notifyWhenIdle,
			});
			return {
				content: [{ type: "text", text: outcome.text }],
				details: { op: "send", from: senderId, to },
				isError: !outcome.ok,
			};
		}
	}
	if (to === senderId) {
		return coordinationErrorResult("Cannot send a message to yourself.", { op: "send", from: senderId, to });
	}
	if (notifyWhenIdle) {
		return coordinationErrorResult("Not sent: notify=idle only works for your other sessions.", {
			op: "send",
			from: senderId,
			to,
		});
	}

	const targets = isBroadcast ? registry.listVisibleTo(senderId).map(ref => ref.id) : [to];
	const bus = IrcBus.global();
	const receipts = await Promise.all(
		targets.map(target =>
			bus.send({
				from: senderId,
				to: target,
				body: message,
				localOnly: !params.remote,
				...(isBroadcast ? { broadcast: true } : {}),
				...(params.progress ? { progress: true } : {}),
			}),
		),
	);
	const delivered = receipts.filter(receipt => receipt.outcome !== "failed");
	let text: string;
	if (isBroadcast) {
		text =
			targets.length === 0
				? "No live peers to broadcast to."
				: `Broadcast delivered to ${delivered.length} of ${targets.length} peer(s).`;
		if (receipts.length) {
			text += `\n${receipts
				.map(receipt =>
					receipt.outcome === "failed"
						? `- ${receipt.to}: failed — ${receipt.error ?? "not running"}`
						: `- ${receipt.to}: ${receipt.outcome}`,
				)
				.join("\n")}`;
		}
	} else {
		const receipt = receipts[0]!;
		const recipient = registry.get(to);
		const unavailable =
			!recipient || recipient.status === "aborted" || (!recipient.session && !IrcBus.global().hasReceiver(to));
		text =
			receipt.outcome === "failed"
				? `Failed: ${to} ${unavailable ? "is not running" : "could not receive the message"}. ${receipt.error ?? ""}`.trimEnd()
				: receipt.outcome === "revived"
					? `Queued for ${to} (was parked; revived).`
					: `Delivered to ${to}.`;
	}
	return {
		content: [{ type: "text", text }],
		details: { op: "send", from: senderId, to, receipts },
		isError: delivered.length === 0 && targets.length > 0,
	};
}
