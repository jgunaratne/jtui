import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { GoogleAuth } from "google-auth-library";
import type { VertexCredentials } from "./auth.ts";
import { latestModels, parseModelVersion } from "./versions.ts";

const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

/** Which request format a model speaks. */
export type ModelApi = "gemini" | "anthropic";

/**
 * Model Garden publishers to enumerate.
 *
 * Only the publisher list is fixed — the models under each publisher are read
 * live from the API, so a model that appears in your project shows up without
 * a jtui release. Publishers with no adapter yet are still discovered and
 * reported, just marked unsupported.
 */
export const PUBLISHERS = [
	"google",
	"anthropic",
	"meta",
	"mistralai",
	"ai21",
	"cohere",
	"deepseek-ai",
	"qwen",
	"openai",
	"nvidia",
] as const;

export type Publisher = (typeof PUBLISHERS)[number];

/** Publishers jtui can actually send requests to. */
const PUBLISHER_APIS: Partial<Record<string, ModelApi>> = {
	google: "gemini",
	anthropic: "anthropic",
};

export interface CatalogEntry {
	id: string;
	publisher: string;
	/** Undefined when jtui has no adapter for this publisher. */
	api: ModelApi | undefined;
	/** Version reported by Model Garden, when present. */
	version?: string;
	/**
	 * Whether a real request to this model succeeded, as recorded by
	 * `jtui models --check`. Undefined means never checked — being listed by
	 * Model Garden says nothing about whether the project may call it.
	 */
	available?: boolean;
	/** Why the check failed, when `available` is false. */
	unavailableReason?: string;
	/** Unix millis of the last check. */
	checkedAt?: number;
}

export interface ModelCatalog {
	project: string;
	location: string;
	/** Unix millis when this catalog was fetched. */
	fetchedAt: number;
	entries: CatalogEntry[];
}

/**
 * Models jtui can send a request to, sorted by publisher then id.
 *
 * Excludes models a check proved uncallable, then drops specialty models that
 * cannot do text/agent work (TTS, embedding, live audio), then keeps only the
 * newest release of each line. Unchecked models are kept: an unverified model
 * is assumed usable rather than hidden on a guess. Superseded ids remain
 * callable with an explicit `-m`.
 */
export function supportedModels(catalog: ModelCatalog): CatalogEntry[] {
	const latest = latestModels(conversationalModels(catalog));
	// Keep only the newest major generation per publisher so older generations,
	// unversioned aliases, and previews do not clutter the list. Any hidden id
	// remains callable explicitly with `-m`.
	const maxMajor = new Map<string, number>();
	for (const entry of latest) {
		const major = Math.floor(parseModelVersion(entry.id, entry.api).version);
		const current = maxMajor.get(entry.publisher) ?? 0;
		if (major > current) maxMajor.set(entry.publisher, major);
	}
	return latest
		.filter((entry) => {
			const floor = maxMajor.get(entry.publisher) ?? 0;
			return floor === 0 || Math.floor(parseModelVersion(entry.id, entry.api).version) >= floor;
		})
		.sort((a, b) => {
			if (a.publisher !== b.publisher) return a.publisher.localeCompare(b.publisher);
			const va = parseModelVersion(a.id, a.api).version;
			const vb = parseModelVersion(b.id, b.api).version;
			if (va !== vb) return vb - va;
			return a.id.localeCompare(b.id, "en", { numeric: true });
		});
}

/**
 * Id patterns that mark a model as non-conversational, specialty, or internal
 * legacy variants. These models have adapters but are not useful as coding
 * agents; any of them can still be called explicitly with `-m`.
 */
const NON_CONVERSATIONAL =
	/(?:-(?:tts|embedding|live|image|transcribe|robotics|computer-use|1p-thoughts|windsurf|test)\b|^(?:lyria|nano-banana|deep-research)\b|-nano-banana\b)/;

/** Callable, conversational models — excludes TTS, embedding, live audio. */
export function conversationalModels(catalog: ModelCatalog): CatalogEntry[] {
	return callableModels(catalog).filter((entry) => !NON_CONVERSATIONAL.test(entry.id));
}

/** Callable models, including ones superseded by a newer release. */
export function callableModels(catalog: ModelCatalog): CatalogEntry[] {
	return catalog.entries.filter((entry) => entry.api !== undefined && entry.available !== false);
}

/** Models with an adapter, including ones a check proved uncallable. */
export function adapterModels(catalog: ModelCatalog): CatalogEntry[] {
	return catalog.entries.filter((entry) => entry.api !== undefined);
}

interface PublisherModel {
	name?: string;
	versionId?: string;
}

/**
 * Read every model the project can see for one publisher.
 *
 * The Model Garden catalog lives on v1beta1, is not project-scoped, caps page
 * size at 300, and needs the quota-project header for non-Google publishers.
 */
