# Architecture review — Melon `dev` @ cb107a3

Scope: `core-runtime/src/lib.rs`, `server/` (hub and subsystems), `extension/`,
`web/app.js` + `web/shared/`, `src-tauri/`, CI, and the docs that describe them.
Reviewed 2026-12-06. Every claim below is traced to a file and line unless marked
as inference.

## 1. Verdict

The three-way split in `docs/ARCHITECTURE.md:3-17` — core schedules, hub
transports, canvas holds policy — is a genuinely good decision and it has held:
`core-runtime/src/lib.rs` is 1,082 lines with no transport or model knowledge, and
the raw four-function WASM ABI is the right size of idea for a 205 KB artifact.

What has not held is the shape *inside* each layer. The policy layer grew to
8,625 lines in one file (`web/app.js`) and the transport layer to 2,348 lines
(`server/hub.mjs`), both without seams. Underneath that, three things are true at
once and are not reconciled anywhere:

1. **The described system and the shipped system have diverged.** The architecture
   doc's component map (lines 21-45) is browser + hub + extension. The repository
   also ships a Tauri desktop app with per-agent webviews (`src-tauri/src/lib.rs`,
   built for three OSes in CI `ci.yml:40-81`) and a SQLite-backed team chat. There
   is no `tauri` string anywhere in `docs/`, and the security model still says
   "Binding to localhost is the boundary" (`ARCHITECTURE.md:489`) while a Rust
   process now `eval`s JavaScript inside webviews pointed at third-party origins.
2. **There are two products in one trust model.** The dataflow canvas assumes
   deterministic, cancellable, bounded runs. Team chat, debates and co-work
   assume long-lived, resumable, persistent conversations. They share a process
   and a `runs` map (`hub.mjs:118`) but disagree about identity, cancellation and
   termination, and the seams show as defects (§3).
3. **Effort is inverted against risk.** The most-churned, highest-risk file
   (`web/app.js`) is verified only by substring assertions, and the CI job that
   would catch real breakage is red (§2.1).

None of this requires a rewrite. Two of the three named defects are one-line
fixes; the structural work is the extraction pattern the project *already* uses
well (`hub.mjs:19` imports `validatePlanGraph` from `web/shared/planner.js`).

## 2. Blocking defects (verified, fix first)

### 2.1 CI is red and the last two commits were never tested

`github_checks` on `dev`/`cb107a3`: `test` failed in 8s, macOS Tauri build
cancelled, Linux/Windows passed. The failure is the second step of the job:

```
Failed step: Run npm audit --omit=dev
dompurify  <3.5.0   Severity: high
DOMPurify SAFE_FOR_TEMPLATES bypass: nested <form> ...
Will install dompurify@3.5.1
```

`package.json:50` pins `dompurify: 3.4.18`. The macOS job dies with
`The configuration 'macos-14-arm64-us-default' is not supported`
(`ci.yml:51`), so the matrix is misconfigured rather than the code.

Impact beyond a red badge: `npm test` has not gated `cb107a3` or `cc81cfc`, and
`docs/MILESTONES.md:43` says it must. Fix: bump `dompurify` to `3.5.1`, run
`npm run vendor:markup` (it copies from `node_modules`, `scripts/vendor-markup.mjs:8-13`),
and pin the macOS runner to a supported label.

### 2.2 `POST /api/blackboard` cannot work — `parseJson` does not exist

`server/hub.mjs:1704`:

```js
const body = await parseJson(req);
```

`parseJson` is defined nowhere in the repository (single occurrence, that line).
Every POST to the route throws `ReferenceError`, is caught by the top-level
handler (`hub.mjs:2192-2198`), and returns 500.

The consequence is larger than one route. `saveChannelBlackboard`
(`web/app.js:3037-3051`) returns `null` on any non-ok response, and its four
callers in the debate flow do not check the result (`app.js:3487`, `3564`,
`3610`). So the entire autonomous debate run executes — spending real tokens in
real tabs — while every blackboard write fails silently, and the pane reads back
a fresh default object (`server/blackboard.mjs:30-45`) showing `status: "idle"`,
`round: 0`, no turns. The feature looks wired and stores nothing.

