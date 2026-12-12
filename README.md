# jtui

A terminal coding agent for Gemini models. The primary way in is a **Google AI Studio API key**:
drop it in `.env` and run `jtui`. **Google Cloud Vertex AI** is also supported, for every model a
GCP project can call, including Claude — jtui speaks each publisher's native API and routes per
model.

Architecturally it follows [pi](https://github.com/earendil-works/pi): a layered monorepo where the
terminal UI, the model client, the agent runtime, and the CLI are separate packages.

**Nothing about the model list is hardcoded.** jtui asks AI Studio which models your key can call
(or, on Vertex, queries Model Garden for your project), so new models appear without a jtui
release.

```
❯ There is a bug in src/math.js. Find it and fix it.

● read 1ms
  1     export function add(a, b) {
  2       return a - b;
  3     }

● edit 2ms
  Edited src/math.js (1 replacement).

Fixed src/math.js:2 — add was subtracting instead of adding.
```

## Packages

| Package | Description |
|---|---|
| [`@jtui/tui`](packages/tui) | Terminal UI library with differential rendering |
| [`@jtui/ai`](packages/ai) | Model clients (AI Studio, Vertex AI): auth, model discovery, per-publisher API adapters |
| [`@jtui/agent`](packages/agent) | Agent loop, tool execution, session persistence |
| [`@jtui/cli`](packages/cli) | The `jtui` command: tools, prompts, interactive and print modes |

Each layer depends only on the ones above it.

## Setup

Requires Node 22.19+ and a Google AI Studio API key.

```bash
git clone git@github.com:jgunaratne/jtui.git
cd jtui
npm install
npm run build
```

Create a key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey) and put it in
`.env` in the repo (copy `.env.example`), or in `~/.jtui/.env`:

```bash
echo 'GEMINI_API_KEY=your-key' > .env
./jtui-dev.sh auth     # confirms the key works and which .env it came from
./jtui-dev.sh          # start
```

That is the whole setup. With a key present, jtui uses AI Studio by default.

### Optional: Google Cloud Vertex AI

Use Vertex instead to reach Claude and other non-Google models, or to bill a GCP project. jtui
uses it when no AI Studio key is configured, or with `--engine gcloud`. One-time setup:

```bash
gcloud auth application-default login
gcloud config set project YOUR_PROJECT_ID
gcloud services enable aiplatform.googleapis.com
```

Most Claude models are not served from `us-central1` (the default), so set the
`global` endpoint once:

```bash
mkdir -p ~/.jtui && echo '{"location":"global"}' > ~/.jtui/config.json
```

Then check it resolves — `jtui --engine gcloud auth` prints the project, location, and
where each came from, and is the first place to look if anything fails:

```bash
./jtui-dev.sh --engine gcloud auth
```

### Running `jtui` from anywhere

Put the built entry point on your `PATH`:

```bash
mkdir -p ~/.local/bin
ln -sf "$PWD/packages/cli/dist/cli.js" ~/.local/bin/jtui
```

If that directory is not already on your `PATH`, add it (`~/.zshrc` on macOS,
`~/.bashrc` on most Linux):

```bash
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc
source ~/.zshrc
```

Now `jtui` works from any directory:

```bash
cd ~/any/project
jtui
```

Three caveats:

- The symlink points at `dist/`, so **run `npm run build` after changing jtui's source**
  or you keep running the old binary. To always run current source, point the symlink at
  `jtui-dev.sh` instead — no build step, slightly slower startup.
- **Keep the repo where it is, with its `node_modules`.** The symlink resolves to the real
  path and loads `@jtui/*` from the repo.
- Config and `~/.jtui/.env` live in `~/.jtui/`, which is **per machine** — copy your key (and,
  for Vertex, the `location` step) to each one.

`npm link --workspace @jtui/cli` achieves the same thing through npm; the symlink is
preferred because it needs no sudo and does not depend on where your npm prefix points.

## Usage

```bash
jtui                                  # interactive
jtui "fix the failing test"           # interactive, with a first prompt
jtui -p "explain src/server.ts"       # print the answer and exit
jtui -p --json "list the routes"      # one JSON event per line
jtui models                           # what this project can actually call
jtui models --all --refresh           # include other publishers, re-query
jtui models --check                   # call each one; hide what this project cannot use
jtui -m claude-opus-4-5 "review this" # any discovered model
jtui sessions                         # transcripts saved in this directory
jtui -c                               # resume the most recent session
jtui --engine gcloud                  # use Vertex AI instead of AI Studio
```

