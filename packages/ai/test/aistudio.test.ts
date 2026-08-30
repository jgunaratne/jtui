import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiStudioClient, fetchAiStudioCatalog, findAiStudioKey } from "../src/aistudio.ts";
import { formatAiStudioError } from "../src/errors.ts";

/** Stand in for the AI Studio list endpoint, one response per call. */
function stubFetch(...responses: { status?: number; body: unknown }[]): ReturnType<typeof vi.fn> {
	const fetchMock = vi.fn(async () => {
		const next = responses.shift();
		if (!next) throw new Error("unexpected extra fetch");
		const status = next.status ?? 200;
		return {
			ok: status < 400,
			status,
			json: async () => next.body,
			text: async () => JSON.stringify(next.body),
		};
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

const KEY_VARIABLES = ["GOOGLE_AI_STUDIO_API_KEY", "AI_STUDIO_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"];

describe("findAiStudioKey", () => {
	beforeEach(() => {
		for (const variable of KEY_VARIABLES) delete process.env[variable];
	});
	afterEach(() => {
		for (const variable of KEY_VARIABLES) delete process.env[variable];
	});

	it("returns undefined when no key is set", () => {
		expect(findAiStudioKey()).toBeUndefined();
	});

	it("reports which variable the key came from", () => {
		process.env.GEMINI_API_KEY = "abc123";
		expect(findAiStudioKey()).toEqual({ key: "abc123", source: "GEMINI_API_KEY" });
	});

	it("prefers the AI Studio specific variable over the shared ones", () => {
		process.env.GEMINI_API_KEY = "shared";
		process.env.GOOGLE_AI_STUDIO_API_KEY = "specific";
		expect(findAiStudioKey()?.key).toBe("specific");
	});

	it("ignores a variable set to whitespace", () => {
		process.env.GOOGLE_AI_STUDIO_API_KEY = "   ";
		process.env.GEMINI_API_KEY = "real";
		expect(findAiStudioKey()?.source).toBe("GEMINI_API_KEY");
	});
});

describe("fetchAiStudioCatalog", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("keeps only models that can generate content, without the models/ prefix", async () => {
		stubFetch({
			body: {
				models: [
					{ name: "models/gemini-3-pro", version: "3.0", supportedGenerationMethods: ["generateContent"] },
					{ name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
				],
			},
		});
		const catalog = await fetchAiStudioCatalog("key");
		expect(catalog.entries).toEqual([
			{ id: "gemini-3-pro", publisher: "google", api: "gemini", available: true, version: "3.0" },
		]);
	});

	it("follows the page token and drops duplicates across pages", async () => {
		stubFetch(
			{
				body: {
					models: [{ name: "models/a", supportedGenerationMethods: ["generateContent"] }],
					nextPageToken: "page-2",
				},
			},
			{
				body: {
					models: [
						{ name: "models/a", supportedGenerationMethods: ["generateContent"] },
						{ name: "models/b", supportedGenerationMethods: ["generateContent"] },
					],
				},
			},
		);
		const catalog = await fetchAiStudioCatalog("key");
		expect(catalog.entries.map((entry) => entry.id)).toEqual(["a", "b"]);
	});

	it("sends the key as a query parameter and never in the path", async () => {
		const fetchMock = stubFetch({
			body: { models: [{ name: "models/a", supportedGenerationMethods: ["generateContent"] }] },
		});
		await fetchAiStudioCatalog("secret-key");
		const url = fetchMock.mock.calls[0]?.[0] as URL;
		expect(url.searchParams.get("key")).toBe("secret-key");
		expect(url.pathname).toBe("/v1beta/models");
	});

	it("surfaces the API's own message when the request is rejected", async () => {
		stubFetch({ status: 400, body: { error: { message: "API key not valid" } } });
		await expect(fetchAiStudioCatalog("bad")).rejects.toThrow("API key not valid");
	});

	it("fails rather than returning an empty catalog", async () => {
		stubFetch({ body: { models: [{ name: "models/x", supportedGenerationMethods: ["embedContent"] }] } });
		await expect(fetchAiStudioCatalog("key")).rejects.toThrow(/no usable models/);
	});
});

describe("AiStudioClient", () => {
	const client = new AiStudioClient(
		{ key: "k", source: "GEMINI_API_KEY" },
		{
			catalog: {
				project: "aistudio",
				location: "generativelanguage",
				fetchedAt: 0,
				entries: [{ id: "gemini-3-pro", publisher: "google", api: "gemini", available: true }],
			},
		},
	);

	it("routes every model to the Gemini API", () => {
		expect(client.resolveApi("gemini-3-pro")).toBe("gemini");
		// AI Studio serves Gemma too, which no id-based inference recognizes.
		expect(client.resolveApi("gemma-4-31b-it")).toBe("gemini");
	});

	it("finds catalog entries, and reports the key's source rather than the key", () => {
		expect(client.entryFor("gemini-3-pro")?.publisher).toBe("google");
		expect(client.entryFor("nope")).toBeUndefined();
		expect(client.keySource).toBe("GEMINI_API_KEY");
	});
});

describe("formatAiStudioError", () => {
	it("explains a quota failure in AI Studio terms, not Vertex terms", () => {
		const message = formatAiStudioError(new Error("429 RESOURCE_EXHAUSTED"), "gemini-3-pro");
		expect(message).toContain("AI Studio quota exhausted");
		expect(message).not.toContain("project");
	});

	it("points an invalid key at the console", () => {
		expect(formatAiStudioError(new Error("400 API_KEY_INVALID"))).toContain("aistudio.google.com/apikey");
	});

	it("passes an unrecognized error through unchanged", () => {
		expect(formatAiStudioError(new Error("socket hang up"))).toBe("socket hang up");
	});
});