async function fetchPublisher(
	credentials: VertexCredentials,
	publisher: string,
	auth: GoogleAuth,
): Promise<CatalogEntry[]> {
	const client = await auth.getClient();
	const host =
		credentials.location === "global"
			? "aiplatform.googleapis.com"
			: `${credentials.location}-aiplatform.googleapis.com`;
	const base = `https://${host}/v1beta1/publishers/${publisher}/models?pageSize=300`;
	const api = PUBLISHER_APIS[publisher];

	const entries: CatalogEntry[] = [];
	const seen = new Set<string>();
	let pageToken: string | undefined;
	do {
		const url = pageToken ? `${base}&pageToken=${encodeURIComponent(pageToken)}` : base;
		const response = await client.request<{ publisherModels?: PublisherModel[]; nextPageToken?: string }>({
			url,
			// Required for third-party publishers; harmless for Google.
			headers: { "x-goog-user-project": credentials.project },
		});
		for (const model of response.data.publisherModels ?? []) {
			const id = model.name?.split("/").pop();
			if (!id || seen.has(id)) continue;
			seen.add(id);
			entries.push({ id, publisher, api, ...(model.versionId ? { version: model.versionId } : {}) });
		}
		pageToken = response.data.nextPageToken;
	} while (pageToken);
	return entries;
}

/**
 * Discover every model available to this project and location, across all
 * publishers. Publishers the project cannot see are skipped silently.
 */
export async function fetchCatalog(credentials: VertexCredentials): Promise<ModelCatalog> {
	const auth = new GoogleAuth({ scopes: [CLOUD_PLATFORM_SCOPE] });
	const results = await Promise.all(
		PUBLISHERS.map((publisher) => fetchPublisher(credentials, publisher, auth).catch(() => [] as CatalogEntry[])),
	);
	const entries = results.flat().sort((a, b) => {
		if (a.publisher !== b.publisher) return a.publisher.localeCompare(b.publisher);
		return a.id.localeCompare(b.id);
	});
	if (entries.length === 0) {
		throw new Error(
			`No models visible to project "${credentials.project}" in "${credentials.location}". Check that the Vertex AI API is enabled and the location is valid.`,
		);
	}
	return { project: credentials.project, location: credentials.location, fetchedAt: Date.now(), entries };
}

function cachePath(project: string, location: string): string {
	return join(homedir(), ".jtui", "catalog", `${project}-${location}.json`);
}

/**
 * Read a cached catalog, or undefined when there is none.
 *
 * Keyed by the catalog's own project/location pair, so every engine gets its
 * own file — the gcloud, antigravity and aistudio catalogs never collide.
 */
export function readCatalogCache(project: string, location: string): ModelCatalog | undefined {
	const path = cachePath(project, location);
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as ModelCatalog;
		if (!Array.isArray(parsed.entries) || parsed.entries.length === 0) return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}

/** Persist a catalog, including any recorded check results. */
export function saveCatalog(catalog: ModelCatalog): void {
	const path = cachePath(catalog.project, catalog.location);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
}

/**
 * Carry check results from a previous catalog onto freshly discovered entries,
 * so re-querying the source does not discard what `--check` established.
 */
export function inheritChecks(fresh: ModelCatalog, previous: ModelCatalog | undefined): ModelCatalog {
	if (!previous) return fresh;
	const byId = new Map(previous.entries.map((entry) => [entry.id, entry]));
	return {
		...fresh,
		entries: fresh.entries.map((entry) => {
			const old = byId.get(entry.id);
			if (old?.checkedAt === undefined) return entry;
			return {
				...entry,
				available: old.available,
				...(old.unavailableReason ? { unavailableReason: old.unavailableReason } : {}),
				checkedAt: old.checkedAt,
			};
		}),
	};
}

export interface CatalogOptions {
	/** Ignore the cache and re-query the API. */
	refresh?: boolean;
	/** How long a cached catalog stays fresh. Defaults to 24 hours. */
	maxAgeMs?: number;
}

const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Get the model catalog, preferring a recent local cache.
 *
 * Discovery costs a handful of API calls, so the result is cached per
 * project/location. A stale cache is still returned if the refresh fails, so
 * losing network access does not leave the CLI with no models.
 */
export async function loadCatalog(credentials: VertexCredentials, options: CatalogOptions = {}): Promise<ModelCatalog> {
	const maxAge = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
	const cached = readCatalogCache(credentials.project, credentials.location);
	if (!options.refresh && cached && Date.now() - cached.fetchedAt < maxAge) return cached;

	try {
		const catalog = inheritChecks(await fetchCatalog(credentials), cached);
		saveCatalog(catalog);
		return catalog;
	} catch (error) {
		if (cached) return cached;
		throw error;
	}
}
