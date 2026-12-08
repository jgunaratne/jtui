import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { AI_STUDIO_KEY_VARIABLES, type EngineMode } from "@jtui/ai";

/** Which `.env` file supplied each variable it set. Shell-exported variables are absent. */
export type EnvOrigins = Map<string, string>;

/**
 * Where jtui looks for `.env`, in precedence order.
 *
 * The last entry is the `.env` beside the installation itself: jtui is normally
 * run from whatever directory you are working in, so a key kept next to the
 * source would otherwise only be found while sitting in that directory.
 */
export function envFilePaths(cwd: string): string[] {
	const here = dirname(fileURLToPath(import.meta.url));
	// Resolves for both src/ (dev) and dist/ (built) layouts: packages/cli/<dir>.
	return [join(cwd, ".env"), join(homedir(), ".jtui", ".env"), join(here, "..", "..", "..", ".env")];
}

/**
 * Load environment from `.env` files, so deployment-specific and sensitive
 * settings (an API key, the Antigravity CLI path) stay out of committed source.
 *
 * A variable already set is never overwritten, so reading the files in order
 * gives precedence order: an exported variable wins, then each file in turn.
 * Missing or unreadable files are ignored.
 *
 * Returns which file supplied each variable it set, so callers can tell a key
 * the user put in `.env` from one that happens to be exported in the shell.
 */
export function loadEnvFiles(paths: string[]): EnvOrigins {
	const origins: EnvOrigins = new Map();
	for (const path of paths) {
		let parsed: Record<string, string>;
		try {
			parsed = parseEnv(readFileSync(path, "utf8")) as Record<string, string>;
		} catch {
			continue;
		}
		for (const [name, value] of Object.entries(parsed)) {
			if (process.env[name] !== undefined) continue;
			process.env[name] = value;
			origins.set(name, path);
		}
	}
	return origins;
}

/**
 * The `.env` file that supplied an AI Studio key, if any did.
 *
 * Only a non-blank value counts, matching `findAiStudioKey`.
 */
export function aiStudioKeyEnvFile(origins: EnvOrigins): string | undefined {
	for (const variable of AI_STUDIO_KEY_VARIABLES) {
		const path = origins.get(variable);
		if (path && process.env[variable]?.trim()) return path;
	}
	return undefined;
}

/**
 * Pick the engine for this run.
 *
 * An explicit `--engine` wins, then a saved default. With neither, an AI Studio
 * key in a `.env` file selects `aistudio` — putting the key there is the setup
 * step for that engine. A key that is merely exported in the shell does not,
 * because `GOOGLE_API_KEY` is commonly set for unrelated tools.
 */
export function chooseEngine(options: {
	flag?: EngineMode;
	saved?: EngineMode;
	aiStudioKeyInEnvFile: boolean;
}): EngineMode {
	return options.flag ?? options.saved ?? (options.aiStudioKeyInEnvFile ? "aistudio" : "gcloud");
}

/**
 * Whether a run that defaulted to gcloud may fall back to AI Studio when
 * Google Cloud credentials are unavailable.
 *
 * Not when the user asked for Vertex: `--engine gcloud`, or any flag that only
 * means something there (`--project`, `--location`, `--credentials`). A saved
 * gcloud default does allow it — it is a preference, not a demand for this run.
 */
export function canFallBackToAiStudio(args: {
	engine?: EngineMode;
	project?: string;
	location?: string;
	credentialsFile?: string;
}): boolean {
	return args.engine !== "gcloud" && !args.project && !args.location && !args.credentialsFile;
}

/**
 * Say where jtui looked for `.env`, after a setting that belongs there is
 * missing. Without this the advice to "set it in .env" gives no way to tell
 * which `.env` was read.
 */
export function reportEnvSearch(cwd: string): void {
	process.stderr.write("  Looked for .env in:\n");
	for (const path of envFilePaths(cwd)) {
		process.stderr.write(`    ${path}${existsSync(path) ? "" : "  (not found)"}\n`);
	}
}
