import { describe, expect, it } from "bun:test";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { mapOpenAIReasoningEffort, resolveOpenAICompatPolicy } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Context, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { captureRequest, responsesModel } from "./helpers/tai4";

const ctx: Context = { systemPrompt: ["hi"], messages: [{ role: "user", content: "ping", timestamp: 1 }] };

function persistentResponsesModel(extra: Partial<ModelSpec<"openai-responses">> = {}): Model<"openai-responses"> {
	return buildModel({
		id: "group/astra",
		name: "group/astra",
		api: "openai-responses",
		provider: "magpie",
		baseUrl: "https://magpie.example.com/v1",
		reasoning: true,
		supportsPersistentThinking: true,
		thinking: {
			mode: "effort",
			efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Persistent],
			effortMap: { persistent: "disabled" },
		},
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 32_000,
		...extra,
	});
}

describe("openai-responses persistent reasoning", () => {
	it("maps persistent to reasoning.effort disabled while honoring summary compat", async () => {
		const withSummary = await captureRequest(persistentResponsesModel(), ctx, { reasoning: Effort.Persistent });
		expect(withSummary.reasoning).toEqual({ effort: "disabled", summary: "auto" });

		const withoutSummary = await captureRequest(
			persistentResponsesModel({ compat: { supportsReasoningSummary: false } }),
			ctx,
			{ reasoning: Effort.Persistent },
		);
		expect(withoutSummary.reasoning).toEqual({ effort: "disabled" });
	});

	it("keeps disableReasoning and forceReasoningOff distinct from persistent disabled", () => {
		const defaultOff = buildParams(
			persistentResponsesModel(),
			ctx,
			{ reasoning: Effort.Persistent, disableReasoning: true },
			undefined,
		).params;
		expect(defaultOff.reasoning).toBeUndefined();

		const noneOff = buildParams(
			persistentResponsesModel({ compat: { reasoningDisableMode: "none-effort" } }),
			ctx,
			{ reasoning: Effort.Persistent, disableReasoning: true },
			undefined,
		).params;
		expect(noneOff.reasoning).toEqual({ effort: "none" });

		const forcedOff = buildParams(
			persistentResponsesModel(),
			ctx,
			{ reasoning: Effort.Persistent, forceReasoningOff: true },
			undefined,
		).params;
		expect(forcedOff.reasoning).toEqual({ effort: "none" });
	});

	it("throws when omitReasoningEffort or supportsReasoningEffort=false suppresses wire effort", () => {
		expect(() =>
			buildParams(
				persistentResponsesModel({ compat: { omitReasoningEffort: true } }),
				ctx,
				{ reasoning: Effort.Persistent },
				undefined,
			),
		).toThrow(/requires wire reasoning\.effort/);
	});

	it("rejects unmapped or compat-only persistent configs rather than sending literal persistent", () => {
		const unmapped = responsesModel({
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
		});
		expect(() => buildParams(unmapped, ctx, { reasoning: Effort.Persistent }, undefined)).toThrow(
			/Thinking effort persistent is not supported/,
		);

		const compatOnly = responsesModel({
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
			compat: { reasoningEffortMap: { persistent: "disabled" } },
		});
		expect(() =>
			resolveOpenAICompatPolicy(compatOnly, { endpoint: "responses", reasoning: Effort.Persistent }),
		).toThrow(/Thinking effort persistent is not supported/);

		expect(() =>
			mapOpenAIReasoningEffort(compatOnly, { reasoningEffortMap: { persistent: "disabled" } }, Effort.Persistent),
		).toThrow(/Missing persistent reasoning mapping/);
	});
});
