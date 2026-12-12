import {
	type Content,
	FinishReason,
	type FunctionDeclaration,
	ThinkingLevel as GenAiThinkingLevel,
	type GenerateContentConfig,
	type GenerateContentResponse,
	GoogleGenAI,
	type Part,
	type ThinkingConfig,
} from "@google/genai";
import type { VertexCredentials } from "../auth.ts";
import { formatAiStudioError, formatVertexError } from "../errors.ts";
import { calculateCost, getCapabilities, inferApi, type ModelPricing } from "../models.ts";
import type {
	AssistantContent,
	AssistantMessage,
	Context,
	ImageContent,
	Message,
	StopReason,
	StreamEvent,
	StreamOptions,
	ThinkingLevel,
	Tool,
	ToolCallContent,
	Usage,
} from "../types.ts";

/** Thinking budgets in tokens for models that take a numeric budget. */
const THINKING_BUDGETS: Record<ThinkingLevel, number> = {
	off: 0,
	low: 4_096,
	medium: 16_384,
	// -1 lets the model decide how long to think; budgets have nothing above it.
	high: -1,
	xhigh: -1,
};

const THINKING_LEVELS: Record<ThinkingLevel, GenAiThinkingLevel> = {
	off: GenAiThinkingLevel.MINIMAL,
	low: GenAiThinkingLevel.LOW,
	medium: GenAiThinkingLevel.MEDIUM,
	high: GenAiThinkingLevel.HIGH,
	xhigh: GenAiThinkingLevel.XHIGH,
};

/** Convert our tool definitions into Gemini function declarations. */
export function convertTools(tools: Tool[]): FunctionDeclaration[] {
	return tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		// Passing JSON Schema straight through avoids lossy Schema conversion.
		parametersJsonSchema: tool.parameters,
	}));
}

function userParts(message: Extract<Message, { role: "user" }>): Part[] {
	if (typeof message.content === "string") return [{ text: message.content }];
	return message.content.map((block) =>
		block.type === "text" ? { text: block.text } : { inlineData: { mimeType: block.mimeType, data: block.data } },
	);
}

function assistantParts(content: AssistantContent[], replayThinking: boolean): Part[] {
	const parts: Part[] = [];
	for (const block of content) {
		if (block.type === "text") {
			if (block.text.length > 0) parts.push({ text: block.text });
		} else if (block.type === "thinking") {
			// Thought signatures are provider-specific; drop foreign ones rather
			// than replay a signature this model cannot verify.
			if (replayThinking) {
				parts.push({
					text: block.text,
					thought: true,
					...(block.signature ? { thoughtSignature: block.signature } : {}),
				});
			}
		} else if (block.type === "image") {
			// Gemini accepts a generated image back, so a follow-up turn can
			// refer to what it just produced.
			parts.push({ inlineData: { mimeType: block.mimeType, data: block.data } });
		} else {
			parts.push({
				functionCall: { id: block.id, name: block.name, args: block.arguments },
				...(replayThinking && block.thoughtSignature ? { thoughtSignature: block.thoughtSignature } : {}),
			});
		}
	}
	return parts;
}

/**
 * Convert the conversation into Gemini `Content` turns.
 *
 * Tool results are sent as user-role function responses, and consecutive
 * results are merged into one turn so parallel tool calls answer together.
 */
export function convertMessages(messages: Message[]): Content[] {
	const contents: Content[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			contents.push({ role: "user", parts: userParts(message) });
			continue;
		}
		if (message.role === "assistant") {
			// Turns produced by a Claude model can appear here after /model.
			const sameProvider = message.model === undefined || inferApi(message.model) === "gemini";
			const parts = assistantParts(message.content, sameProvider);
			if (parts.length > 0) contents.push({ role: "model", parts });
			continue;
		}

		const text = message.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("\n");
		const part: Part = {
			functionResponse: {
				id: message.toolCallId,
				name: message.toolName,
				// Gemini expects a JSON object; errors are reported in-band.
				response: message.isError ? { error: text } : { output: text },
			},
		};
		const previous = contents.at(-1);
		if (previous?.role === "user" && previous.parts?.[0]?.functionResponse) {
			previous.parts.push(part);
		} else {
			contents.push({ role: "user", parts: [part] });
		}

		// Images cannot ride inside a functionResponse, so they follow as user content.
		const images = message.content.filter((block) => block.type === "image");
		if (images.length > 0) {
			contents.push({
				role: "user",
				parts: images.map((image) => ({ inlineData: { mimeType: image.mimeType, data: image.data } })),
			});
		}
	}
	return contents;
}

