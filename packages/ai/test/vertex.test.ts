import { afterEach, describe, expect, it, vi } from "vitest";
import { buildThinkingConfig, convertMessages, convertTools, describeFinish, GeminiApi } from "../src/api/gemini.ts";
import { VertexClient } from "../src/client.ts";
import { formatVertexError } from "../src/errors.ts";
import { calculateCost, geminiMajorVersion, getCapabilities, inferApi } from "../src/models.ts";
import type { Message, Tool } from "../src/types.ts";

const credentials = {
	project: "my-project",
	location: "us-central1",
	projectSource: "test",
	credentialSource: "test",
};

describe("convertMessages", () => {
	it("maps user and assistant roles to Gemini roles", () => {
		const messages: Message[] = [
			{ role: "user", content: "hello" },
			{
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				stopReason: "stop",
				usage: { input: 1, output: 1, cacheRead: 0, thinking: 0, costUsd: 0 },
			},
		];
		expect(convertMessages(messages)).toEqual([
			{ role: "user", parts: [{ text: "hello" }] },
			{ role: "model", parts: [{ text: "hi" }] },
		]);
	});

	it("round-trips tool calls with their thought signatures", () => {
		const messages: Message[] = [
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" }, thoughtSignature: "sig" },
				],
				stopReason: "toolUse",
				usage: { input: 0, output: 0, cacheRead: 0, thinking: 0, costUsd: 0 },
			},
		];
		const [content] = convertMessages(messages);
		expect(content?.parts?.[0]).toEqual({
			functionCall: { id: "call-1", name: "read", args: { path: "a.ts" } },
			thoughtSignature: "sig",
		});
	});

	it("drops thinking produced by a Claude turn", () => {
		const messages: Message[] = [
			{
				role: "assistant",
				content: [
					{ type: "thinking", text: "claude reasoning", signature: "claude-sig" },
					{ type: "text", text: "answer" },
				],
				stopReason: "stop",
				usage: { input: 0, output: 0, cacheRead: 0, thinking: 0, costUsd: 0 },
				model: "claude-sonnet-4-5",
			},
		];
		const [content] = convertMessages(messages);
		expect(content?.parts).toEqual([{ text: "answer" }]);
	});

	it("preserves thinking blocks with their signature", () => {
		const messages: Message[] = [
			{
				role: "assistant",
				content: [{ type: "thinking", text: "reasoning", signature: "abc" }],
				stopReason: "stop",
				usage: { input: 0, output: 0, cacheRead: 0, thinking: 0, costUsd: 0 },
			},
		];
		const [content] = convertMessages(messages);
		expect(content?.parts?.[0]).toEqual({ text: "reasoning", thought: true, thoughtSignature: "abc" });
	});

	it("merges consecutive tool results into one turn", () => {
		const messages: Message[] = [
			{ role: "toolResult", toolCallId: "a", toolName: "read", content: [{ type: "text", text: "1" }], isError: false },
			{ role: "toolResult", toolCallId: "b", toolName: "grep", content: [{ type: "text", text: "2" }], isError: false },
		];
		const contents = convertMessages(messages);
		expect(contents).toHaveLength(1);
		expect(contents[0]?.parts).toHaveLength(2);
	});

	it("reports failed tool results in an error field", () => {
		const messages: Message[] = [
			{
				role: "toolResult",
				toolCallId: "a",
				toolName: "read",
				content: [{ type: "text", text: "boom" }],
				isError: true,
			},
		];
		const [content] = convertMessages(messages);
		expect(content?.parts?.[0]?.functionResponse?.response).toEqual({ error: "boom" });
	});

	it("sends images as inline data", () => {
		const messages: Message[] = [{ role: "user", content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] }];
		const [content] = convertMessages(messages);
		expect(content?.parts?.[0]).toEqual({ inlineData: { mimeType: "image/png", data: "AAAA" } });
	});

	it("drops assistant messages that produced no content", () => {
		const messages: Message[] = [
			{
				role: "assistant",
				content: [],
				stopReason: "error",
				usage: { input: 0, output: 0, cacheRead: 0, thinking: 0, costUsd: 0 },
			},
		];
		expect(convertMessages(messages)).toEqual([]);
	});
});