## Models

`jtui models` queries Vertex Model Garden for every publisher and reports what your project can
see:

```
Models for my-project in global

anthropic
  claude-opus-4-5
  claude-sonnet-4-5
google
  gemini-4-argon
  gemini-4-carbon
  gemini-4-hydrogen
  gemini-4-neon
  gemma-4-26b-a4b-it
  gemma-4-31b-it
```

The result is cached under `~/.jtui/catalog/` for a day; `--refresh` re-queries. jtui picks a
default from what is actually available, so it works on a fresh account without configuration.

**Being listed is not the same as having access.** Model Garden lists everything Google publishes;
calling a model additionally requires it to be enabled for your project, which is why a listed model
can still return 404. The error message says so and suggests the fix.

`jtui models --check` settles it by sending one real request to every model and recording which
answered. Models that fail are hidden from `jtui models`, from `/model`, and from the default-model
choice, so you only ever see what this project can actually call:

```
❯ jtui models --check
Checking 34 model(s)...
  [1/34] ok   gemini-3.7-flash
  [2/34] fail claude-sonnet-5
...
Checked 34; 22 unavailable.
```

The verdict is stored per project and location alongside the catalog and survives `--refresh`, so
the check is a one-off rather than a per-run cost. `--all` shows the hidden models with the reason
each one failed. Re-run `--check` after being granted a model, or a check will keep hiding it.

Only a failed check hides a model: one that has never been checked is still listed, since discovery
alone proves nothing either way.

**Only the newest major generation of coding models is listed.** Catalogs carry every generation and
specialty model an account can see, so jtui filters out non-coding models (image, TTS,
transcription, embedding, live audio, music, robotics, computer-use, deep-research, and internal
test variants), keeps only the newest release of each line (preferring stable over preview, and
newer dated previews on ties), keeps only the newest major generation per publisher, and sorts
newest-first. By default, Gemini 4+ models are preferred when available. `--all` lists the
superseded and hidden ids, and any of them can still be used with an explicit `-m`.

Picking a model with `/model` saves it to `~/.jtui/config.json`, so the next session starts on the
same one instead of falling back to the default. Override it for a single run with `-m`, or for one
project with a `model` in its `.jtui/config.json`, which takes precedence over the saved default.

Switching model mid-session with `/model` is safe across publishers — reasoning blocks signed by one
provider are dropped rather than replayed to another, which would be rejected.

Region can be switched the same way with `/location <region>`, which rebuilds the client and
rediscovers models without losing the conversation. It warns if the current model is not published
in the new region. This is the quickest way out of a `not servable in region` error:

```
❯ /location global
Location set to global
```

### Adding a publisher

`packages/ai/src/catalog.ts` maps publishers to API adapters. Publishers without an adapter are
still discovered and shown by `jtui models --all`, marked as uncallable. Adding one means writing an
adapter beside `api/gemini.ts` and `api/anthropic.ts` and registering it there.

Run from source during development with `./jtui-dev.sh` (same arguments).

### Options

| Flag | Meaning |
|---|---|
| `-p, --print` | Non-interactive; answer to stdout |
| `--json` | With `--print`, emit one JSON event per line |
| `-m, --model <id>` | Model id; any model from `jtui models` |
| `--project <id>` | Google Cloud project |
| `--location <region>` | Vertex location (default `us-central1`; `global` also works) |
| `--thinking <level>` | `off`, `low`, `medium`, `high`, `xhigh` (default `medium`; `xhigh` is sent as `high` to models without it) |
| `--max-turns <n>` | Stop after n assistant turns (default `100`) |
| `--credentials <path>` | Service account key file |
| `-c, --continue` / `--resume <id>` | Resume a session |
| `--no-project-context` | Ignore `JTUI.md` / `AGENTS.md` / `CLAUDE.md` |
| `--refresh` | Re-query the model catalog instead of using the cache |
| `--all` | With `models`, include publishers jtui cannot call, and models a check rejected |
| `--check` | With `models`, call each one and hide the ones that fail |
| `--no-loop-detection` | Do not end a turn when the model repeats itself |
| `--no-compaction` | Do not summarize older history as the context fills |
| `--engine <mode>` | `aistudio`, `gcloud`, or `antigravity` (default `aistudio` when a key is set, else `gcloud`) |

### Interactive keys

