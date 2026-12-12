# Development rules

Instructions for agents (and humans) working in this repo.

## Style

- Answer the question first, then make edits.
- Be direct and concise. No filler, no emoji in commits or code.
- Say plainly whether you agree or disagree before describing what you changed.

## Code

- Read a file in full before making wide-ranging changes to it.
- No `any` unless there is no alternative. Prefer `unknown` plus a narrowing check.
- Use only erasable TypeScript syntax: no `enum`, `namespace`, parameter properties, or `import =`.
  The root config sets `erasableSyntaxOnly`, and the dev runner strips types without emitting.
- Top-level imports only. No `await import()` or inline `import("pkg").Type`.
- Intra-package imports use relative paths with the `.ts` extension. Cross-package imports use the
  bare specifier (`@jtui/ai`), which resolves to source in dev and to `dist/` when built.
- Comment what is non-obvious. Do not restate the code.
- Keep layering intact: `tui` depends on nothing, `ai` on nothing internal, `agent` on `ai`, `cli` on
  all three. Never import upward.

## Commands

After code changes:

```bash
npm run check     # biome + tsc --noEmit; fix everything it reports
npm test          # vitest
```

Do not run `npm run build` unless you are testing the packaged output.

## Tests

- Tests must not call Vertex AI. Stub the client, as `packages/agent/test/agent-loop.test.ts` does.
- Use `MemoryTerminal` to assert on TUI output; it records every byte written.
- If you touch a test, run it and iterate until it passes.

## Terminal rendering

- The TUI writes escape sequences by hand. Every helper that moves the cursor **returns** its
  sequence rather than writing it, so callers must include the return value in their buffer.
  Dropping it silently misplaces output.
- `TUI` tracks `cursorRow` as an offset inside the dynamic region. Any code path that moves the
  cursor must keep that field accurate or the next frame will render in the wrong place.
- Components render to `string[]`; lines must never contain `\n`.
- Escape sequences in source are written as `\x1b`, never as raw control bytes.

## Models

- **Never hardcode a model list.** Availability is discovered at runtime in
  `packages/ai/src/catalog.ts` and cached under `~/.jtui/catalog/`. A different account or region
  must yield a different list with no code change.
- `packages/ai/src/models.ts` derives capabilities (thinking style, limits) from the model id's
  family and version, so a model released tomorrow is handled without an edit. Add a rule there, not
  a model entry.
- The only fixed list is `PUBLISHERS` in `catalog.ts`, plus the publisher→adapter map. Models within
  a publisher are always dynamic.
- `supportedModels()` in `packages/ai/src/catalog.ts` filters out non-coding/specialty/legacy
  internal models (`NON_CONVERSATIONAL`), keeps the newest release per line (`latestModels` in
  `packages/ai/src/versions.ts`, breaking version ties by newer id/date), keeps only the newest
  major generation per publisher, and sorts newest-first. Any hidden model remains callable via
  `-m`.
- `pickDefaultModel()` in `packages/cli/src/config.ts` prefers Gemini 4+ models first, then
  `gemini-*-pro(-preview)?`, then Claude Opus/Sonnet, then `gemini-*-flash`.
- **Never invent pricing.** jtui ships no rates; they come from the user's `pricing` config. Cost
  reports as unknown otherwise, which is the honest outcome.

## Provider adapters

- One adapter per publisher API under `packages/ai/src/api/`, each exposing the same
  `stream(model, context, options)` contract and translating to and from the shared types in
  `types.ts`. `client.ts` routes; adapters never know about each other.
- Adapters must not throw for request failures — encode them as a final `done` event with
  `stopReason: "error"` so the agent loop stays uniform.
- Gemini ids are matched on `gemini-N` anywhere in the id (`geminiMajorVersion`), not only at the
  start, so prefixed ids from other hosts get Gemini 3+ handling. `xhigh` is clamped to `high`
  unless `supportsXHigh` (Gemini 4+); never send XHIGH to a model that has not been shown to take it.
- `@google/genai` 3.x defaults AI Studio to API `v1`; jtui pins `AI_STUDIO_API_VERSION` (`v1beta`)
  for both the SDK client and model listing. Vertex uses `enterprise: true` (3.x's name for it).
- Thinking blocks carry provider-specific signatures. When converting history, drop thinking from
  turns produced by a *different* provider (compare `AssistantMessage.model`) — replaying a foreign
  signature is rejected by the API. Both adapters have a test for this.
- Claude on Vertex: adaptive thinking plus `output_config.effort` on 4.6+, `budget_tokens` below
  that, and never send `temperature`/`top_p`/`top_k` — current models reject them.

## Long-running turns

- The spinner must keep animating for the whole turn except while text is streaming. A tool run is
  the longest and quietest phase, and a frozen screen reads as a hang — use `loader.begin(label)`,
  never `loader.stop()`, when work continues.
- Compaction rewrites the head of `state.messages`. `Session.sync` tracks an index, so a host that
  compacts must call `session.recordCompaction(state, removed)` as soon as it sees the `compacted`
  event; otherwise later messages are logged at the wrong offsets and silently lost.
- `findCutPoint` must only cut at a user turn; cutting elsewhere orphans a tool result from its call
  and both APIs reject it.

## Engines

- An engine is a backend for model requests: `gcloud` (Vertex AI), `aistudio` (Google AI Studio),
  `antigravity` (the Antigravity CLI). Each implements `ModelClient` in `packages/ai/src/`.
- Add an engine by adding it to `ENGINES` in `engine.ts`; the CLI flag validation, the `/engine`
  picker and the help text all read that list. Never write a new hardcoded engine list.
- Never branch on `client instanceof X` to decide which engine is active — the CLI tracks the
  `EngineMode` explicitly. `instanceof` is only for reaching a field one client alone has.
- `buildSystemPrompt()` in `packages/cli/src/system-prompt.ts` takes the active `EngineMode` (and
  is rebuilt on `/model` and `/engine`) so the prompt names the real serving backend (`Google AI
  Studio`, `Google Cloud Vertex AI`, or `Antigravity CLI`) instead of hardcoding Vertex AI.

## Google Cloud

- The `gcloud` engine authenticates through Application Default Credentials. Do not add an API-key
  path to it; API keys belong to the `aistudio` engine, which is key-only by design.
- Errors from Vertex should be translated in `formatVertexError` so users get an actionable message
  (which project, which location, which command to run) rather than a bare status code.
  `formatAiStudioError` does the same for AI Studio, in terms of the key rather than the project.
- AI Studio is the primary engine. With no `--engine` and no saved engine, any AI Studio key
  selects `aistudio`; `gcloud` is used only without one (`chooseEngine` in
  `packages/cli/src/env.ts`).
- When gcloud credentials fail and any AI Studio key is set, the CLI falls back to `aistudio`
  unless `canFallBackToAiStudio` says Vertex was requested explicitly. Keep that check in one place.
- Never print an API key. `jtui auth` shows the variable it came from and a masked value.
- Secrets and install paths live in `.env`, read from the working directory, then `~/.jtui/.env`,
  then beside the installation. jtui is run from the user's project, not its own checkout, so any
  new `.env` setting must keep working from an unrelated directory — and a "set it in .env" error
  must say which paths were searched (`reportEnvSearch`).