/** How a Gemini turn ended, as jtui reports it. */
export interface GeminiOutcome {
	stopReason: StopReason;
	/** Shown to the user when the turn did not end normally. */
	errorMessage?: string;
	/** A transient model fault worth one silent retry when nothing was streamed yet. */
	retryable?: boolean;
}

/** Finish reasons that block content; reported as a safety stop with the reason. */
const SAFETY_REASONS = new Set<string>([
	FinishReason.SAFETY,
	FinishReason.RECITATION,
	FinishReason.PROHIBITED_CONTENT,
	FinishReason.SPII,
	FinishReason.BLOCKLIST,
	FinishReason.IMAGE_SAFETY,
	FinishReason.IMAGE_PROHIBITED_CONTENT,
	FinishReason.IMAGE_RECITATION,
	"MODEL_ARMOR",
]);

/** Model-side faults that usually succeed on a second try. */
const RETRYABLE_REASONS = new Set<string>([FinishReason.MALFORMED_FUNCTION_CALL, "MALFORMED_RESPONSE"]);

/**
 * Map a Gemini finish reason (and any prompt block) to a stop reason.
 *
 * Only STOP, MAX_TOKENS and a missing reason are normal endings. Anything else —
 * a block, a malformed tool call, or a reason this SDK version does not know,
 * such as MISSING_THOUGHT_SIGNATURE — must not pass as a quiet "stop", or the
 * turn simply ends with nothing on screen.
 */
export function describeFinish(reason: string | undefined, hasToolCalls: boolean, blockReason?: string): GeminiOutcome {
	if (hasToolCalls) return { stopReason: "toolUse" };
	if (blockReason && blockReason !== "BLOCKED_REASON_UNSPECIFIED") {
		return { stopReason: "safety", errorMessage: `Gemini blocked the prompt (${blockReason}).` };
	}
	if (reason === undefined || reason === FinishReason.STOP || reason === FinishReason.FINISH_REASON_UNSPECIFIED) {
		return { stopReason: "stop" };
	}
	if (reason === FinishReason.MAX_TOKENS) return { stopReason: "maxTokens" };
	if (SAFETY_REASONS.has(reason)) {
		return { stopReason: "safety", errorMessage: `Gemini blocked the response (${reason}).` };
	}
	return {
		stopReason: "error",
		errorMessage: `Gemini stopped with: ${reason}.`,
		...(RETRYABLE_REASONS.has(reason) ? { retryable: true } : {}),
	};
}

export function buildThinkingConfig(model: string, requested: ThinkingLevel): ThinkingConfig {
	const capabilities = getCapabilities(model, "gemini");
	// Models without XHIGH reject it, so ask for their highest level instead.
	const level = requested === "xhigh" && !capabilities.supportsXHigh ? "high" : requested;
	// Gemini 3 takes a categorical level; earlier models take a token budget.
	if (capabilities.thinking === "gemini-level") {
		return { includeThoughts: level !== "off", thinkingLevel: THINKING_LEVELS[level] };
	}
	if (capabilities.thinking === "gemma-level") {
		return {
			includeThoughts: level !== "off",
			thinkingLevel: level === "off" ? GenAiThinkingLevel.MINIMAL : GenAiThinkingLevel.HIGH,
		};
	}
	return { includeThoughts: level !== "off", thinkingBudget: THINKING_BUDGETS[level] };
}

/**
 * Where a Gemini request is sent.
 *
 * The request and response shapes are identical either way — only the endpoint
 * and the credential differ — so one adapter serves both.
 */