`enter` send · `shift+enter` newline (or end the line with `\`) · `esc` interrupt ·
`ctrl+c` clear input, twice to quit · `ctrl+d` quit · `up`/`down` history

Slash commands: `/help` `/model` `/models [refresh|check]` `/engine` `/location` `/clear` `/compact`
`/cost` `/tools` `/cwd` `/exit`

## Engines

An engine is the backend that serves model requests. `--engine <mode>` picks one for a run,
`/engine` switches mid-session, and either choice is saved as your default.

AI Studio is the primary engine: with no engine chosen, jtui uses `aistudio` whenever a key is
set (in `.env` or exported) and `gcloud` only when none is. If `gcloud` is in use — say, saved as
your default — but Google Cloud credentials are unavailable, jtui falls back to the AI Studio key.
It does not fall back when you asked for Vertex explicitly: `--engine gcloud`, `--project`,
`--location` or `--credentials`.

| Engine | Auth | Models |
|---|---|---|
| `aistudio` (primary) | An API key from [AI Studio](https://aistudio.google.com/apikey) | Google models, as listed for that key |
| `gcloud` | Application Default Credentials, billed to a Google Cloud project | Gemini and Claude, from Vertex Model Garden |
| `antigravity` | Handled by the Antigravity CLI | Whatever that CLI offers |

Each engine has its own model catalog, so a model id from one is usually unknown to another. jtui
remembers the model each engine was last using and restores it when you switch back.

For `aistudio`, put the key in `.env` (see `.env.example`) or export it — either selects it. `.env` is read from the
working directory, then `~/.jtui/.env`, then the `.env` beside the jtui installation, so a key kept
next to the source is found no matter where you run `jtui` from:

```bash
GEMINI_API_KEY=...   # or GOOGLE_AI_STUDIO_API_KEY / AI_STUDIO_API_KEY / GOOGLE_API_KEY
jtui auth                       # confirms the key works and which .env it came from
jtui models                     # what that key can call
jtui -m <model-id> "hi"         # any id from that list
```

AI Studio keys are billed and rate-limited per key, not per project, and free-tier keys have low
per-minute limits. `--project`, `--location` and `--credentials` do not apply there.

## Authentication

For the `gcloud` engine, jtui uses Application Default Credentials, resolved in this order:

1. `--credentials <path>` or `GOOGLE_APPLICATION_CREDENTIALS` (service account key)
2. `~/.config/gcloud/application_default_credentials.json` (from `gcloud auth application-default login`)
3. The metadata server, on GCE / Cloud Run / Cloud Build

The project is resolved from `--project`, then `GOOGLE_CLOUD_PROJECT`, then the credential file's
`quota_project_id`, then `gcloud config`. Location comes from `--location` or
`GOOGLE_CLOUD_LOCATION`, defaulting to `us-central1`.

Requests are billed to that project against your own Vertex AI rates and quota. jtui ships **no**
pricing data — rates vary by contract and publisher, and a stale table is worse than none — so cost
is reported as unknown unless you supply rates yourself (see Configuration).

## Configuration

Settings merge from `~/.jtui/config.json` then `.jtui/config.json` in the project, with CLI flags
on top:

```json
{
  "model": "claude-opus-4-5",
  "engine": "gcloud",
  "location": "global",
  "thinking": "high",
  "maxTurns": 100,
  "pricing": {
    "claude-opus-4-5": { "inputPerMillion": 5, "outputPerMillion": 25, "cachedInputPerMillion": 0.5 }
  }
}
```

`pricing` is optional and drives only the local cost estimate. Without it, `/cost` reports token
counts and says the cost is unknown.

Session transcripts are written to `.jtui/sessions/*.jsonl` as they happen, so an interrupted run
is still resumable.

## Context compaction

Long sessions eventually outgrow the model's context window. When the last request passed 75% of the
window, jtui summarizes everything older than the two most recent user turns and replaces it with
that summary, so the session keeps going instead of failing at the limit. The status line shows the
fraction of the window in use.

The cut always lands on a user turn, so no tool result is separated from the call that produced it.
The summary is written by the same model with no tools and no thinking, and it preserves file paths,
commands, what has been done and what is still outstanding. A failed summarization is reported and
the turn continues with history untouched.

`/compact` runs the same pass on demand. Transcripts keep the original messages — the log records
what actually happened — alongside a marker that resuming replays, so a resumed session comes back
compacted rather than re-inflated.

Turn it off with `--no-compaction`, or tune it in config:

```json
{ "compaction": { "threshold": 0.6, "keepRecentTurns": 3 } }
```

## Project instructions

If `JTUI.md`, `AGENTS.md`, or `CLAUDE.md` is present (first match wins), its contents are appended
to the system prompt. Use it for project conventions the agent should follow.

## Generated images

Image models such as `gemini-3.1-flash-image` (passed explicitly via `-m`, since image models are
hidden from the default coding-model list) answer with pixels rather than prose. jtui keeps the
bytes, writes every generated image to `.jtui/images/` in the project, and draws it inline when the
terminal can show it:

```
❯ A red circle on a white background.
[the image, drawn in the terminal]
image 587×320 · .jtui/images/1786846496067.png
```

Drawing uses **sixel**, encoded in-process — the PNG is decoded with Node's own zlib, scaled to fit
the window, and quantized to a 256-colour palette, so there is no dependency on `img2sixel`,
ImageMagick or a native module. Inside tmux 3.4+ the image is parsed and repainted by tmux itself,
which is why sixel is used rather than the kitty or iTerm2 graphics protocols: neither survives a
multiplexer.

Support is decided from the environment, since the definitive DA1 query cannot be made without
taking over the terminal. iTerm2, WezTerm, kitty, Ghostty, foot, contour, mlterm and Konsole are
recognised, including through tmux and ssh — `LC_TERMINAL` is consulted alongside `TERM_PROGRAM`,
which tmux overwrites with its own name.

When the terminal cannot draw images — a pipe, a plain xterm, `TERM=dumb` — the image is still saved
and the path printed, so nothing is lost:

```
[image 1408×768, 73781 bytes]
image 1408×768 · .jtui/images/1786846496067.png
```

With `--print --json`, an image arrives as `{"type":"image","mimeType":...,"path":...,"bytes":...}`
naming the file, rather than megabytes of base64 in the event stream.

Only PNG is decoded, which is what the image models return; another format is saved but reported as
undrawable rather than guessed at.

## Tools

`read` `write` `edit` `list` `glob` `grep` `bash`

`bash` keeps its working directory between calls and runs each command in its own process group, so
a timeout or interrupt kills the whole command tree. `grep` uses ripgrep when it is installed and
falls back to a pure-Node scan.

There is no permission prompt: tools run with the privileges of the user who started jtui. Run it in
a container or VM if you need a real boundary.

## Long sessions

The status bar shows how full the context window is (`38% ctx`). At 75% jtui summarizes the older
part of the conversation and continues, keeping the most recent turns verbatim:

```
Compacted 24 earlier messages into a summary.
```

The cut always lands on a user turn, so a tool call is never separated from its result. Run it early
with `/compact`, tune it, or turn it off:

```json
{ "compaction": { "threshold": 0.6, "keepRecentTurns": 4 } }
```

`--no-compaction` disables it for one run. The session transcript keeps the original messages and
records the compaction alongside them, so `jtui -c` resumes in the compacted state rather than
re-inflating history the model no longer has.

## Runaway output

Models occasionally get stuck repeating a sentence until they hit the token limit. jtui watches
streamed output for a unit of up to four lines repeating five times in a row, then ends the turn,
keeps whatever was produced, and says what it was repeating. Blank lines, table rules, code fences,
and short list markers cannot trip it.

Turn it off with `--no-loop-detection`, or in config:

```json
{ "detectLoops": false }
```

## Development

```bash
npm install          # install dependencies
npm run build        # compile all packages to dist/
npm run check        # biome lint/format + tsc --noEmit
npm test             # vitest, no network or credentials needed
./jtui-dev.sh        # run from source
```

Tests use a stubbed model client throughout — no API keys, no billable calls.

To exercise the real TUI in a controlled terminal:

```bash
tmux new-session -d -s jtui-test -x 100 -y 28
tmux send-keys -t jtui-test "./jtui-dev.sh" Enter
sleep 5 && tmux capture-pane -t jtui-test -p
tmux kill-session -t jtui-test
```

## How the rendering works

The screen is split in two. Finished output — user prompts, tool results, completed assistant
messages — is committed to terminal scrollback and never redrawn. Only the live region at the
bottom (the streaming reply, spinner, editor, status bar) is re-rendered, and each frame rewrites
only the rows whose content actually changed.

While a reply streams, lines that can no longer change are moved into the static region as they
finalize. A long answer therefore neither flickers nor appears twice in scrollback, and the redraw
cost stays flat no matter how long the conversation gets.

## License

MIT
