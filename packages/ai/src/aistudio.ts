import { AI_STUDIO_API_VERSION, GeminiApi } from "./api/gemini.ts";
import {
	type CatalogEntry,
	inheritChecks,
	type ModelApi,
	type ModelCatalog,
	readCatalogCache,
	saveCatalog,
} from "./catalog.ts";
import type { ModelClient } from "./engine.ts";
import type { PricingTable } from "./models.ts";
import type { Context, StreamEvent, StreamOptions } from "./types.ts";

const API_BASE = `https://generativelanguage.googleapis.com/${AI_STUDIO_API_VERSION}`;

/**
 * Catalog coordinates for AI Studio.
 *
 * A key sees the same model list wherever it is used, so there is no project or
 * region to key the cache by — these are constants that keep the AI Studio
 * catalog in its own file beside the per-project Vertex ones.
 */
const CATALOG_PROJECT = "aistudio";
const CATALOG_LOCATION = "generativelanguage";

/** Environment variables checked for an AI Studio key, in precedence order. */
export const AI_STUDIO_KEY_VARIABLES = [
	"GOOGLE_AI_STUDIO_API_KEY",
	"AI_STUDIO_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
] as const;

/** A resolved API key and the variable it came from, for display in diagnostics. */
export interface AiStudioKey {
	key: string;
	source: string;
}

/** Error raised when no AI Studio API key is configured. */
export class AiStudioKeyNotFoundError extends Error {
	readonly hints: string[];

	constructor() {
		super("No Google AI Studio API key found.");
		this.name = "AiStudioKeyNotFoundError";
		this.hints = [
			"Create a key at https://aistudio.google.com/apikey",
			`Then set one of ${AI_STUDIO_KEY_VARIABLES.join(", ")} in .env (see .env.example).`,
			"Or switch to gcloud mode: jtui --engine gcloud",
		];
	}
}

/**
 * Find the AI Studio API key in the environment.
 *
 * `.env` is loaded into `process.env` before this runs, so a key in the project
 * `.env` and one exported in the shell are found the same way.
 */
export function findAiStudioKey(): AiStudioKey | undefined {
	for (const variable of AI_STUDIO_KEY_VARIABLES) {
		const key = process.env[variable]?.trim();
		if (key) return { key, source: variable };
	}
	return undefined;
}

interface AiStudioModel {
	name?: string;
	version?: string;
	supportedGenerationMethods?: string[];
}

/** Read the error message out of an AI Studio JSON error body. */
function describeResponse(status: number, body: string): string {
	try {
		const parsed = JSON.parse(body) as { error?: { message?: string } };
		if (parsed.error?.message) return `${status}: ${parsed.error.message}`;
	} catch {
		// Not JSON; fall through to the raw body.
	}
	return `${status}: ${body.slice(0, 200)}`;
}

/**
 * List every model the API key can call.
 *
 * Unlike Model Garden, this endpoint is key-scoped and only returns models the
 * key may actually use, so the result needs no separate access check. Models
 * that cannot answer a chat turn (embedding, TTS) are filtered out by their
 * declared generation methods rather than by id.
 */
export async function fetchAiStudioCatalog(apiKey: string): Promise<ModelCatalog> {
	const entries: CatalogEntry[] = [];
	const seen = new Set<string>();
	let pageToken: string | undefined;

	do {
		const url = new URL(`${API_BASE}/models`);
		url.searchParams.set("key", apiKey);
		url.searchParams.set("pageSize", "1000");
		if (pageToken) url.searchParams.set("pageToken", pageToken);

		const response = await fetch(url);
		if (!response.ok) {
			throw new Error(`Could not list AI Studio models — ${describeResponse(response.status, await response.text())}`);
		}
		const body = (await response.json()) as { models?: AiStudioModel[]; nextPageToken?: string };

		for (const model of body.models ?? []) {
			// Only generateContent models can hold a conversation; the same list
			// carries embedding and prediction-only models.
			if (!model.supportedGenerationMethods?.includes("generateContent")) continue;
			const id = model.name?.replace(/^models\//, "");
			if (!id || seen.has(id)) continue;
			seen.add(id);
			// AI Studio publishes Google models only, all speaking the Gemini API.
			entries.push({
				id,
				publisher: "google",
				api: "gemini" satisfies ModelApi,
				available: true,
				...(model.version ? { version: model.version } : {}),
			});
		}
		pageToken = body.nextPageToken;
	} while (pageToken);

	if (entries.length === 0) {
		throw new Error(
			"The AI Studio API key lists no usable models. Check the key at https://aistudio.google.com/apikey",
		);
	}
	entries.sort((a, b) => a.id.localeCompare(b.id));
	return { project: CATALOG_PROJECT, location: CATALOG_LOCATION, fetchedAt: Date.now(), entries };
}

export interface AiStudioCatalogOptions {
	/** Ignore the cache and re-query the API. */
	refresh?: boolean;
	/** How long a cached catalog stays fresh. Defaults to 24 hours. */
	maxAgeMs?: number;
}

const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Get the AI Studio model catalog, preferring a recent local cache.
 *
 * Mirrors `loadCatalog`: a stale cache is still returned when the refresh
 * fails, so losing network access does not leave the CLI with no models.
 */
export async function loadAiStudioCatalog(apiKey: string, options: AiStudioCatalogOptions = {}): Promise<ModelCatalog> {
	const maxAge = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
	const cached = readCatalogCache(CATALOG_PROJECT, CATALOG_LOCATION);
	if (!options.refresh && cached && Date.now() - cached.fetchedAt < maxAge) return cached;

	try {
		const catalog = inheritChecks(await fetchAiStudioCatalog(apiKey), cached);
		saveCatalog(catalog);
		return catalog;
	} catch (error) {
		if (cached) return cached;
		throw error;
	}
}

/**
 * Verify an API key by listing models with it.
 *
 * Called before the first request so a bad key surfaces as a setup error rather
 * than a stream error.
 */
export async function verifyAiStudioKey(apiKey: string): Promise<void> {
	await fetchAiStudioCatalog(apiKey);
}

export interface AiStudioClientOptions {
	catalog?: ModelCatalog;
	/** Per-model rates, from user configuration. Absent means cost is unknown. */
	pricing?: PricingTable;
}

/**
 * Google AI Studio client, authenticated with an API key.
 *
 * AI Studio publishes only Google's own models, so every request goes to the
 * Gemini adapter — the same one Vertex uses, pointed at a different endpoint.
 */
export class AiStudioClient implements ModelClient {
	readonly keySource: string;
	catalog: ModelCatalog | undefined;
	readonly pricing: PricingTable;
	private readonly gemini: GeminiApi;

	constructor(key: AiStudioKey, options: AiStudioClientOptions = {}) {
		this.keySource = key.source;
		this.catalog = options.catalog;
		this.pricing = options.pricing ?? {};
		this.gemini = new GeminiApi({ kind: "aistudio", apiKey: key.key }, (model) => this.pricing[model]);
	}

	entryFor(model: string): CatalogEntry | undefined {
		return this.catalog?.entries.find((entry) => entry.id === model);
	}

	/**
	 * Every AI Studio model speaks the Gemini API, so routing cannot fail here
	 * the way it can on Vertex — an unknown id is rejected by the API instead.
	 */
	resolveApi(_model: string): ModelApi {
		return "gemini";
	}

	stream(model: string, context: Context, options: StreamOptions = {}): AsyncGenerator<StreamEvent> {
		return this.gemini.stream(model, context, options);
	}
}
