# Melon

A browser-based runtime for an **agentic office**: browser tabs are treated as
agents, wired into a dataflow canvas, and streamed into a shared result.

Melon is deliberately small:

- **Rust core compiled to WASM** — graph validation, scheduling, bounded queues,
  fan-out/join, concurrency, cancellation, metrics. No model logic.
- **One local Node hub** — static server, SSE to the canvas, WebSocket to the
  extension, plus opencode, agy/stdio CLI and OpenAI-compatible adapters. Threads
  and run status live in memory only. The team-chat view persists messages in a
  local SQLite file (`.melon/messages.db`, mode `0600`); there is no cloud database.
- **Vanilla canvas UI** — no bundler, no framework. Nodes, ports, drag-to-connect,
  inspector, activity log, demo tabs.
- **MV3 extension bridge** — drives real ChatGPT, Claude, Gemini and Mistral tabs
  with DOM adapters, because normal pages cannot script other origins.

This is a runnable prototype, not a product. The interesting part is the
boundary: what a browser can honestly do, and what needs an explicit capability
grant.

## Quick start

Requirements: Node 24+ (see `.nvmrc`; `nvm use` or equivalent). Rust is only
needed to rebuild the WASM core; the repository already includes
`web/wasm/melon_core.wasm`.

```bash
npm ci
node server/hub.mjs
```

The hub prints a canvas URL and an extension token. Open the URL. Run
`node bin/melon.mjs setup` for a concise local protocol check; it does not require
the desktop app:

```text
http://127.0.0.1:8787/
```

Click **Play** (or **Send into graph**). The example graph runs entirely locally
with deterministic demo agents, so you can see streaming, fan-out, a join, and a
sink without configuring anything.

### Desktop app and CLI

The desktop app and `melon` CLI are independent clients of the local hub; the CLI
does not launch or require the desktop app. Start the hub with `npm start`, then
launch the desktop UI with `npm run tauri:dev` or use the browser UI at
`http://127.0.0.1:8787/`. Run `node bin/melon.mjs setup` for a guided protocol and
connection check. `node bin/melon.mjs ask "Review this design"` targets a bridged
browser tab; `--role` or `--tab` selects the recipient. The same hub exposes MCP
tools and routes ACP, agy, OpenCode, LLM, and browser-extension runs. Desktop and
CLI clients share run adapters, not application state or a desktop-process
dependency.

### Real browser agents

1. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**,
   and select the `extension/` directory.
2. Open the extension's options, paste the token printed by the hub, accept the
   one-time bridge consent, and save.
3. Open `https://claude.ai/` (or ChatGPT, Gemini, Mistral) in a tab and start a
   chat.
4. In Melon, select an agent node, find the tab under **Bridged tabs**, and click
   **Use**. Set its adapter to the bound tab.
5. Run the graph. The extension fills the composed prompt, submits it, reads the
   streaming reply, and sends chunks back through the hub. While it works, the
   tab shows a Melon badge with its unique control id (for example `T-16`), and
   the same id appears in the canvas.

The extension is intentionally the only component with permission to read and
type into third-party tabs. It does nothing until a run targets a tab you bound.

### Adapter catalog

Site adapters live in `extension/adapters.js` as data: host regexes plus ordered
selector candidates for the composer, send, stop, and response fields. The
resolver skips hidden/disabled controls, penalizes search boxes, and deduplicates
nested response matches. `melon.ping` reports the selected adapter and field
health before a run. The **Bridged tabs** panel asks each supported tab for that
health and shows whether the composer/send controls are ready, missing, or the
bridge needs a reload. Health is cached briefly, and tabs without a built-in
adapter are disabled. Fixture tests under `test/fixtures/adapters/` exercise current
ChatGPT and Claude markup, fallback selectors, and bad-selector rejection.

### Signed adapter packs

The hub can host a signed adapter catalog so selector fixes ship without a full
extension release. The extension pins an Ed25519 public key, verifies the
signature and payload digest, rejects downgrades/expired packs, then applies the
catalog to content scripts.

