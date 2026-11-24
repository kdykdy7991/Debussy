import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type {
	AgentModelParameters,
	ModelParameterCapabilities,
	ReasoningEffort,
	ThinkingLevel,
} from "@earendil-works/pi-protocol";

const PRODUCT_EFFORTS: readonly ReasoningEffort[] = ["low", "medium", "high"];

export type RouterModelOptions = Pick<SimpleStreamOptions, "temperature" | "samplingParams" | "maxTokens">;

const ROUTER_NUMERIC_OPTIONS = [
	{ aliases: ["temperature"], field: "temperature", min: 0, max: 2 },
	{ aliases: ["maxTokens", "max_tokens"], field: "maxTokens", min: 1, max: Number.MAX_SAFE_INTEGER },
	{ aliases: ["topP", "top_p"], field: "top_p", min: 0, max: 1 },
	{ aliases: ["presencePenalty"], field: "presence_penalty", min: -2, max: 2 },
	{ aliases: ["frequencyPenalty"], field: "frequency_penalty", min: -2, max: 2 },
] as const;

/** Parse only the existing Router Key options. Legacy reasoning fields are resolved separately. */
export function resolveRouterModelOptions(parameters: Record<string, unknown> = {}): RouterModelOptions | null {
	const resolution: RouterModelOptions = {};
	for (const { aliases, field, min, max } of ROUTER_NUMERIC_OPTIONS) {
		const supplied = aliases.map((name) => parameters[name]).filter((value) => value != null);
		if (!supplied.length) continue;
		const numbers = supplied.map((value) => {
			if (typeof value === "number") return value;
			if (typeof value === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
				return Number(value);
			}
			return Number.NaN;
		});
		const [value] = numbers;
		if (!Number.isFinite(value) || value < min || value > max || numbers.some((item) => item !== value) ||
			(field === "maxTokens" && !Number.isSafeInteger(value)) || (field === "top_p" && value === 0)) return null;
		if (field === "temperature" || field === "maxTokens") resolution[field] = value;
		else (resolution.samplingParams ??= {})[field] = value;
	}
	return resolution;
}

/** Bind frozen Router options to the selected provider API and the registered model ceiling. */
export function bindRouterModelOptions<T extends Api>(model: Model<T>, options: RouterModelOptions) {
	const completions = model.api === "openai-completions";
	const responses = model.api === "openai-responses" || model.api === "azure-openai-responses";
	const sampling = options.samplingParams;
	const hasOverride = options.temperature !== undefined || options.maxTokens !== undefined || sampling !== undefined;
	if (!hasOverride) return { model, streamOptions: options };
	if (!completions && !responses) return null;
	if (!completions && sampling && ("presence_penalty" in sampling || "frequency_penalty" in sampling)) return null;

	const maxTokens = options.maxTokens === undefined ? undefined : Math.min(model.maxTokens, options.maxTokens);
	// Responses has a provider-side minimum and would round up a smaller explicit bound.
	if (responses && maxTokens !== undefined && maxTokens < 16) return null;
	const streamOptions = maxTokens === undefined ? options : { ...options, maxTokens };
	// The OpenAI adapters apply registry sampling defaults after typed options.
	// Filter overridden aliases on this session's copy, preserving registry defaults for other sessions.
	if (!model.samplingParams || (maxTokens === undefined && options.temperature === undefined)) return { model, streamOptions };
	const defaults = { ...model.samplingParams };
	if (options.temperature !== undefined) delete defaults.temperature;
	if (options.maxTokens !== undefined) {
		delete defaults.max_tokens;
		delete defaults.max_completion_tokens;
		delete defaults.max_output_tokens;
	}
	return { model: { ...model, samplingParams: defaults }, streamOptions };
}

export function modelParameterCapabilities(input: {
	readonly id: string;
	readonly api: string;
	readonly reasoning: boolean;
	readonly thinkingLevelMap?: Readonly<Record<string, unknown>>;
}): ModelParameterCapabilities {
	const efforts = input.reasoning ? PRODUCT_EFFORTS : [];
	return {
		reasoning: {
			supported: input.reasoning,
			toggle: input.reasoning,
			efforts,
		},
	};
}

export function validateModelParameters(
	parameters: AgentModelParameters,
	capabilities: ModelParameterCapabilities,
): readonly string[] {
	const errors: string[] = [];
	const allowedTop = new Set(["reasoning"]);
	for (const key of Object.keys(parameters))
		if (!allowedTop.has(key)) errors.push(`parameters.${key} is not supported`);
	const reasoning = parameters.reasoning;
	if (reasoning) {
		const allowedReasoning = new Set(["enabled", "effort"]);
		for (const key of Object.keys(reasoning))
			if (!allowedReasoning.has(key)) errors.push(`parameters.reasoning.${key} is not supported`);
		if (!capabilities.reasoning.supported) errors.push("parameters.reasoning is not supported by this model");
		if (reasoning.enabled !== undefined && !capabilities.reasoning.toggle)
			errors.push("parameters.reasoning.enabled is not supported by this model");
		if (reasoning.effort !== undefined && !capabilities.reasoning.efforts.includes(reasoning.effort))
			errors.push(`parameters.reasoning.effort must be one of: ${capabilities.reasoning.efforts.join(", ")}`);
	}
	return errors;
}