describe("convertTools", () => {
	it("passes JSON Schema straight through", () => {
		const tools: Tool[] = [
			{
				name: "read",
				description: "Read a file",
				parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			},
		];
		expect(convertTools(tools)).toEqual([
			{
				name: "read",
				description: "Read a file",
				parametersJsonSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			},
		]);
	});
});

describe("cost estimation", () => {
	it("charges cached input at the cached rate", () => {
		const pricing = { inputPerMillion: 1.25, outputPerMillion: 10, cachedInputPerMillion: 0.31 };
		const cost = calculateCost(pricing, { input: 1_000_000, output: 0, cacheRead: 1_000_000, thinking: 0 });
		expect(cost).toBeCloseTo(0.31, 5);
	});

	it("returns zero when no rate is configured", () => {
		expect(calculateCost(undefined, { input: 1_000_000, output: 1_000_000, cacheRead: 0, thinking: 0 })).toBe(0);
	});
});

describe("model routing", () => {
	it("routes by id prefix when the catalog has no entry", () => {
		expect(inferApi("claude-opus-5")).toBe("anthropic");
		expect(inferApi("gemini-2.5-pro")).toBe("gemini");
		expect(inferApi("llama-4-maverick")).toBeUndefined();
	});
});

describe("capability inference", () => {
	it("uses adaptive thinking for Claude 4.6 and newer", () => {
		expect(getCapabilities("claude-opus-5", "anthropic").thinking).toBe("anthropic-adaptive");
		expect(getCapabilities("claude-opus-4-8", "anthropic").thinking).toBe("anthropic-adaptive");
		expect(getCapabilities("claude-sonnet-4-6", "anthropic").thinking).toBe("anthropic-adaptive");
		expect(getCapabilities("claude-fable-5", "anthropic").thinking).toBe("anthropic-adaptive");
	});

	it("uses token budgets for Claude 4.5 and older", () => {
		expect(getCapabilities("claude-sonnet-4-5", "anthropic").thinking).toBe("anthropic-budget");
		expect(getCapabilities("claude-haiku-4-5", "anthropic").thinking).toBe("anthropic-budget");
		expect(getCapabilities("claude-3-opus", "anthropic").thinking).toBe("anthropic-budget");
	});

	it("ignores dated snapshot suffixes", () => {
		expect(getCapabilities("claude-opus-4-5@20251101", "anthropic").thinking).toBe("anthropic-budget");
		expect(getCapabilities("claude-3-5-sonnet-20241022", "anthropic").thinking).toBe("anthropic-budget");
	});

	it("only sends effort to models that accept it", () => {
		expect(getCapabilities("claude-opus-5", "anthropic").supportsEffort).toBe(true);
		expect(getCapabilities("claude-sonnet-4-5", "anthropic").supportsEffort).toBe(true);
		expect(getCapabilities("claude-3-opus", "anthropic").supportsEffort).toBe(false);
	});

	it("picks the thinking style Gemini expects", () => {
		expect(getCapabilities("gemini-3-pro-preview", "gemini").thinking).toBe("gemini-level");
		expect(getCapabilities("gemini-3.5-flash", "gemini").thinking).toBe("gemini-level");
		expect(getCapabilities("gemini-2.5-pro", "gemini").thinking).toBe("gemini-budget");
	});
});

describe("Gemini version detection", () => {
	it("reads the major version wherever gemini-N sits in the id", () => {
		expect(geminiMajorVersion("gemini-3-pro-preview")).toBe(3);
		expect(geminiMajorVersion("gemini-2.5-flash")).toBe(2);
		expect(geminiMajorVersion("vendor-gemini-4-argon")).toBe(4);
		expect(geminiMajorVersion("models/gemini-3-flash")).toBe(3);
		expect(geminiMajorVersion("gemini-flash-latest")).toBeUndefined();
		expect(geminiMajorVersion("notgemini-3")).toBeUndefined();
	});

	it("gives prefixed Gemini 3+ ids the categorical thinking style", () => {
		expect(getCapabilities("vendor-gemini-4-argon", "gemini").thinking).toBe("gemini-level");
		expect(getCapabilities("gemini-2.5-pro", "gemini").thinking).toBe("gemini-budget");
		expect(inferApi("vendor-gemini-4-argon")).toBe("gemini");
	});
});