export type GeminiTarget =
	/** Vertex AI, billed to a Google Cloud project. */
	| { kind: "vertex"; credentials: VertexCredentials }
	/** Google AI Studio, authenticated with an API key. */
	| { kind: "aistudio"; apiKey: string };

/**
 * Environment variables the GenAI SDK falls back to for an API key.
 *
 * jtui always passes the credential it means to use, so the fallback is never
 * wanted — and the SDK writes a line to the console whenever an environment key
 * competes with an explicit one, which would land in the middle of the TUI.
 * Hiding them for the length of the constructor keeps that quiet without
 * changing what any other code sees.
 */
/** The Gemini API version jtui speaks on AI Studio; model listing uses the same one. */
export const AI_STUDIO_API_VERSION = "v1beta";

const SDK_KEY_VARIABLES = ["GOOGLE_API_KEY", "GEMINI_API_KEY"] as const;

function createGenAiClient(target: GeminiTarget): GoogleGenAI {
	const saved = SDK_KEY_VARIABLES.map((name) => [name, process.env[name]] as const);
	for (const name of SDK_KEY_VARIABLES) delete process.env[name];
	try {
		return target.kind === "vertex"
			? new GoogleGenAI({
					// SDK 3.x's name for Vertex AI ("Gemini Enterprise"); `vertexai` is the legacy alias.
					enterprise: true,
					project: target.credentials.project,
					location: target.credentials.location,
				})
			: new GoogleGenAI({
					apiKey: target.apiKey,
					// SDK 3.x defaults AI Studio to v1, which lags v1beta on thinking
					// levels, thought signatures and preview models. Pin it, which also
					// keeps GOOGLE_GENAI_API_VERSION in the environment from overriding it.
					apiVersion: AI_STUDIO_API_VERSION,
				});
	} finally {
		for (const [name, value] of saved) {
			if (value !== undefined) process.env[name] = value;
		}
	}
}

/** Gemini adapter, for Vertex AI or Google AI Studio. */
export class GeminiApi {
	readonly target: GeminiTarget;
	private readonly client: GoogleGenAI;
	private readonly pricing: (model: string) => ModelPricing | undefined;

	constructor(target: GeminiTarget, pricing: (model: string) => ModelPricing | undefined) {
		this.target = target;
		this.pricing = pricing;
		this.client = createGenAiClient(target);
	}

	/** Translate a request failure into advice for the endpoint it was sent to. */
	private formatError(error: unknown, model: string): string {
		return this.target.kind === "vertex"
			? formatVertexError(error, this.target.credentials, model)
			: formatAiStudioError(error, model);
	}