The route is also absent from the `needsJson` allowlist (`hub.mjs:1364-1378`), so
it lacks the content-type guard the other mutating routes get. Fix: use
`readBody(req)` like every sibling route and add the path to `needsJson`; make
`saveChannelBlackboard` surface failure; add a hub test for POST — `test/debate.test.mjs:89-117`
tests the store module directly and never crosses HTTP, which is why this
survived.

### 2.3 A clean checkout cannot run the extension

`extension/manifest.json:32` declares `vendor/readability.js` as a content
script. `test/extension.test.mjs:63-65` reads that file and asserts on its
contents. No script produces it: `extension/vendor/` is gitignored
(`.gitignore:8`), `scripts/vendor-ai.sh` fetches only Transformers.js and ONNX,
and `scripts/vendor-markup.mjs` writes to `web/vendor` only. `npm run e2e-extension`
contains no vendor step either.

So from a fresh clone `npm test` fails, and loading the unpacked extension has a
missing content script. Page-context retrieval (`extension/content.js:333-350`)
is dead without it, and `Retrieval` is one of the documented differentiators.
Fix (applied): `extension/vendor/readability.js` is now committed — the published
`@mozilla/readability` 0.6.0 build (Apache-2.0), unmodified. `.gitignore` ignores
`extension/vendor/*` and re-includes that one file, so a clean clone has the
script without a separate vendor step while the multi-megabyte AI runtime stays
out of git. It could also be reproduced from the package as a `devDependency`,
the way `marked`/`dompurify` already are; committing the single file keeps
`npm ci` sufficient.

## 3. Structural findings

### 3.1 Run lifecycle has no single owner, and it produces wrong data

`setRunStatus` / `finishRun` (`hub.mjs:178-320`) are the only transition points,
and each one writes to five places by hand: the `runs` map, `threads`, `taskStore`,
the SSE broadcast, `audit`, and `tracer`. `finishRun` then deletes from `runs`
while `taskStore` keeps the record in `history` (`server/tasks.mjs:92-96`).

`abortRun` (`hub.mjs:349-376`) shows the cost — five branches, three different
terminal semantics for the same user action:

| target | terminal event |
| --- | --- |
| `extension` | `cancelled` |
| `agy` | `cancelled` |
| `acp` | `cancelled` |
| `opencode` | `error: "cancelled by user"` |
| default (`llm`) | `error: "cancelled by user"` |

That is not cosmetic. `tasks.mjs:84-87` marks any `error` or `cancelled` task
`resumable: true`, and `audit` writes `status: "error"`
(`hub.mjs:303-311`), so a user pressing stop on a local model is recorded as a
failure and offered as resumable. Recommendation: one transition function taking
an explicit terminal reason (`done | cancelled | failed | timed_out`), with
adapters reduced to reporting; the audit and task layers derive from that one
value.

### 3.2 Resume is a prompt hack over a session problem

On resume the hub mints `resumeRunId = ${taskId}_r${resumeCount}`
(`hub.mjs:2023`) and asks the model to continue from the tail of its own output:

```js
const anchor = task.partialText ? task.partialText.slice(-300).trim() : "";
`Continue directly from where you left off... The previous text ended with:\n"...${anchor}"\n\nContinue now:`
```

(`hub.mjs:2024-2029`). Meanwhile the real transcript sits in `threads`
(`server/threads.mjs:76-95`, capped at 200 × 200k chars) and is never used for
this. The user-facing symptom is already documented upstream as a ChatGPT
first-run timeout workaround (`bd589fa`), so the mechanism was chosen under
pressure — but the anchor approach degrades as output grows, and a resumed run
has no thread continuity at all.

Recommendation: resume = a new run that *references* the thread id, and let the
target compose history (LLM and ACP can take real turns; `ext` tabs get a bounded
transcript instead of a tail anchor). `server/threads.mjs` is 110 lines and
already has the data.