describe("xhigh thinking", () => {
	it("sends XHIGH only to Gemini 4 and newer", () => {
		expect(buildThinkingConfig("gemini-4-neon", "xhigh").thinkingLevel).toBe("XHIGH");
		expect(buildThinkingConfig("gemini-3-pro-preview", "xhigh").thinkingLevel).toBe("HIGH");
	});

	it("uses the dynamic budget on budget-based models", () => {
		expect(buildThinkingConfig("gemini-2.5-flash", "xhigh").thinkingBudget).toBe(-1);
	});

	it("leaves the other levels unchanged", () => {
		expect(buildThinkingConfig("gemini-3-pro-preview", "medium").thinkingLevel).toBe("MEDIUM");
		expect(buildThinkingConfig("gemini-3-pro-preview", "off")).toMatchObject({
			includeThoughts: false,
			thinkingLevel: "MINIMAL",
		});
	});
});

describe("describeFinish", () => {
	it("treats STOP, MAX_TOKENS and a missing reason as normal endings", () => {
		expect(describeFinish("STOP", false)).toEqual({ stopReason: "stop" });
		expect(describeFinish(undefined, false)).toEqual({ stopReason: "stop" });
		expect(describeFinish("MAX_TOKENS", false)).toEqual({ stopReason: "maxTokens" });
	});

	it("reports a tool call turn as toolUse whatever the reason", () => {
		expect(describeFinish("MALFORMED_FUNCTION_CALL", true).stopReason).toBe("toolUse");
	});

	it("names the reason when the response or the prompt is blocked", () => {
		expect(describeFinish("SAFETY", false)).toMatchObject({
			stopReason: "safety",
			errorMessage: expect.stringContaining("SAFETY"),
		});
		expect(describeFinish(undefined, false, "PROHIBITED_CONTENT")).toMatchObject({
			stopReason: "safety",
			errorMessage: expect.stringContaining("prompt (PROHIBITED_CONTENT)"),
		});
	});

	it("turns a malformed response into a retryable error, not a silent stop", () => {
		expect(describeFinish("MALFORMED_FUNCTION_CALL", false)).toMatchObject({ stopReason: "error", retryable: true });
		expect(describeFinish("MALFORMED_RESPONSE", false)).toMatchObject({ stopReason: "error", retryable: true });
	});

	it("reports reasons this SDK does not know as errors", () => {
		const outcome = describeFinish("MISSING_THOUGHT_SIGNATURE", false);
		expect(outcome).toMatchObject({
			stopReason: "error",
			errorMessage: "Gemini stopped with: MISSING_THOUGHT_SIGNATURE.",
		});
		expect(outcome.retryable).toBeUndefined();
	});
});

describe("GeminiApi SDK options", () => {
	it("pins AI Studio to v1beta rather than the SDK's v1 default", () => {
		const api = new GeminiApi({ kind: "aistudio", apiKey: "k" }, () => undefined);
		const client = (api as unknown as { client: { apiClient: { getApiVersion(): string } } }).client;
		expect(client.apiClient.getApiVersion()).toBe("v1beta");
	});
});