	/**
	 * Stream one assistant turn.
	 *
	 * Never throws: request failures and cancellation are reported as a final
	 * `done` event whose message carries `stopReason` "error" or "aborted".
	 */
	async *stream(model: string, context: Context, options: StreamOptions = {}): AsyncGenerator<StreamEvent> {
		yield { type: "start", model };

		const info = getCapabilities(model, "gemini");
		// One silent retry for a malformed response, only while nothing has been
		// shown: once text has streamed, a retry would print the answer twice.
		for (let attempt = 0; ; attempt++) {
			let emitted = false;
			const content: AssistantContent[] = [];
			const toolCalls: ToolCallContent[] = [];
			let text = "";
			let thinking = "";
			let thinkingSignature: string | undefined;
			let finishReason: string | undefined;
			let blockReason: string | undefined;
			let usage: Usage = { input: 0, output: 0, cacheRead: 0, thinking: 0, costUsd: 0 };

			const flushText = (): void => {
				if (thinking.length > 0) {
					content.push({
						type: "thinking",
						text: thinking,
						...(thinkingSignature ? { signature: thinkingSignature } : {}),
					});
					thinking = "";
					thinkingSignature = undefined;
				}
				if (text.length > 0) {
					content.push({ type: "text", text });
					text = "";
				}
			};

			try {
				const config: GenerateContentConfig = {
					...(context.systemPrompt ? { systemInstruction: context.systemPrompt } : {}),
					...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
					...(options.topP !== undefined ? { topP: options.topP } : {}),
					maxOutputTokens: options.maxOutputTokens ?? info.maxOutputTokens,
					...(context.tools?.length ? { tools: [{ functionDeclarations: convertTools(context.tools) }] } : {}),
					thinkingConfig: buildThinkingConfig(model, options.thinking ?? "medium"),
					...(options.signal ? { abortSignal: options.signal } : {}),
				};

				const stream = await this.client.models.generateContentStream({
					model,
					contents: convertMessages(context.messages),
					config,
				});

				for await (const chunk of stream) {
					if (options.signal?.aborted) break;
					usage = this.readUsage(chunk, info.id, usage);
					if (chunk.promptFeedback?.blockReason) blockReason = chunk.promptFeedback.blockReason;
					const candidate = chunk.candidates?.[0];
					if (candidate?.finishReason) finishReason = candidate.finishReason;

					for (const part of candidate?.content?.parts ?? []) {
						if (part.functionCall) {
							// Tool calls close out any pending text so ordering is preserved.
							flushText();
							const call: ToolCallContent = {
								type: "toolCall",
								id: part.functionCall.id ?? `call_${toolCalls.length}_${part.functionCall.name ?? "tool"}`,
								name: part.functionCall.name ?? "",
								arguments: part.functionCall.args ?? {},
								...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
							};
							toolCalls.push(call);
							content.push(call);
							emitted = true;
							yield { type: "tool_call", toolCall: call };
							continue;
						}
						if (part.inlineData?.data) {
							// Image models answer with bytes, not text. Close out any
							// pending text so the image lands in reading order.
							flushText();
							const image: ImageContent = {
								type: "image",
								data: part.inlineData.data,
								mimeType: part.inlineData.mimeType ?? "image/png",
							};
							content.push(image);
							emitted = true;
							yield { type: "image", image };
							continue;
						}
						if (part.text === undefined || part.text.length === 0) continue;
						emitted = true;
						if (part.thought) {
							thinking += part.text;
							if (part.thoughtSignature) thinkingSignature = part.thoughtSignature;
							yield { type: "thinking_delta", delta: part.text };
						} else {
							text += part.text;
							yield { type: "text_delta", delta: part.text };
						}
					}
				}

				flushText();

				if (options.signal?.aborted) {
					yield { type: "done", message: this.finish(content, "aborted", usage, model) };
					return;
				}
				const outcome = describeFinish(finishReason, toolCalls.length > 0, blockReason);
				if (outcome.retryable && !emitted && attempt === 0) continue;
				const message = this.finish(content, outcome.stopReason, usage, model);
				if (outcome.errorMessage) message.errorMessage = outcome.errorMessage;
				yield { type: "done", message };
				return;
			} catch (error) {
				flushText();
				if (options.signal?.aborted || isAbortError(error)) {
					yield { type: "done", message: this.finish(content, "aborted", usage, model) };
					return;
				}
				const message = this.finish(content, "error", usage, model);
				message.errorMessage = this.formatError(error, model);
				yield { type: "done", message };
				return;
			}
		}
	}

	private finish(content: AssistantContent[], stopReason: StopReason, usage: Usage, model: string): AssistantMessage {
		return { role: "assistant", content: [...content], stopReason, usage, model };
	}

	private readUsage(chunk: GenerateContentResponse, model: string, previous: Usage): Usage {
		const metadata = chunk.usageMetadata;
		if (!metadata) return previous;
		const usage: Usage = {
			input: metadata.promptTokenCount ?? previous.input,
			output: metadata.candidatesTokenCount ?? previous.output,
			cacheRead: metadata.cachedContentTokenCount ?? previous.cacheRead,
			thinking: metadata.thoughtsTokenCount ?? previous.thinking,
			costUsd: 0,
		};
		// Thinking tokens are billed as output but reported separately.
		usage.costUsd = calculateCost(this.pricing(model), { ...usage, output: usage.output + usage.thinking });
		return usage;
	}
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && (error.name === "AbortError" || error.message.includes("aborted"));
}