### 3.3 `trigger: "any"` mixes run generations into prompts

In `core-runtime/src/lib.rs:492-527`, an `any` node fires on the first input port
with a message, and attaches `context` from `self.nodes[i].last` for the *other*
ports — a map that is only updated when that port happens to trigger. `last` is
never invalidated by a new run, never aged, and `reset` clears it but a graph edit
does not mark it stale.

`promptFromInputs` (`web/shared/protocol.js:52-62`) then puts that context into
the prompt when the triggering input is empty. So in a diamond

```
A ─┐
   ├─► C (any)
B ─┘
```

C can fire on A's second message paired with B's first, and the agent receives
round-1 reviewer text as if it were current. For the product's core use case — two
reviewers joining into a moderator — that is a silent correctness bug, not a
documented limitation ("no implicit iteration semantics" does not cover this).

Cheap fix that does not touch the contract: stamp `last` entries with the job or
run id that produced them and have the host label or drop stale context. Better
fix: make `trigger: "all"` the only join, and require explicit `any` opt-in for
ports where staleness is acceptable.

### 3.4 Three schedulers, one of which has no controls

| engine | location | cancel | budget |
| --- | --- | --- | --- |
| WASM core jobs | `lib.rs:456`, driven by `drain()` `app.js:6377` | generation counter | concurrency + queue |
| canvas queue / `activeJobs` | `app.js:190`, `MAX_ACTIVE = 12` (`app.js:126`) | `stopAll` | yes |
| debate loop | `app.js:3427-3635` | **none** | `maxRounds ≤ 3` |

The debate path is a plain `for` loop with `await dispatchTurnToAgent`
(`app.js:3542`). Nothing in the UI can stop it: no stop button, no `AbortSignal`,
no queue. `stopAll` does not know about it. It also runs sequentially with a
`await new Promise(r => setTimeout(r, 300))` between turns (`app.js:3586`) and
persists every turn through the broken blackboard from §2.2.

Recommendation: either route debate turns through the same run/queue layer so
existing controls apply, or — if it stays separate — give it its own cancel and
stop shipping it as though it were wired to the run controls.

### 3.5 `generation` is a global abort token with buried invariants

`app.js:6286` increments a single module-level `generation` on every `stopAll`,
and correctness depends on checking `command.__gen !== generation` at four
separate points (`app.js:6381`, `6427`, `6446`, `6630`). Anything that captures a
command and finishes later must remember the check; the tournament and chat
runners live in separate maps (`app.js:6762-6763`) but share the token. This is
a load-bearing invariant expressed as an optional-looking early return.

Recommendation: an `AbortSignal` per run on the command, checked in one place.

### 3.6 `hub.mjs` has no route seam, and that is why §2.2 happened

Request dispatch is a 730-line if-chain of pathname equality
(`hub.mjs:1389-2119`). Adding a route means editing three places: the `needsJson`
list, the chain, and the tests. There is no table to check a new route against,
which is exactly how a route shipped calling an undefined function.

Two smaller symptoms of the same cause:

- Adapter dispatch is duplicated: `hub.mjs:1849-1853` and `hub.mjs:2036-2040`
  encode the same `type → starter` mapping, and the resume path omits `acp`
  entirely (compare the two lists).
- `opencodeRuns` (`hub.mjs:990-994`) scans *all* runs on every streamed event to
  find the ones matching a session — O(runs) per delta.

Recommendation: a route table `[method, pattern, handler, { json: true }]`, and an
adapter registry `{ extension, opencode, agy, acp, llm }` where each entry owns
`start`, `cancel`, and `resume`. That is a mechanical refactor of one file and it
removes the class of bug in §2.2 and the asymmetry above.

### 3.7 Transport has no backpressure, the core does

The core bounds inboxes at 2,048 with `drop-oldest` and emits a `backpressure`
event (`lib.rs:338-378`) — good. Nothing downstream inherits that:

