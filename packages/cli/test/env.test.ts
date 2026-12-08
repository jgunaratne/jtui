import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { aiStudioKeyEnvFile, canFallBackToAiStudio, chooseEngine, loadEnvFiles } from "../src/env.ts";

const KEY_VARIABLES = ["GOOGLE_AI_STUDIO_API_KEY", "AI_STUDIO_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"];
const TOUCHED = [...KEY_VARIABLES, "JTUI_TEST_SETTING"];

let dir: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jtui-env-"));
	saved = Object.fromEntries(TOUCHED.map((name) => [name, process.env[name]]));
	for (const name of TOUCHED) delete process.env[name];
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	for (const name of TOUCHED) {
		if (saved[name] === undefined) delete process.env[name];
		else process.env[name] = saved[name];
	}
});

function envFile(name: string, contents: string): string {
	const path = join(dir, name);
	writeFileSync(path, contents);
	return path;
}

describe("loadEnvFiles", () => {
	it("loads variables and records which file supplied them", () => {
		const path = envFile("a.env", "GEMINI_API_KEY=from-file\n");
		const origins = loadEnvFiles([path]);
		expect(process.env.GEMINI_API_KEY).toBe("from-file");
		expect(origins.get("GEMINI_API_KEY")).toBe(path);
	});

	it("never overrides an exported variable, and does not claim it", () => {
		process.env.GEMINI_API_KEY = "exported";
		const origins = loadEnvFiles([envFile("a.env", "GEMINI_API_KEY=from-file\n")]);
		expect(process.env.GEMINI_API_KEY).toBe("exported");
		expect(origins.has("GEMINI_API_KEY")).toBe(false);
	});

	it("gives earlier files precedence and skips missing ones", () => {
		const first = envFile("a.env", "JTUI_TEST_SETTING=first\n");
		const second = envFile("b.env", "JTUI_TEST_SETTING=second\n");
		const origins = loadEnvFiles([join(dir, "missing.env"), first, second]);
		expect(process.env.JTUI_TEST_SETTING).toBe("first");
		expect(origins.get("JTUI_TEST_SETTING")).toBe(first);
	});
});

describe("aiStudioKeyEnvFile", () => {
	it("finds a key that came from a .env file", () => {
		const path = envFile("a.env", "GOOGLE_API_KEY=abc\n");
		expect(aiStudioKeyEnvFile(loadEnvFiles([path]))).toBe(path);
	});

	it("ignores a key exported only in the shell", () => {
		process.env.GOOGLE_API_KEY = "exported";
		expect(aiStudioKeyEnvFile(loadEnvFiles([envFile("a.env", "JTUI_TEST_SETTING=x\n")]))).toBeUndefined();
	});

	it("ignores a blank key, like the .env.example placeholder left empty", () => {
		expect(aiStudioKeyEnvFile(loadEnvFiles([envFile("a.env", "GEMINI_API_KEY=\n")]))).toBeUndefined();
	});
});

describe("chooseEngine", () => {
	it("uses aistudio when a .env key exists and nothing else is chosen", () => {
		expect(chooseEngine({ aiStudioKeyInEnvFile: true })).toBe("aistudio");
	});

	it("defaults to gcloud without a .env key", () => {
		expect(chooseEngine({ aiStudioKeyInEnvFile: false })).toBe("gcloud");
	});

	it("lets the flag and the saved default win over the .env key", () => {
		expect(chooseEngine({ flag: "gcloud", aiStudioKeyInEnvFile: true })).toBe("gcloud");
		expect(chooseEngine({ saved: "antigravity", aiStudioKeyInEnvFile: true })).toBe("antigravity");
		expect(chooseEngine({ flag: "aistudio", saved: "gcloud", aiStudioKeyInEnvFile: false })).toBe("aistudio");
	});
});

describe("canFallBackToAiStudio", () => {
	it("allows the fallback when gcloud was only the default", () => {
		expect(canFallBackToAiStudio({})).toBe(true);
	});

	it("refuses when the user asked for Vertex explicitly", () => {
		expect(canFallBackToAiStudio({ engine: "gcloud" })).toBe(false);
		expect(canFallBackToAiStudio({ project: "my-project" })).toBe(false);
		expect(canFallBackToAiStudio({ location: "global" })).toBe(false);
		expect(canFallBackToAiStudio({ credentialsFile: "/key.json" })).toBe(false);
	});
});