export function resolveModelStreamOptions(
	parameters: AgentModelParameters,
	_modelId = "",
): {
	readonly thinkingLevel?: ThinkingLevel;
	readonly streamOptions: Pick<
		SimpleStreamOptions,
		"temperature" | "samplingParams" | "maxTokens" | "thinkingBudgets"
	>;
} {
	const reasoning = parameters.reasoning;
	const configuredEffort = reasoning?.effort ?? (reasoning?.enabled === true ? "high" : undefined);
	return {
		...(reasoning?.enabled === false
			? { thinkingLevel: "off" as const }
			: configuredEffort !== undefined
				? { thinkingLevel: configuredEffort as ThinkingLevel }
				: {}),
		streamOptions: {},
	};
}

/**
 * Overlay a conversation-level effort override onto the Agent Revision's frozen
 * parameters (V2-README §4.3). Fixed precedence: **会话覆盖 > Revision 配置 > 默认**.
 *
 * - `effort === null` → 清除会话覆盖，直接采用 Revision 参数（回落到 Revision 默认）。
 * - `effort` 为合法档位 → 强制 `reasoning.enabled = true` 并把 `reasoning.effort`
 *   覆盖为该档位（无论 Revision 里写的是什么）。
 *
 * 该函数是纯函数（不触库/不发请求），调用方先取会话固定版本的参数再叠加此覆盖，
 * 供 `resolveModelStreamOptions` → Provider wire payload 使用。
 */
export function withConversationEffort(
	base: AgentModelParameters,
	effort: ReasoningEffort | null,
): AgentModelParameters {
	if (effort === null) return base;
	return {
		reasoning: {
			enabled: true,
			effort,
		},
	};
}

/** 冻结能力的运行时默认档位（不可关闭思考的模型必须有显式档位）。 */
export function capabilityDefaultEffort(
	parameterCapabilities: ModelParameterCapabilities | undefined,
): ReasoningEffort | undefined {
	const reasoning = parameterCapabilities?.reasoning;
	if (reasoning === undefined || !reasoning.supported) return undefined;
	if (reasoning.defaultEffort !== undefined) return reasoning.defaultEffort;
	if (!reasoning.toggle) return reasoning.efforts[0];
	return undefined;
}

/** 从 `params` 读取合法 legacy thinkingLevel；缺失/非法返回 undefined。 */
export function legacyThinkingLevelFrom(params: AgentModelParameters | undefined): ThinkingLevel | undefined {
	if (params === undefined || typeof params !== "object" || params === null) return undefined;
	const raw = (params as Record<string, unknown>).thinkingLevel;
	if (typeof raw !== "string" || !LEGACY_THINKING_LEVELS.has(raw as ThinkingLevel)) return undefined;
	return raw as ThinkingLevel;
}

const LEGACY_THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * Effective model options with the single Production precedence:
 *
 *   explicit `params.reasoning.{enabled,effort}`
 *     → legacy `params.thinkingLevel`
 *     → model capability `defaultEffort` (non-toggle models fall back to efforts[0])
 *     → off/none
 *
 * Production and Debug conversations share this one resolver so a given Agent
 * Revision + model + config yields the same reasoning behaviour in both.
 */
export function resolveEffectiveModelOptions(input: {
	readonly params: AgentModelParameters | undefined;
	readonly modelId: string;
	readonly parameterCapabilities?: ModelParameterCapabilities;
	readonly conversationEffort?: ReasoningEffort | null;
}): {
	readonly thinkingLevel?: ThinkingLevel;
	readonly streamOptions: Pick<
		SimpleStreamOptions,
		"temperature" | "samplingParams" | "maxTokens" | "thinkingBudgets"
	>;
} {
	const base = input.params ?? {};
	let resolved = resolveModelStreamOptions(
		withConversationEffort(base, input.conversationEffort ?? null),
		input.modelId,
	);
	const legacy = legacyThinkingLevelFrom(input.params);
	if (resolved.thinkingLevel === undefined && legacy === undefined) {
		const fallbackEffort = capabilityDefaultEffort(input.parameterCapabilities);
		if (fallbackEffort !== undefined) {
			resolved = resolveModelStreamOptions(withConversationEffort(base, fallbackEffort), input.modelId);
		}
	}
	const thinkingLevel = resolved.thinkingLevel ?? legacy;
	return {
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		streamOptions: resolved.streamOptions,
	};
}