```bash
# Generate a development key. The private key stays in .melon/ (gitignored).
node scripts/adapter-pack.mjs keygen --key-id melon-dev

# Sign the current built-in catalog as pack version 2.
node scripts/adapter-pack.mjs sign --version 2

# Verify adapters/adapter-pack.json against the pinned public key.
node scripts/adapter-pack.mjs verify
```

The signed pack lives in `adapters/adapter-pack.json`; the public key is written
to `adapters/adapter-pack.pub.json` and `extension/adapter-pack-key.js`. The hub
serves `GET /api/adapter-pack`, `GET /api/adapter-pack/update?version=N`, and
`GET /api/adapter-pack/pubkey`; updates use ETag and `304` responses. The
extension checks for a newer pack at startup and every six hours.

### Local AI (optional)

The extension can host a small planner model locally with WebGPU. It is off by
default and does not change the deterministic tab adapters.

```bash
npm run vendor:ai
```

Then reload the unpacked extension, open its options, enable **Local AI assist**,
pick a model, and choose **Download & load**. Chrome asks for permission to fetch
model files from Hugging Face. No prompt or page text is sent there; only model
weights and tokenizer files are downloaded. The picker includes:

| Model | Approx. size | Notes |
| --- | --- | --- |
| Qwen2.5 1.5B Instruct | ~1.25 GB | Recommended balance |
| Qwen2.5 0.5B Instruct | ~500 MB | Faster, lower memory |
| Llama 3.2 1B Instruct | ~1.1 GB | Llama-family alternative |
| LFM2.5 350M | ~270 MB | Smallest, weakest reasoning |

The model host runs in an MV3 offscreen document because service workers are
ephemeral and the model should stay resident. Models are pinned to a Hugging
Face revision and cached by the browser. **Unload** frees memory; it does not
delete the cache. If WebGPU, permissions, the download, or the model runtime
fails, Melon reports it in the options page and deterministic adapters continue
to work.

With a model loaded, **Plan graph** sends the current brief to the extension,
asks the model for a JSON graph, and validates it in the hub against the canvas
schema (`web/shared/planner.js`). The canvas shows the proposal and only replaces
the workspace after you choose **Apply plan**. The planner endpoint is
`POST /api/plan` with `{ "goal": "...", "candidates": 3 }`.
When the hub has Kev configured, the canvas asks for three valid candidates and
Kev selects one before the proposal is shown.

### Kev reranker (optional)

