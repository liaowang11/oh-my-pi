import type { ImageContent } from "@oh-my-pi/pi-ai";
import { dispatchBackgroundTan } from "../../session/background-tan";
import type { InteractiveModeContext } from "../types";
import type { TanDispatch } from "../tangents";
import { feedback } from "../view-model/chrome/status-notice";

export class TanCommandController {
	constructor(private readonly ctx: InteractiveModeContext) {}

	/** Dispatch `work` to a background clone of this session; resolves `false` when nothing was dispatched. */
	async start(work: string, images?: ImageContent[]): Promise<boolean> {
		// Tern draws the card as the dispatch begins, its name pending; disposed unstarted, it goes.
		let card: TanDispatch | undefined;
		try {
			const result = await dispatchBackgroundTan(work, {
				session: this.ctx.session,
				sessionManager: this.ctx.sessionManager,
				settings: this.ctx.settings,
				mcpManager: this.ctx.mcpManager,
				images,
				onNaming: startTime => {
					card = this.ctx.dispatchTangent(work.trim(), startTime);
					this.ctx.showStatus("Naming background tan…", feedback.state);
				},
				onJobStarted: agentId => card?.start(agentId),
				eventBus: this.ctx.eventBus,
				subagentEventBus: this.ctx.subagentEventBus,
			});
			if (result.status === "usage") {
				this.ctx.showStatus(result.message);
				return false;
			}
			if (result.status === "error") {
				this.ctx.showError(result.message);
				return false;
			}
			this.ctx.showStatus(`Dispatched background tan ${result.agentId}`, feedback.state);
			return true;
		} finally {
			card?.[Symbol.dispose]();
		}
	}
}
