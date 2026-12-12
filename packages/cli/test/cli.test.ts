import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryTerminal, stripAnsi, TUI } from "@jtui/tui";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { pickDefaultModel } from "../src/config.ts";
import { StreamingView } from "../src/modes/streaming-view.ts";
import { buildSystemPrompt, loadProjectContext } from "../src/system-prompt.ts";

const workspaces: string[] = [];
function workspace(): string {
	const path = mkdtempSync(join(tmpdir(), "jtui-cli-"));
	workspaces.push(path);
	return path;
}

afterEach(() => {
	for (const path of workspaces.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("parseArgs", () => {
	it("defaults to an interactive run", () => {
		const args = parseArgs([]);
		expect(args).toMatchObject({ command: "run", print: false, errors: [] });
	});

	it("collects a multi-word prompt", () => {
		expect(parseArgs(["fix", "the", "build"]).prompt).toBe("fix the build");
	});

	it("parses flags with values", () => {
		const args = parseArgs(["-m", "gemini-3-pro-preview", "--location", "global", "--thinking", "high"]);
		expect(args).toMatchObject({ model: "gemini-3-pro-preview", location: "global", thinking: "high" });
	});

	it("recognises subcommands", () => {
		expect(parseArgs(["models"]).command).toBe("models");
		expect(parseArgs(["auth"]).command).toBe("auth");
		expect(parseArgs(["sessions"]).command).toBe("sessions");
	});

	it("implies print mode from --json", () => {
		const args = parseArgs(["--json", "hello"]);
		expect(args.print).toBe(true);
		expect(args.json).toBe(true);
	});

	it("requires a prompt in print mode", () => {
		expect(parseArgs(["-p"]).errors).toContain("--print requires a prompt");
	});

	it("accepts xhigh thinking", () => {
		expect(parseArgs(["--thinking", "xhigh"]).thinking).toBe("xhigh");
	});

	it("rejects an invalid thinking level", () => {
		expect(parseArgs(["--thinking", "extreme"]).errors[0]).toContain("--thinking must be one of");
	});

	it("rejects a non-numeric turn limit", () => {
		expect(parseArgs(["--max-turns", "zero"]).errors[0]).toContain("--max-turns");
	});

	it("reports a flag missing its value", () => {
		expect(parseArgs(["--model"]).errors).toContain("--model requires a value");
	});

	it("reports unknown options", () => {
		expect(parseArgs(["--nope"]).errors).toContain("unknown option: --nope");
	});

	it("parses --engine gcloud", () => {
		const args = parseArgs(["--engine", "gcloud"]);
		expect(args.engine).toBe("gcloud");
		expect(args.errors).toEqual([]);
	});

	it("parses --engine antigravity", () => {
		const args = parseArgs(["--engine", "antigravity"]);
		expect(args.engine).toBe("antigravity");
		expect(args.errors).toEqual([]);
	});

	it("parses --engine aistudio", () => {
		const args = parseArgs(["--engine", "aistudio"]);
		expect(args.engine).toBe("aistudio");
		expect(args.errors).toEqual([]);
	});

	it("rejects an invalid engine value", () => {
		expect(parseArgs(["--engine", "turbo"]).errors[0]).toContain(
			"--engine must be one of: aistudio | gcloud | antigravity",
		);
	});

	it("reports --engine missing its value", () => {
		expect(parseArgs(["--engine"]).errors).toContain("--engine requires a value");
	});

	it("handles help and version", () => {
		expect(parseArgs(["--help"]).command).toBe("help");
		expect(parseArgs(["--version"]).command).toBe("version");
	});
});

describe("system prompt", () => {
	it("includes the working directory", () => {
		const cwd = workspace();
		expect(buildSystemPrompt({ cwd })).toContain(cwd);
	});

	it("loads project instructions from JTUI.md", () => {
		const cwd = workspace();
		writeFileSync(join(cwd, "JTUI.md"), "Always use tabs.", "utf8");
		expect(loadProjectContext(cwd)).toMatchObject({ file: "JTUI.md" });
		expect(buildSystemPrompt({ cwd })).toContain("Always use tabs.");
	});

	it("prefers JTUI.md over AGENTS.md", () => {
		const cwd = workspace();
		writeFileSync(join(cwd, "AGENTS.md"), "from agents", "utf8");
		writeFileSync(join(cwd, "JTUI.md"), "from jtui", "utf8");
		expect(buildSystemPrompt({ cwd })).toContain("from jtui");
		expect(buildSystemPrompt({ cwd })).not.toContain("from agents");
	});

	it("falls back to AGENTS.md then CLAUDE.md", () => {
		const cwd = workspace();
		writeFileSync(join(cwd, "CLAUDE.md"), "from claude", "utf8");
		expect(loadProjectContext(cwd)?.file).toBe("CLAUDE.md");
	});

	it("can skip project context", () => {
		const cwd = workspace();
		writeFileSync(join(cwd, "JTUI.md"), "secret instructions", "utf8");
		expect(buildSystemPrompt({ cwd, noProjectContext: true })).not.toContain("secret instructions");
	});

	it("names the model it is actually serving", () => {
		const cwd = workspace();
		const prompt = buildSystemPrompt({ cwd, model: "claude-opus-4-8", publisher: "anthropic" });
		expect(prompt).toContain("claude-opus-4-8");
		expect(prompt).toContain("anthropic");
	});

	it("never asserts a provider the session is not using", () => {
		const cwd = workspace();
		// A hardcoded family name here gets repeated to the user as fact, and is
		// wrong for every model from another publisher.
		for (const model of ["claude-opus-4-8", "gemini-2.5-pro"]) {
			const prompt = buildSystemPrompt({ cwd, model });
			const other = model.startsWith("claude") ? "Gemini" : "Claude";
			expect(prompt, `${model} must not claim ${other}`).not.toContain(other);
		}
	});

	it("names the active engine service in the model line", () => {
		const cwd = workspace();
		expect(buildSystemPrompt({ cwd, model: "gemini-4-neon", publisher: "google", engine: "aistudio" })).toContain(
			"Model: gemini-4-neon (google), served through Google AI Studio",
		);
		expect(buildSystemPrompt({ cwd, model: "gemini-4-neon", publisher: "google", engine: "gcloud" })).toContain(
			"Model: gemini-4-neon (google), served through Google Cloud Vertex AI",
		);
		expect(buildSystemPrompt({ cwd, model: "Claude Opus", engine: "antigravity" })).toContain(
			"Model: Claude Opus, served through Antigravity CLI",
		);
	});

	it("omits the model line when none is given", () => {
		const cwd = workspace();
		expect(buildSystemPrompt({ cwd })).not.toContain("Model:");
	});

	it("ignores an empty instruction file", () => {
		const cwd = workspace();
		writeFileSync(join(cwd, "JTUI.md"), "   \n", "utf8");
		expect(loadProjectContext(cwd)).toBeUndefined();
	});
});

describe("StreamingView", () => {
	it("commits finished lines and keeps the growing tail", () => {
		const committed: string[] = [];
		const view = new StreamingView((lines) => committed.push(...lines));

		view.append("first line\nsecond line\nthird");
		const tail = view.render(80);

		// Everything above the last line can no longer change.
		expect(committed.map(stripAnsi)).toEqual(["first line", "second line"]);
		expect(tail.map(stripAnsi)).toEqual(["third"]);
	});

	it("never commits the same line twice", () => {
		const committed: string[] = [];
		const view = new StreamingView((lines) => committed.push(...lines));

		view.append("one\ntwo\n");
		view.render(80);
		view.append("three\n");
		view.render(80);
		view.finish(80);

		expect(committed.map(stripAnsi).filter((line) => line === "one")).toHaveLength(1);
		expect(committed.map(stripAnsi)).toEqual(["one", "two", "three", ""]);
	});

	it("flushes the tail on finish and resets", () => {
		const committed: string[] = [];
		const view = new StreamingView((lines) => committed.push(...lines));

		view.append("only line");
		view.render(80);
		expect(committed).toHaveLength(0);

		view.finish(80);
		expect(committed.map(stripAnsi)).toEqual(["only line"]);
		expect(view.isEmpty).toBe(true);
	});

	it("does nothing when finishing an empty view", () => {
		const committed: string[] = [];
		const view = new StreamingView((lines) => committed.push(...lines));
		view.finish(80);
		expect(committed).toHaveLength(0);
	});

	it("renders markdown as it streams", () => {
		const committed: string[] = [];
		const view = new StreamingView((lines) => committed.push(...lines));
		view.append("# Heading\nbody text");
		view.render(80);
		expect(stripAnsi(committed[0] ?? "")).toBe("Heading");
	});
});

describe("pickDefaultModel", () => {
	it("prefers Gemini 4 models when available", () => {
		expect(pickDefaultModel(["gemini-3.8-flash", "gemini-3.1-pro-preview", "gemini-4-argon", "gemini-4-neon"])).toBe(
			"gemini-4-neon",
		);
	});

	it("prefers a Gemini pro model", () => {
		expect(pickDefaultModel(["gemini-2.5-flash", "gemini-2.5-pro", "claude-sonnet-4-5"])).toBe("gemini-2.5-pro");
	});

	it("picks the newest within a tier", () => {
		expect(pickDefaultModel(["gemini-2.5-pro", "gemini-3.5-pro"])).toBe("gemini-3.5-pro");
	});

	it("falls back to Claude when no Gemini model is available", () => {
		expect(pickDefaultModel(["claude-sonnet-4-5", "claude-haiku-4-5"])).toBe("claude-sonnet-4-5");
	});

	it("returns undefined when nothing is available", () => {
		expect(pickDefaultModel([])).toBeUndefined();
	});

	it("still returns something for unrecognised ids", () => {
		expect(pickDefaultModel(["some-new-model"])).toBe("some-new-model");
	});
});

describe("StreamingView driven by a real TUI", () => {
	/**
	 * Regression: committing from inside render() used to re-enter TUI.render
	 * through addStatic, which re-entered StreamingView.render with a stale
	 * committed count and recursed until the stack blew. Only reproduces with
	 * multi-line output, which single-line replies never produced.
	 */
	it("does not recurse when commits happen during render", () => {
		const terminal = new MemoryTerminal(60, 20);
		const tui = new TUI(terminal);
		const view = new StreamingView((lines) => tui.addStatic(lines));
		tui.root.add(view);
		tui.start();

		view.append("line one\nline two\nline three\nline four\ntail");
		expect(() => tui.render()).not.toThrow();

		const output = stripAnsi(terminal.text());
		expect(output).toContain("line one");
		expect(output).toContain("line four");
	});

	it("commits each line to scrollback exactly once", () => {
		const terminal = new MemoryTerminal(60, 20);
		const tui = new TUI(terminal);
		// Record what reaches scrollback while still driving the real TUI, so
		// the re-entrant path is exercised. The uncommitted tail is redrawn in
		// the live region every frame, so terminal bytes are not the measure —
		// what got committed is.
		const committed: string[] = [];
		const view = new StreamingView((lines) => {
			committed.push(...lines.map(stripAnsi));
			tui.addStatic(lines);
		});
		tui.root.add(view);
		tui.start();

		for (const chunk of ["alpha\n", "beta\n", "gamma\n", "delta"]) {
			view.append(chunk);
			tui.render();
		}
		view.finish(60);

		expect(committed.filter((line) => line.length > 0)).toEqual(["alpha", "beta", "gamma", "delta"]);
	});

	it("survives a long repetitive response", () => {
		const terminal = new MemoryTerminal(80, 24);
		const tui = new TUI(terminal);
		const view = new StreamingView((lines) => tui.addStatic(lines));
		tui.root.add(view);
		tui.start();

		// A model stuck in a loop: the shape that originally crashed the TUI.
		for (let index = 0; index < 200; index++) {
			view.append("I don't have that detail exposed to me, only the provider.\n");
			expect(() => tui.render()).not.toThrow();
		}
		expect(() => view.finish(80)).not.toThrow();
	});
});

describe("compaction wiring", () => {
	it("parses the disable flag", () => {
		expect(parseArgs(["--no-compaction"]).noCompaction).toBe(true);
		expect(parseArgs([]).noCompaction).toBe(false);
	});
});