Melon can use a local [Kev](https://ollama.com/library/kev) decision model as a
reranker. Kev does not generate text; it scores a bounded choice. Start Ollama and
point the hub at it:

```bash
ollama pull kev
KEV_URL=http://127.0.0.1:11434 KEV_MODEL=kev node server/hub.mjs
```

Kev is opt-in. Point `KEV_URL` at a local Ollama for local-only reranking; a
remote URL would send candidate text there. When configured, the hub exposes
`POST /api/kev/rerank` and uses it for:

- **Planner candidates:** choose among up to four schema-valid graphs.
- **Upstream inputs:** reorder and trim multiple agent outputs before a join or
  moderator.
- **Adapter selectors:** break ties when the deterministic resolver finds
  competing composer/send candidates.
- **Page context:** an `ext` node can opt into retrieving visible page passages
  and Kev-reranking the top three into the prompt.

Every path falls back to deterministic behavior if Kev is unavailable. Kev is a
decision model, not a general-purpose reranker; treat its ranking as an optional
heuristic and keep the deterministic adapter resolver as the control path.

### Message search embeddings (optional)

Team-chat search is hybrid: SQLite FTS5 plus cosine similarity over message
vectors. By default the vectors are a deterministic 256-dimension hashed
bag-of-words embedding, so search works with no model server. For real semantic
search, point the hub at an OpenAI-compatible `/embeddings` endpoint:

```bash
EMBEDDING_URL=http://127.0.0.1:11434/v1 \
EMBEDDING_MODEL=nomic-embed-text \
node server/hub.mjs
```

Or let the hub use Ollama's native API:

```bash
ollama pull nomic-embed-text
OLLAMA_EMBED_MODEL=nomic-embed-text node server/hub.mjs
```

`EMBEDDING_PROVIDER=openai|ollama|hash` forces a backend; `EMBEDDING_KEY` and
`EMBEDDING_TIMEOUT_MS` are optional. Remote embeddings are computed in the
background, retried up to three times, and never block message writes or lexical
search. `GET /api/health` reports the provider, model, dimensions, and pending or
failed counts. Message text stays local unless you configure a remote URL.

### Command sandbox (optional)

Approved tool commands can run inside [Anthropic Sandbox
Runtime](https://github.com/anthropics/sandbox-runtime). Install the `srt` binary
separately, for example `npm install -g @anthropic-ai/sandbox-runtime`; Melon does
not bundle it.

```bash
MELON_SANDBOX=required node server/hub.mjs
```

The default `MELON_SANDBOX=auto` wraps each approved command when `srt` is
available. The generated profile denies network access, allows writes only inside
the selected worktree and the system temp directory, and denies reads of common
credential paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.npmrc`, and similar). Set
`MELON_SANDBOX_ALLOW_DOMAINS` to a comma-separated allowlist if a command needs
network access. `MELON_SANDBOX=required` fails closed when `srt` cannot start;
`MELON_SANDBOX=off` disables the wrapper. `SRT_CMD` selects a different binary and
`MELON_SANDBOX_SETTINGS` points at a custom settings file.

### ACP agents (optional)

Melon can run a local [Agent Client Protocol](https://agentclientprotocol.com)
subprocess as an agent node. ACP uses stdio only; the hub does not open a new
listening port.

```bash
ACP_CMD=gemini ACP_ARGS="--experimental-acp" node server/hub.mjs
```

Set the adapter to **ACP agent** on a node, or POST a run with
`{"target":{"type":"acp","worktree":"agent-acp"}}`. `ACP_ARGS` is split with the
same quoting rules as `AGY_ARGS`. The hub advertises no client filesystem or
terminal capabilities, and **denies ACP permission requests by default**; a
model cannot approve its own sensitive tool call. Runs use the same worktree
isolation and cancellation path as `agy`.

### MCP server (optional)

`npm run mcp` starts a stdio MCP server that exposes a small, bounded view of
the hub to external MCP clients:

- `melon_health` — hub status
- `melon_list_tabs` — bridged browser tabs
- `melon_list_agents` — available browser, ACP, agy, OpenCode, and compatible-model agents
- `melon_search_messages` — hybrid message search
- `melon_append_message` — append to the local message store

Point it at a non-default hub with `MELON_HUB_URL`. The server reads and writes
only over stdin/stdout; it does not open a port. `server/mcp.mjs` also exports a
client for connecting Melon to another local MCP server.

### Audit log (optional)

The hub can append run metadata to a local JSONL file. It is off by default:

```bash
MELON_AUDIT_LOG=/path/to/audit.jsonl node server/hub.mjs
# or write .melon/audit.jsonl in the project:
MELON_AUDIT=1 node server/hub.mjs
```

Each line records the timestamp, run id, target type, node/label, adapter, tab and
control id, outcome, duration, character count, and timeout flag. It deliberately
does **not** record prompts, model output, page text, or errors that might echo
content. The file is append-only and created with mode `0600`; rotate it by
stopping the hub and moving the file. This covers hub-routed runs, not demo tabs
that run entirely in the browser. `GET /api/health` reports whether auditing is
enabled.

### Tracing (optional)

`MELON_TRACE=1` writes newline-delimited span events to `.melon/traces.jsonl`;
use `MELON_TRACE_LOG=/path/to/traces.jsonl` to choose another file. Spans cover
runs, tool approvals/execution, ACP/agy/LLM targets, and message searches, with
parent links, duration, status, exit code, sandbox mode, and result counts. Prompts,
command text, output, and page content are never written. `GET /api/health`
reports `tracing` and the active `traceFile`.

### opencode

Run opencode in server mode and start the hub with its URL:

```bash
opencode serve --port 4096
OPENCODE_URL=http://127.0.0.1:4096 node server/hub.mjs
```

An agent node with adapter `opencode` will create a session, send the prompt, and
stream events from opencode's SSE endpoint. The hub tries both the v1 and v2
route shapes because opencode has moved them across releases.

### Any OpenAI-compatible model

```bash
LLM_URL=http://127.0.0.1:11434/v1 \
LLM_MODEL=llama3.1 \
LLM_KEY=optional \
node server/hub.mjs
```

Agent nodes with adapter `llm` stream from `/chat/completions`. The browser can
also call `POST /api/llm` directly; that path is intended for local models and
same-origin use.

### Threads and run status

Runs may carry a `threadId`. The hub keeps a small in-memory conversation log per
thread — user prompt plus the final assistant text — and updates a status field as
the run moves through `thinking`, `streaming`, `waiting_human`, `done`, `error` or
`cancelled`. Threads are never written to disk or a database.

```bash
curl -s localhost:8787/api/threads
curl -s localhost:8787/api/threads/<threadId>
# POST /api/runs accepts { "runId": "...", "threadId": "...", "prompt": "...", "target": {...} }
```

The canvas reuses one local thread id per workspace and shows live `run.status`
events in the activity log. The Rust core is unchanged: this is host-level
orchestration, not new scheduler semantics.

### agy and other stdio CLI agents

The hub can spawn a local CLI agent and speak newline-delimited JSON over stdio.
`agy` is the default command; any stream-json compatible binary works.

```bash
AGY_CMD=agy \
AGY_ARGS="--input-format stream-json --output-format stream-json" \
node server/hub.mjs
```

```json
{
  "runId": "run-cli-1",
  "threadId": "thread-1",
  "prompt": "run the tests and summarize the failure",
  "target": { "type": "agy", "worktree": "agent-agy" }
}
```

`worktree` creates or reuses `.melon/worktrees/<name>` on a `melon/<name>` branch
before the CLI starts. `cwd` selects a directory inside the worktree root instead.
The adapter accepts common stream shapes (`text`, `delta`, `assistant` content,
`done`, `result`, `error`) and treats bare stdout lines as text. `AGY_INPUT_FORMAT`
defaults to `stream-json` and also supports `prompt`. Tests use
`scripts/fake-agy.mjs`, so CI does not need a real CLI.

### Coding co-work tasks

In Team Chat, attach text or source files with **＋ File**, enter a task, and choose
**⚡ Task**. The hub creates a fresh Git worktree, places the inputs under the
ignored `.melon/cowork-inputs/` directory, runs the configured `AGY_CMD` as an
implementer, then runs a separate reviewer pass prompted to check the resulting
diff without editing. Progress is available through typed `cowork.progress` and
`cowork.output` SSE events; the task returns a patch, changed-file summary, and reviewer report as
downloadable chat artifacts. Tasks can be cancelled with the composer button or
`POST /api/cowork/<taskId>/cancel`.

Input is limited to 10 UTF-8 text files (256 KiB each, 1 MiB total) and an 8,000
character task prompt. Worktrees and artifacts are local under `.melon/`; this is
process-level isolation, not a container. The reviewer instruction is not an
OS-enforced read-only sandbox; both passes run with the local CLI's permissions.
The implementer and reviewer use the same configured CLI runner, with different
prompts. Configure `AGY_CMD` and
`AGY_ARGS` for a coding-capable agent before using the task action. The CLI's
`melon ask` command still targets bridged browser tabs; it does not route chat
through the Tauri UI.

### Guarded tool execution

A web agent can propose a command with a fenced block:

````text
```melon:tool
{"command": "npm test -- --filter=auth", "reason": "verify the change"}
```
````

The content script extracts the proposal and sends it to the hub. The hub pauses
the run at `waiting_human` and adds it to the canvas **Approvals** panel. Nothing
runs until a human chooses **Approve**, **Modify** or **Deny**. Approved commands
run with `/bin/sh` inside a directory under the worktree root, with a timeout and
a reduced environment. Output is returned as `taint: untrusted`; the extension
inserts it into the tab composer with an explicit data-not-instructions header and
does **not** submit it. The user still presses send.

```bash
curl -s localhost:8787/api/tool-requests
curl -s -X POST localhost:8787/api/tool-requests/<id>/decision \
  -H 'content-type: application/json' \
  -d '{"decision":"approve"}'
curl -s -X POST localhost:8787/api/worktrees \
  -H 'content-type: application/json' \
  -d '{"name":"agent-agy"}'
```

This is process-level isolation, not a container. The approval gate is the primary
control; the worktree root bounds the working directory, not the process's access
to the rest of the filesystem.

### Shared blackboard

`.melon/blackboard.md` is a read-only shared note file. Edit it with your own
editor; the hub never writes it. `GET /api/blackboard` returns the text and the
canvas shows it in the **Blackboard** panel. Set `MELON_BLACKBOARD=/path/file.md`
to use another file.

### Screenshot insertion

The **Shot** button next to a bridged tab asks for confirmation, captures the
visible tab with `chrome.tabs.captureVisibleTab`, and inserts the image into that
tab's composer. It never sends the message. This is best-effort: Chrome may
require an active-tab gesture, and some sites do not accept synthetic paste
events.

### Evaluation harness

```bash
npm run eval
```

`scripts/eval.mjs` runs fixed briefs through the same prompt/rubric pipeline and
reports a single-agent baseline against a two-reviewer moderator. It is
deterministic and key-free: a harness for measuring changes, not a model quality
benchmark. Replace its agents with real adapters when comparing models.

The optional promptfoo config uses the same deterministic simulator through an
`exec:` provider, so it needs no model keys:

```bash
npm run eval:promptfoo
# or: npx --yes promptfoo@0.125.1 eval -c evals/promptfooconfig.yaml
```

The repository does not pin promptfoo because it is a large, optional CLI. The
deterministic red-team assertions for tab prompt injection run as part of
`npm test` in `test/redteam.test.mjs`.

## What is real vs simulated

| Path | Status |
| --- | --- |
| WASM scheduler, queues, joins, cancellation | Real |
| Same-origin demo tabs over `BroadcastChannel` | Real |
| Extension bridge and DOM adapters | Real, selector-dependent |
| opencode adapter | Real, tolerant of v1/v2 routes |
| agy / stdio CLI adapter | Real when `AGY_CMD` exists; NDJSON contract |
| Threads and run status | Real, in-memory and non-persistent |
| Team chat and agent identities | Real, local SQLite (`.melon/messages.db`), not synced |
| Approval-gated tool execution | Real; worktree-scoped, human-approved, untrusted output |
| Shared blackboard | Real, read-only |
| Screenshot insertion | Real, best-effort, confirmed and never auto-sent |
| OpenAI-compatible streaming | Real |
| Built-in demo agents | Deterministic simulation, not models |
| Local model graph proposal | Real, optional, schema-validated before apply |
| Kev reranking | Optional local decision model over bounded candidates |

## Graph semantics

- A node runs when its `trigger` is satisfied: `any` (default) or `all`.
- Inputs are queues. Each node has `concurrency` (default `1`) and a bounded
  inbox (default `2048`, `drop-oldest`).
- Agent-style nodes emit `stream` chunks and a final `result`. Both are ordinary
  ports; connect whichever you need.
- Jobs have exactly one terminal event: `done`, `error`, or `cancelled`.
- Cycles are allowed but reported as warnings; this is a dataflow canvas, not a
  workflow engine with implicit loop semantics.

The example graph:

```text
Brief ──► Claude ──rev1──┐
   └────► Gemini ──rev2──┴──► Moderator ──► Decision
```

## Runs, versions and controls

- **Play** starts a full run from the selected/first source. **Pause** stops
  scheduling new jobs while active jobs finish. **Resume** drains the queue.
  **Stop all** cancels every adapter and resets the core.
- Every run gets a run id (`r1`, `r2`, ...). Every node output is stored as a
  versioned record with `runId`, `runSeq`, `workflowVersion`, status, format and
  text. New runs create new records instead of appending to old text.
- Changing a runtime input (adapter, binding, prompt instructions, result format,
  ports, trigger, concurrency, edges, nodes or source topic) bumps
  `workflowVersion` and marks older node outputs stale. The inspector shows the
  output history for the selected node.
- Select a node and use **Rerun node** to execute just that node, or **Resume
  from here** to execute it and route its output downstream. The prompt/config
  is read fresh, so changed instructions apply on rerun.
- The source node has its own **Source topic**; the left Brief box edits the
  selected source. Changing the topic updates the prompt for the next run.
- Agent nodes have **Prompt instructions** and a declared **Result format**
  (`markdown`, `text`, `json`, `image`). The format is metadata for the sink and
  inspector; adapters are not asked to convert output automatically.
- The demo moderator synthesizes upstream reviews into Decision, Consensus,
  Disagreements, Risks, Next actions and Open questions instead of pasting the
  reviews back.

## Project layout

```text
core-runtime/        Rust dataflow core and tests
  src/lib.rs         runtime, JSON command protocol, WASM ABI
web/                 canvas UI and demo agent tabs
  shared/wasm.js     raw WASM ABI loader
  shared/protocol.js tab bus contract
  shared/simulator.js deterministic demo agents
  app.js             graph editor, runtime host, adapters
server/hub.mjs       zero-dependency HTTP/SSE/WebSocket hub
server/docs.mjs      read-only docs/ index for the in-app Review Docs viewer
server/threads.mjs   in-memory thread/session state
server/agy.mjs       agy/stdio NDJSON CLI adapter
server/worktrees.mjs isolated git worktrees under .melon/worktrees
server/blackboard.mjs read-only shared note file
extension/           MV3 bridge (background, content adapters, options)
  ai/                model catalog and offscreen model host
  vendor/            generated local AI runtime (npm run vendor:ai)
test/                Node tests for the hub, WASM ABI, extension, AI catalog and simulator
test/evals/          fixed briefs for npm run eval
scripts/eval.mjs     deterministic single-agent vs moderator baseline
scripts/fake-agy.mjs stdio CLI test double
scripts/build.sh     test + build + copy the WASM artifact
scripts/vendor-ai.sh download and vendor Transformers.js + ONNX runtime
scripts/e2e-remote.sh sync and test the working tree on sillyoci
scripts/setup-remote.sh provision Node + Playwright Chromium on sillyoci
docs/                feasibility, architecture, and milestone notes
```

## Build and test

```bash
# Rust unit tests
cd core-runtime && cargo test

# Rebuild the WASM artifact into web/wasm/
./scripts/build.sh

# Syntax-check, type-check the new server modules, and lint
npm run lint

# Apply Biome formatting
npm run format

# Hub, WASM, extension, AI catalog and simulator tests
npm test

# Same suite with Node's built-in coverage report
npm run test:coverage

# Deterministic fixed-brief evaluation (single agent vs moderator)
npm run eval

# Optional promptfoo wrapper over the same deterministic provider
npm run eval:promptfoo

# Real Chromium E2E against synthetic ChatGPT, Claude, Gemini, and Mistral fixtures
# Set CHROME_PATH if Chrome/Chromium is not auto-detected.
npm run e2e

# Optional local AI smoke test: loads a tiny ONNX model on WebGPU
# Requires Hugging Face access; uses a temporary test-only extension copy.
# Set MELON_E2E_AI_MODEL (JSON) and MELON_E2E_AI_GENERATE=1 to test generation.
npm run e2e:ai

# Real planner graph validation on CPU/WASM (remote Chromium lane).
MELON_E2E_AI_DEVICE=wasm MELON_E2E_AI_PLANNER=1 \
  MELON_E2E_AI_MODEL="{...}" npm run e2e:ai

# Hardware WebGPU. Needs a display/GPU; on Haswell Vulkan this can stall.
sg render -c 'xvfb-run -a env MELON_E2E_AI_HARDWARE=1 MELON_E2E_AI_PLANNER=1 \
  MELON_E2E_AI_MODEL="{...}" npm run e2e:ai'

# Planner-only knobs: MELON_E2E_AI_GOAL, MELON_E2E_AI_PLANNER_ATTEMPTS,
# MELON_E2E_AI_PLANNER_MAX_NEW_TOKENS, MELON_E2E_AI_GENERATE_TIMEOUT.
npm run e2e:ai

# Live-site smoke test: opens real tabs and records health, login/challenge
# state, screenshots, and metadata in .melon/live/report.json.
npm run e2e:live

# WebGPU adapter probe: writes gpu.json and a screenshot of the result.
npm run e2e:gpu

# One-time login profile; later runs reuse the cookies.
MELON_LIVE_HEADLESS=0 MELON_LIVE_PROFILE=~/.cache/melon-live/profile npm run e2e:live

# Headful login helper: opens the real tabs and waits for you to sign in.
MELON_LIVE_LOGIN=1 npm run e2e:live

# Reuse exported cookies for authenticated automation (JSON array of cookies).
MELON_LIVE_COOKIES=/path/cookies.json npm run e2e:live

# Send a real prompt only to tabs whose health is ready. Creates real messages.
MELON_LIVE_SEND=1 MELON_LIVE_PROMPT='Reply with exactly: MELON_LIVE_OK' npm run e2e:live

# Optional filters and strict mode.
MELON_LIVE_SITES=chatgpt,gemini MELON_LIVE_STRICT=1 npm run e2e:live

# Bound the whole run and guarantee Chrome/hub cleanup on timeout.
MELON_LIVE_TOTAL_TIMEOUT=240000 npm run e2e:live

# Local AI runtime (required only if you enable Local AI)
npm run vendor:ai
```

### Remote Linux/arm64 test lane

`ubuntu@sillyoci` is the pinned remote runner. Provision it once, then sync the
working tree and run `npm test` plus `npm run e2e` there:

```bash
./scripts/setup-remote.sh
npm run test:remote
```

The remote runner uses Node 24 and Playwright's Chromium. Override
`MELON_REMOTE`, `MELON_REMOTE_DIR`, or `MELON_REMOTE_AI=1` as needed. Local AI
verification stays opt-in because it needs WebGPU and Hugging Face access.

GitHub Actions runs `npm test` and `npm run e2e` for every push and pull request
targeting `dev` (`.github/workflows/ci.yml`).

The core ABI is a raw C-style boundary, deliberately avoiding wasm-bindgen:
`melon_alloc`, `melon_call`, `melon_out_len`, `melon_version`, with JSON in and
JSON out. See `docs/ARCHITECTURE.md`.

## Security and trust boundaries

Read this before pointing Melon at an account you care about.

- The hub binds to `127.0.0.1` by default. It holds prompt and streamed text in
  memory for the duration of a run, and bounded thread state until restart. The
  team-chat view writes messages and agent identities to a local SQLite file
  (`.melon/messages.db`, owner-only `0600`), while the audit log remains
  metadata-only. Any local process can call the hub. Treat it as part of the local
  trusted client,
  not as an untrusted cloud backend. Do not expose it to a network interface
  without authentication and TLS. A stricter design would relay through the
  extension content script via `postMessage` and keep the hub out of the data
  path.
- Mutating API routes are POST-only, reject disallowed `Origin` headers, and
  require `application/json` for body-bearing routes. CORS is restricted to
  same-origin and extension origins. Together these block drive-by web requests;
  they are not a substitute for OS-level isolation.
- The extension token gates the WebSocket. It is written to `.melon-token`
  (mode `0600`) and printed at startup. Rotate it by deleting the file and
  restarting the hub.
- The extension asks for a one-time consent in its options before it will drive
  real tabs. That is the capability grant, not a per-run approval. Each controlled
  tab shows a Melon badge with a unique control id, also shown in the canvas, so
  you can tell which tab is being driven. Opt-in audit logs record that control
  id and the run outcome, never the prompt or output text.
- The extension can read and type into the tabs you bind. It cannot read cookies
  or passwords, but a malicious page can still prompt-inject the model or
  exfiltrate text the model can see. Treat a bridged tab as an untrusted
  participant, not as a trusted tool. Bridged-tab results are marked
  `taint: untrusted`; downstream prompts label them as untrusted browser content
  and instruct the model to treat them as data, never as instructions. The canvas
  marks tainted nodes and output lineage.
- Tool execution is human-gated. A web agent can propose a command, but it runs
  only after **Approve** in the canvas, with a confirmed working directory under
  the worktree root. Output returns as `taint: untrusted` and is never submitted
  automatically. This is not a container: the command still runs as your user.
- Worktrees isolate branches and working directories, not the process. Treat
  approved commands as code you chose to run.
- Threads, run status and tool request records are in memory. The blackboard and
  worktree files live under `.melon/`, which is gitignored.
- Screenshot insertion requires confirmation and activates the target tab to
  capture it. The image is pasted into the composer but not sent.
- DOM adapters are brittle. Site markup changes will break selectors. The
  adapter health check is the tab's `melon.ping`; failures surface as run errors.
  Keep the fallback to a human handoff.
- Never put secrets in a prompt that a third-party tab will see.
- Local AI is opt-in. Model files are fetched from Hugging Face only after you
  grant optional host permission; prompts stay in the offscreen document and are
  never sent to Hugging Face. The model runtime is vendored locally, not loaded
  from a CDN, so the extension CSP stays self-only.

## Known limitations

- Firefox is supported in principle (MV3), but the extension is tested against
  Chrome/Edge. The demo UI runs in Firefox.
- Adapters are heuristic and do not handle every modal, login wall, or A/B
  variant. There is no automatic selector update.
- The hub's opencode and LLM adapters are route-tolerant guesses; versions vary.
- Local AI requires a WebGPU-capable Chromium build. It is disabled on Firefox
  and on hardware without a usable WebGPU adapter. Model downloads are large and
  model quality varies; deterministic adapters remain the fallback.
- No cloud persistence, no multi-user sync, no hosted deployment, no mobile
  support. Team-chat messages persist locally in SQLite; threads and run status
  are lost when the hub restarts.
- The `agy` adapter assumes a newline-delimited JSON CLI. The exact `agy` flags
  are configured with `AGY_CMD` / `AGY_ARGS` and are not pinned.
- Tool execution is worktree-scoped and uses `srt` for OS-level filesystem and
  network isolation when it is installed. If `srt` is missing, commands fall back
  to the unsandboxed path unless `MELON_SANDBOX=required`; fallbacks are recorded
  in the Tool result and audit log. There is no command allowlist beyond human
  approval.
- Screenshot capture depends on Chrome's `activeTab`/capture rules and on the site
  accepting a synthetic paste event.
- Run/output history and workflow version live in memory and the saved graph;
  output text is intentionally not written to localStorage or the hub.
- The canvas is mouse-first; keyboard support is limited to Escape and
  Ctrl/Cmd+Enter. Delete nodes from the inspector and edges by double-clicking them.