- `run.text +=` in `hub.mjs:326` is unbounded until the 300 s timeout
  (`hub.mjs:248-250`).
- Every chunk is broadcast to every SSE client with no coalescing
  (`hub.mjs:166-168`).
- The canvas appends per chunk into DOM (`appendNodeText` → `flushNode`,
  `app.js:700-721`).

Tool output is bounded (`TOOL_MAX_OUTPUT = 20000`, `hub.mjs:73`) and so are
thread messages (`threads.mjs:81`), which shows the team knows how; the run text
path just predates that. Recommendation: cap `run.text` with an explicit
truncation marker (the audit already records the true `chars`), and coalesce
broadcasts on a short timer.

### 3.8 Prompt-injection defenses are uneven across the same feature

The canvas path is careful: `composePrompt` adds a data-not-instructions guard and
taint label (`app.js:6484-6493`), and `protocol.js:46-48` labels tainted ports.

The debate path is not. `buildDebateTurnPrompt` (`web/shared/debate.js:30-42`)
interpolates `previousOutput` — which in a bridged-tab debate is `taint: untrusted`
browser content — directly into the next agent's instructions with no label and no
guard:

```js
`Task: Critically review and stress-test this proposal. ... Context from Proposal:\n${(previousOutput || initialProposal).slice(0, 1600)}`
```

`dispatchTurnToAgent` (`app.js:3337`) does no taint accounting either. This is the
one place in the codebase where the documented injection model
(`ARCHITECTURE.md:496-501`) is not applied, and it is the place with the longest
chain of agents acting on each other's output. Fix: reuse `composePrompt`'s guard
in `debate.js` and thread taint through the turn record.

### 3.9 Dead code worth deleting rather than maintaining

