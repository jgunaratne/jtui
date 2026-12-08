import type { CatalogEntry, ModelApi, ModelCatalog } from "./catalog.ts";
import type { PricingTable } from "./models.ts";
import type { Context, StreamEvent, StreamOptions } from "./types.ts";

/** Which backend handles model requests. */
export type EngineMode = "gcloud" | "antigravity" | "aistudio";

/** Every engine, with the one-line description the pickers and help text use. */
export const ENGINES = [
	{ mode: "aistudio", description: "Google AI Studio, with an API key (primary)" },
	{ mode: "gcloud", description: "direct Vertex AI on a Google Cloud project" },
	{ mode: "antigravity", description: "route through the Antigravity CLI" },
] as const satisfies ReadonlyArray<{ mode: EngineMode; description: string }>;

/** Whether a string names an engine. */
export function isEngineMode(value: string): value is EngineMode {
	return ENGINES.some((engine) => engine.mode === value);
}

/**
 * Common interface for model backends.
 *
 * VertexClient (gcloud) calls Vertex AI directly, AiStudioClient calls the
 * Generative Language API with an API key, and AntigravityClient routes through
 * the Antigravity CLI. Consumers that only need to stream should accept this
 * interface rather than a concrete class.
 */
export interface ModelClient {
	/** Stream one assistant turn. */
	stream(model: string, context: Context, options?: StreamOptions): AsyncGenerator<StreamEvent>;
	/** Catalog entry for a model id, if it was discovered. */
	entryFor(model: string): CatalogEntry | undefined;
	/** Resolve which API a model speaks. */
	resolveApi(model: string): ModelApi;
	/** Discovered models. */
	catalog: ModelCatalog | undefined;
	/** Per-model rates, from user configuration. */
	readonly pricing: PricingTable;
}
