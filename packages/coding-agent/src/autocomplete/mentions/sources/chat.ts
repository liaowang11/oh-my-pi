import type { MentionQuery, MentionSource, MentionSourceResult } from "../types";
import { PeerMentions, type PeerMentionsResult, type PeersMentionHost } from "./agents";
import { HistoryMentions, type SessionsMentionHost } from "./sessions";

/** Supplies the live roster and the current project's conversation history. */
export interface ChatMentionHost extends PeersMentionHost, SessionsMentionHost {}

/**
 * Search live peers and past conversations in one scope, with live peers first. A session
 * listed as a peer is left out of history, so it never shows twice.
 */
export class ChatMentionSource implements MentionSource {
	readonly id = "chat" as const;
	readonly label = "Chat";

	readonly #peers: PeerMentions;
	readonly #history: HistoryMentions;

	constructor(host: ChatMentionHost) {
		this.#peers = new PeerMentions(host);
		this.#history = new HistoryMentions(host);
	}

	/** Warm history titles without loading transcripts or waiting for the mesh. */
	warm(): Promise<void> {
		this.#peers.warm();
		return this.#history.warm();
	}

	querySync(query: MentionQuery): MentionSourceResult {
		const peers = this.#peers.querySync(query);
		return withPeers(peers, this.#history.querySync(query, peers.sessionIds));
	}

	async queryAsync(query: MentionQuery, signal: AbortSignal): Promise<MentionSourceResult | null> {
		// Messaging peers (fork) list asynchronously alongside the history refresh.
		const [history, refreshed] = await Promise.all([
			this.#history.queryAsync(query, signal, this.#peers.querySync(query).sessionIds),
			this.#peers.queryAsync(query, signal),
		]);
		const peers = this.#peers.querySync(query);
		if (history) return withPeers(peers, history);
		return refreshed && !signal.aborted ? withPeers(peers, this.#history.querySync(query, peers.sessionIds)) : null;
	}
}

/** `peers` rows ahead of `history`'s, as one Chat result. */
function withPeers(peers: PeerMentionsResult, history: MentionSourceResult): MentionSourceResult {
	const items =
		peers.items.length === 0
			? history.items
			: history.items.length === 0
				? peers.items
				: [...peers.items, ...history.items];
	return {
		...history,
		items,
		bestTier: peers.bestTier < history.bestTier ? peers.bestTier : history.bestTier,
		total: peers.total + history.total,
		available: peers.available || history.available,
		...(peers.loading && !history.loading ? { loading: true } : {}),
	};
}