- `web/shared/debate.js:64-74` `formatAcpMessageChunk` is referenced only by
  `test/debate.test.mjs:164`. It pretends to be an ACP frame the hub never
  produces (`server/acp.mjs` uses the SDK's framing). A test asserting a
  function nothing calls gives false confidence.
- `bin/melon.mjs` (1,081 lines) is a third independent hub client. Not reviewed in
  this pass; flagged because `ARCHITECTURE.md:13` claims "the desktop UI and CLI
  are independent clients" of one protocol while three clients each carry their
  own copy of the run/cancel/SSE logic.

## 4. Security and privacy

### 4.1 The extension token is no longer a capability

`GET /api/pairing-token` returns the raw token (`hub.mjs:1425-1427`) and is
reachable whenever the request has no `Origin` header:

```js
const origin = req.headers.origin;
if (origin && !originAllowed(origin)) return json(res, 403, ...);   // hub.mjs:1360-1363
```

`curl http://127.0.0.1:8787/api/pairing-token` returns it. Given the stated model
— "Any local process can call the hub" (`README.md:637-639`) — this is not a
privilege escalation, it is a *documentation* error: `ARCHITECTURE.md:490` says
"The extension token gates privileged tab access", and that gate is open to
anything on localhost. Either say plainly that the token separates the extension
from *browser* origins only, or bind pairing to a same-origin `Sec-Fetch-Site` /
referer check. `autoPair` in `extension/options.js:154-160` and
`web/app.js:8276` both depend on it, so it cannot simply be removed.

### 4.2 Tauri capability is scoped to every window

`src-tauri/capabilities/default.json:5-10` grants `core:default` to
`"windows": ["*"]`, while agent windows are created from arbitrary external URLs
(`lib.rs:62-71`, `WebviewUrl::External`) and `eval_agent_script` executes
caller-supplied JavaScript in them (`lib.rs:141-152`). `tauri.conf.json:22` sets
`"csp": null`. The Rust commands perform no origin or caller check.

Whether a remote page can reach the IPC bridge depends on Tauri's
`withGlobalTauri`/isolation settings, which this tree does not configure — that is
the inference. What is verified is that the capability is not narrowed and the CSP
is disabled, so the only thing standing between `chatgpt.com` and
`eval_agent_script` is a Tauri default. Recommendation: scope capabilities to the
main window's label, set a real CSP, and stop accepting free-form JS — the bridge
already builds every script from fixed templates
(`web/shared/tauri_bridge.js:230-280`), so the command can take a template name
plus parameters.

### 4.3 The `melon-bridge://` handler is an unauthenticated inbox

`lib.rs:83-110` intercepts navigation to `melon-bridge://<id>?data=...`, stores the
payload, and emits `agent-message`. `get_agent_message` returns it raw
(`lib.rs:216-222`) and the bridge `JSON.parse`es the decoded value
(`tauri_bridge.js:204-211`). Any page loaded in an agent webview can navigate to
that scheme and inject arbitrary JSON that the canvas treats as an auth-check or
response payload. There is no source check and no schema check.

Recommendation: validate the payload against an allowlist of `type` values and
shapes in Rust before storing, and require the message to originate from the
webview whose label matches the id.

### 4.4 Telemetry is always-on and not content-filtered

`audit.mjs` is a careful field allowlist and `trace.mjs` filters content, both
opt-in, and `ARCHITECTURE.md:208-217` documents them as metadata-only. But
`hub.mjs:83-86` sets `TELEMETRY_FILE` to `.melon/telemetry.jsonl` with **no
opt-in flag**, and `server/telemetry.mjs:44-48` appends every record. Records
include `message` and `stack` (`telemetry.mjs:29-34`), and
`hub.mjs:276-284` records `run_failed` with `event.error.message` — which for a
tab run is whatever the extension reported, and can echo page content. The
canvas also posts uncaught errors to it (`app.js:8544-8571`).

So the claim "No conversation content leaves the machine"
(`ARCHITECTURE.md:505`) still holds, but "the audit log remains metadata-only"
reads as a broader guarantee than the code keeps. Recommendation: gate telemetry
behind the same opt-in as audit/trace, and run `message` through the existing
allowlist treatment before write.

## 5. Testing and typing

- 30 test files, and the module-level ones are good: `test/phase.test.mjs` boots a
  real hub over HTTP, `test/property.test.mjs` uses fast-check on the sanitizer,
  `test/message*` exercises SQLite. This is above prototype standard.
- But `web/app.js` — 8,625 lines, the file with the most commits and the bug in
  §2.2 — is tested only by substring existence:
  `assert.ok(appJs.includes("saveChannelBlackboard"))`
  (`test/debate.test.mjs:137-141`, `test/tauri.test.mjs:198-202`). Such a test
  passes when the function throws on first call. `jsdom` is already a
  devDependency and already used in two tests, so a boot smoke test is cheap.
- `jsconfig.json:14-22` type-checks 7 of ~40 JS files with `strict: false`.
  `scripts/check-syntax.mjs` only runs `node --check`. The seven chosen files are
  exactly the ones written recently, so this is a sound incremental start —
  `server/` and `web/shared/` are the next band, and both are closer to typed than
  `app.js` is.

## 6. What not to change

Worth stating, because the strongest parts are the easiest to erode under a
review like this one:

- **The core.** 1,082 lines, eight tests, no model or transport knowledge, JSON
  in/out, one terminal event per job. Leave the contract alone; the fixes in
  §3.3 belong in the host or as additive fields.
- **The raw WASM ABI.** ~30 lines of host glue and no codegen for a 205 KB
  artifact. `web/shared/wasm.js` is correct about buffer reuse.
- **Signed adapter packs.** Ed25519 over a versioned payload with ETag/304 and
  downgrade/expiry rejection (`server/adapter-pack.mjs`, `extension/adapter-pack.js`)
  is the right answer to selector drift. The gap is key rotation: a compromised
  signing key means every installed extension accepts attacker packs until a new
  release ships. A `keyId` field with two pinned keys closes it.
- **The zero-dependency hub for Node built-ins.** The hand-rolled WebSocket
  framing (`hub.mjs:640-721`) is small, correct about masking and fragmentation,
  and capped at 16 MB. Fine for local single-user traffic.
- **The taint model.** Per-run, per-port, propagated into prompts and mirrored in
  the canvas. §3.8 is an application gap, not a design flaw.

## 7. Recommended sequence

| # | Work | Why now |
| --- | --- | --- |
| 1 | Bump `dompurify` to 3.5.1 + re-vendor; fix the macOS runner label | Restores the only automated gate; ~10 minutes |
| 2 | Fix `POST /api/blackboard` (`readBody`, add to `needsJson`, test over HTTP, surface failure in `saveChannelBlackboard`) | A shipped feature currently stores nothing |
| 3 | Vendor Readability from `@mozilla/readability` (done: committed at `extension/vendor/readability.js`); verify a clean clone runs `npm test` and loads the extension | Page-context retrieval is dead from a fresh checkout |
| 4 | One run-termination function with explicit reasons; derive audit/task/thread from it | Fixes cancelled-as-error in audit and task resume |
| 5 | Tag `last`/context with the producing job; make staleness visible or drop it | Silent wrong-input bug in the product's main graph shape |
| 6 | Extract adapters into a registry, routes into a table | Removes the §2.2 bug class and the resume/dispatch asymmetry |
| 7 | Tauri: scope capabilities to the main window, set a CSP, template-only `eval_agent_script`, validate `melon-bridge://` payloads | Largest unreviewed trust surface |
| 8 | Gate telemetry behind opt-in; apply the audit allowlist to `message` | Makes the privacy claim true as written |
| 9 | Apply `composePrompt`'s taint guard inside `debate.js`; give the debate loop a cancel | Same feature, two standards |
| 10 | Move pure logic out of `app.js` into `web/shared/` with node tests; widen `jsconfig` to `server/` + `web/shared/` | The existing extraction pattern, applied to the biggest file |
| 11 | Rewrite `ARCHITECTURE.md` for the shipped system: desktop layer, SQLite, writable blackboard, three schedulers | Docs are currently a rewrite behind |

Items 1-3 are defects, 4-6 and 9-10 are the structural core, 7-8 are security, and
11 is the document that unblocks review of everything after it.

## 8. Doc/code drift to correct in the same pass

| Claim | Location | Reality |
| --- | --- | --- |
| "The hub never writes it" (blackboard) | `ARCHITECTURE.md:482` | `POST /api/blackboard` → `updateChannelBlackboard` (`hub.mjs:1703`, `blackboard.mjs:49`) |
| "Vanilla UI, no bundler" as a whole-system claim | `ARCHITECTURE.md:523` | Still true of `web/`, but there is now a Rust desktop shell and a module graph of 15+ ES imports (`app.js:1-40`) |
| Component map has three boxes | `ARCHITECTURE.md:21-45` | Desktop app, SQLite store, co-work harness, telemetry all absent |
| "Threads are never written to disk" | `README.md:311` | True of `threads.mjs`; false as a user-facing statement now that team chat persists in `.melon/messages.db` (`hub.mjs:89-92`) |
| "Threads, run status and tool request records are in memory" | `README.md:668` | Contradicted two lines earlier by the same file |
| CI runs `npm test` + `npm run e2e` for every push | `README.md:622` | `ci.yml` runs `npm test` only, and is currently red (§2.1) |

## 9. Not verified in this pass

- `bin/melon.mjs` (1,081 lines) — read only structurally.
- `web/styles.css` (4,861 lines) and `web/index.html` (1,069 lines) — checked for
  the IDs referenced by tests only.
- `extension/adapters.js` selector catalogs, `extension/ai/offscreen.js` model
  host, `server/embeddings.mjs` ranking quality. Live browser behavior was not
  exercised; nothing here is a claim about runtime behavior against the real
  ChatGPT/Claude/Gemini/Mistral DOM.
- Whether Tauri exposes the IPC bridge to remote webviews by default — flagged as
  inference in §4.2 and worth a five-minute check against the installed
  `@tauri-apps` version rather than trusting this review.