describe("GeminiApi malformed-response retry", () => {
	/** A GeminiApi whose SDK call replays one canned stream per request. */
	function stubbed(responses: object[][]): { api: GeminiApi; calls: () => number } {
		const api = new GeminiApi({ kind: "aistudio", apiKey: "k" }, () => undefined);
		let calls = 0;
		const client = (api as unknown as { client: { models: { generateContentStream: unknown } } }).client;
		client.models.generateContentStream = async () => {
			const chunks = responses[calls++] ?? [];
			return (async function* () {
				yield* chunks;
			})();
		};
		return { api, calls: () => calls };
	}

	async function run(api: GeminiApi) {
		const events = [];
		for await (const event of api.stream("gemini-test", { messages: [] })) events.push(event);
		return events;
	}

	const malformed = { candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL" }] };
	const answer = { candidates: [{ content: { parts: [{ text: "fixed" }] }, finishReason: "STOP" }] };

	it("retries once, silently, when the model returns nothing usable", async () => {
		const { api, calls } = stubbed([[malformed], [answer]]);
		const events = await run(api);
		expect(calls()).toBe(2);
		expect(events.at(-1)).toMatchObject({ type: "done", message: { stopReason: "stop" } });
	});

	it("reports the error after a second malformed response", async () => {
		const { api, calls } = stubbed([[malformed], [malformed]]);
		const events = await run(api);
		expect(calls()).toBe(2);
		expect(events.at(-1)).toMatchObject({
			type: "done",
			message: { stopReason: "error", errorMessage: "Gemini stopped with: MALFORMED_FUNCTION_CALL." },
		});
	});

	it("does not retry once text has been shown", async () => {
		const partial = {
			candidates: [{ content: { parts: [{ text: "half" }] }, finishReason: "MALFORMED_FUNCTION_CALL" }],
		};
		const { api, calls } = stubbed([[partial], [answer]]);
		const events = await run(api);
		expect(calls()).toBe(1);
		expect(events.at(-1)).toMatchObject({ type: "done", message: { stopReason: "error" } });
	});
});

describe("formatVertexError", () => {
	it("explains permission failures", () => {
		const message = formatVertexError(new Error("403 PERMISSION_DENIED"), credentials);
		expect(message).toContain("my-project");
		expect(message).toContain("Vertex AI User");
	});

	it("explains a missing model as an access problem", () => {
		const message = formatVertexError(new Error("404 NOT_FOUND"), credentials, "claude-opus-5");
		expect(message).toContain("us-central1");
		expect(message).toContain("claude-opus-5");
		expect(message).toContain("Model Garden");
	});

	it("explains quota exhaustion", () => {
		expect(formatVertexError(new Error("429 RESOURCE_EXHAUSTED"), credentials)).toContain("quota");
	});

	it("passes unrecognised errors through", () => {
		expect(formatVertexError(new Error("socket hang up"), credentials)).toBe("socket hang up");
	});
});

describe("VertexClient rebuild", () => {
	// /location rebuilds the client because both adapters bind the region when
	// they are constructed; rates must survive that.
	it("carries pricing onto a client rebuilt for another region", () => {
		const pricing = { "claude-opus-4-5": { inputPerMillion: 5, outputPerMillion: 25 } };
		const first = new VertexClient(credentials, { pricing });
		const second = new VertexClient({ ...first.credentials, location: "us-east5" }, { pricing: first.pricing });

		expect(second.credentials.location).toBe("us-east5");
		expect(second.credentials.project).toBe(first.credentials.project);
		expect(second.pricing).toEqual(pricing);
	});

	it("routes by id after a rebuild", () => {
		const client = new VertexClient({ ...credentials, location: "global" });
		expect(client.resolveApi("claude-sonnet-4-5")).toBe("anthropic");
		expect(client.resolveApi("gemini-2.5-pro")).toBe("gemini");
	});
});

describe("GeminiApi construction", () => {
	afterEach(() => {
		delete process.env.GEMINI_API_KEY;
		vi.restoreAllMocks();
	});

	// An AI Studio key in .env is now normal, and the GenAI SDK logs to the
	// console whenever an environment key competes with an explicit credential.
	// That line would land in the middle of the TUI.
	it("builds a Vertex client without the SDK noticing an environment API key", () => {
		process.env.GEMINI_API_KEY = "an-ai-studio-key";
		const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		new GeminiApi({ kind: "vertex", credentials }, () => undefined);

		expect(debug).not.toHaveBeenCalled();
		expect(warn).not.toHaveBeenCalled();
		// Hiding the variable must not outlive the constructor: the aistudio
		// engine reads it back out of the environment.
		expect(process.env.GEMINI_API_KEY).toBe("an-ai-studio-key");
	});
});

describe("Gemma 4 capabilities and thinking config", () => {
	it("routes gemma models to the Gemini API", () => {
		expect(inferApi("gemma-4-31b-it")).toBe("gemini");
		expect(inferApi("gemma-4-26b-a4b-it")).toBe("gemini");
	});

	it("uses binary thinking levels (MINIMAL or HIGH) for Gemma 4", () => {
		expect(getCapabilities("gemma-4-31b-it", "gemini")).toMatchObject({
			thinking: "gemma-level",
			supportsXHigh: false,
		});
		expect(buildThinkingConfig("gemma-4-31b-it", "off")).toEqual({
			includeThoughts: false,
			thinkingLevel: "MINIMAL",
		});
		expect(buildThinkingConfig("gemma-4-31b-it", "medium")).toEqual({
			includeThoughts: true,
			thinkingLevel: "HIGH",
		});
	});
});
