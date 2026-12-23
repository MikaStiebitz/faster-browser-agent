<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg">
  <img src="docs/assets/hero-light.svg" alt="faster-browser-agent. One browser_act call runs a program of seven steps and returns two values in 0.3 seconds." width="860">
</picture>

[![TypeScript](https://img.shields.io/badge/TypeScript-strict-257de0)](tsconfig.json)
[![Node](https://img.shields.io/badge/Node-%E2%89%A520.10-257de0)](package.json)
[![Tests](https://img.shields.io/badge/tests-447%20passing-257de0)](test/)
[![MCP](https://img.shields.io/badge/MCP-11%20tools-257de0)](src/mcp/tools.ts)
[![License](https://img.shields.io/badge/license-MIT-257de0)](LICENSE)

[Quick start](#quick-start) ·
[Benchmarks](#benchmarks) ·
[How it works](#how-it-works) ·
[Tools](#the-eleven-tools) ·
[Features](#features) ·
[CLI](#cli) ·
[Limits](#limits)

</div>

A browser for AI agents, as an MCP server, a CLI and a TypeScript library. It is built on
playwright-core and Chromium, and on one observation: an agent spends most of its time thinking
between clicks, so the way to be fast is to need fewer turns and less text.

- **Programs instead of clicks.** Open, fill, click, check and read values in one call.
- **Answers instead of pages.** `read` returns a value. Everything else returns a compact tree, then diffs.
- **Knows the way.** Routes and tabs come from your source code, or from memory of earlier visits.
- **Careful.** A click is never sent twice, banners are named and not guessed away, passwords stay out of reports.

## Quick start

```bash
git clone https://github.com/MikaStiebitz/faster-browser-agent && cd faster-browser-agent
npm install && npm run build && npm link   # the newest state; `npm install -g faster-browser-agent` gets the last release
fba doctor                            # verifies chromium, workspace detection, index
```

<details open>
<summary><b>Claude Code</b></summary>

```bash
claude mcp add browser -- fba mcp
```
</details>

<details>
<summary><b>Any MCP host</b> (<code>.mcp.json</code>)</summary>

```json
{
  "mcpServers": {
    "browser": {
      "command": "fba",
      "args": ["mcp"],
      "env": { "FBA_WORKSPACE": "/path/to/your/project" }
    }
  }
}
```
</details>

<details>
<summary><b>As a Claude Code plugin</b> (MCP server + power-user skill)</summary>

The repository is itself a plugin — it ships the server plus a
`browser-power-user` skill that teaches the agent the efficient patterns
(batch actions, deep-link, screenshot only when text fails).

```bash
claude plugin install /path/to/faster-browser-agent
```
</details>

## Benchmarks

Seven everyday tasks (read a price, follow links, fill a form, wait for late content, copy a code out of
a dialog, take a screenshot, read an iframe and a shadow root) from the independent
[browser-benchmark](https://github.com/BeLazy167/browser-benchmark), with the newest version of each tool
in December 2026.

### With a model

The number that counts: Claude Sonnet gets the task text and the name of one tool, and no hints on how to use it.
Measured on 2026-12-22, before steps went out as soon as the page is ready (see below).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/model-time-dark.svg">
  <img src="docs/assets/model-time-light.svg" alt="Seconds for a whole agent run, median of 3. faster-browser-agent 27.4, agent-browser 36.6, Chrome DevTools MCP 38.0, Playwright MCP 43.0, Playwright CLI 45.2." width="860">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/model-tokens-dark.svg">
  <img src="docs/assets/model-tokens-light.svg" alt="Tokens added to the context, median of 3. faster-browser-agent 9,738, Playwright CLI 11,206, Playwright MCP 15,606, agent-browser 15,922, Chrome DevTools MCP 19,583." width="860">
</picture>

| Median of 3 runs | Tasks passed | Whole run | Tokens added | Tool calls | Time in the tool |
|---|---|---|---|---|---|
| **faster-browser-agent** | 7 of 7 | 27.4 s | 9,738 | 15 | 3.6 s |
| agent-browser 0.45.1 | 7 of 7 | 36.6 s | 15,922 | 47 | 12.5 s |
| Chrome DevTools MCP 1.17.0 | 7 of 7 | 38.0 s | 19,583 | 26 | 4.2 s |
| Playwright MCP 0.0.88 | 7 of 7 | 43.0 s | 15,606 | 30 | 16.9 s |
| Playwright CLI 0.1.27 | 7 of 7 | 45.2 s | 11,206 | 32 | 16.7 s |

### Without a model

The same tasks as a fixed script, measured on 2026-12-23. This shows what the tool itself costs.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/flow-time-dark.svg">
  <img src="docs/assets/flow-time-light.svg" alt="Seconds for one scripted flow. fba known workflow 2.0, fba steps bundled 2.0, fba one step per call 2.1, agent-browser 2.4, dev-browser 3.1, Chrome DevTools MCP 5.2, Playwright MCP 8.7, Playwright CLI 18.8." width="860">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/flow-bytes-dark.svg">
  <img src="docs/assets/flow-bytes-light.svg" alt="Bytes of text per scripted flow. fba known workflow 540, fba steps bundled 3,868, agent-browser 7,722, dev-browser 8,465, fba one step per call 9,676, Chrome DevTools MCP 11,430, Playwright CLI 19,157, Playwright MCP 19,925." width="860">
</picture>

A day earlier the same flow took this package 3.0 to 3.7 seconds, because it listened for silence after
every action. Now it asks the page what is still to be done and goes ahead when the answer is nothing, so it
still lets the page react before the next step. About 0.7 s of every row is the site's own delay in one task.

With a model in the loop the difference is mostly fewer calls and less to read: a third of the calls and a
third of the text of agent-browser, help included. In two of its three agent-browser runs the model also
added 11 to 12 seconds of fixed waiting on its own.

<details>
<summary><b>How this was measured, and what it does not show</b></summary>

- One machine, one small and friendly test site, three model runs per tool. We ran it ourselves, on our own
  package. The site, the tasks and the pass rules are not ours.
- In the model runs every tool was a shell command, MCP servers through a thin wrapper that also prints their
  tool definitions. Five runs shared the machine, so the seconds include that load.
- “Tokens added” is the context size at the end minus the size after only reading the task. It is not the bill,
  which counts the context again on every turn.
- “Known workflow” is our own flow, one program per task, for pages the agent already knows. All other rows
  run the benchmark's neutral flow.
- Method, scripts and every single run: [`bench/`](bench/README.md).

</details>

### What the model reads

A settings page with nested tabs, collapsed sections and a 40-row table, in characters:

| | Size |
|---|---|
| HTML | 17,132 |
| Playwright accessibility snapshot | 11,222 |
| **First look with fba** | **2,003** |
| **After a click on a tab (diff)** | **847** |

All eleven tool definitions together take about 3,000 tokens.

## How it works

```mermaid
flowchart LR
    M["Model"] -- "one program" --> T["11 tools"]
    T --> K["Knowledge<br/>code index, site memory, skills"]
    T --> X["Executor<br/>finds, waits, acts, reads"]
    K --> X
    X --> R["Page runtime<br/>snapshot, find, settle"]
    R --> B["Browser pool<br/>warm tabs, one profile per workspace"]
    X -- "values or a diff" --> M
```

1. **A program runs without the model.** Each step waits for its own target. When something diverges, the
   program stops and says what it saw.
2. **One script in the page does the looking.** Snapshot, search and waiting are one round trip each, in every
   frame and open shadow root.
3. **Nothing waits for a clock.** The page is asked what it still has to do: requests, timers, frames,
   renders. When nothing is left, the next step goes out in the same moment. No fixed sleeps, and background
   polling does not hold anything up.
4. **What was learned is kept.** Pages, controls, tab paths and timings per site, and whole flows as skills
   that replay without a model.

The full reasoning is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## The eleven tools

Tool definitions are resident context on every model turn, so the surface is
itself a latency cost. Eleven coarse tools — `click`, `type`, `press` are
*steps inside* `browser_act`, not tools.

| Tool | What it does |
|---|---|
| `browser_open` | Open a URL **or a route resolved from your source code** |
| `browser_snapshot` | Observe — a compact diff by default, full tree on request |
| `browser_act` | Run a guarded **program**: 28 step types, one call, stops on divergence |
| `browser_form` | Fill many fields by human label; tab switch + submit + verify included |
| `browser_find` | Locate by meaning across live page + code index + learned memory |
| `browser_map` | The app map — from source, from memory, or both |
| `browser_extract` | Structured extraction, or replay an API the page itself called |
| `browser_skill` | Compile & replay trajectories — **zero model calls** |
| `browser_session` | Per-workspace state · warm · seed · **inject cookies/storage instead of driving a login UI** |
| `browser_screenshot` | An image for the model, or straight to a file |
| `browser_net` | Mock, block, inject headers, go offline — at runtime |

## Features

### Code-aware navigation — including apps with no framework

The workspace is indexed in milliseconds (routes across 12 frameworks,
`data-testid`s, declarative tab arrays, zod/JSON-Schema config fields, i18n
catalogues, the dev-server port from your scripts):

```console
$ fba map advanced
score  kind   label     url                                       source
 1.00  route  Advanced  http://localhost:4321/settings/advanced   src/app/settings/advanced/page.tsx:1
```

`browser_open {route: "settings/advanced"}` is a **deep link** — not three clicks.

### Compressed perception, then diffs

One injected script returns the whole observation in a single round trip.
Viewport scoping, modal scoping, collapsed sections as one line, one line per table row,
long runs folded (`… 261 more like these`), and a filter that searches the whole page.
After the first look, you get diffs:

```diff
@ tab Settings > General -> Settings > Advanced
~ e12 text "SMTP host"  "" -> "smtp.acme.io"
~ e34 status "Saving…" -> "Saved"
```

### Ready is checked, not waited for

`waitForTimeout(2000)` is the most common hidden time sink, and listening for silence is only a
better guess. So the page runtime keeps the list itself: which requests are out, which timers
are due, whether a frame, a render or a database read is under way. **When the list is empty, the
next step goes out at once**, typically 1 to 5 ms after the last one. A click takes the same
shortcut: an element that is enabled, uncovered and at rest is pressed immediately, and should
something slip under the pointer in that instant, the press is swallowed before the page sees it.

What the list cannot settle falls back to quiet windows, and there the obvious rule is wrong. Requiring DOM *and* network quiet means any app with a
React Query refetch interval, a session heartbeat or an HMR channel never settles.
Measured against a real Next.js admin console: **3.3 s per action, 96 % of wall-clock**, on
a page visibly done in 150 ms.

The rule is **DOM quiet is necessary; network quiet is sufficient but not necessary.** When
the DOM has been still for a confidence window while traffic continues, it settles and
reports `dom-stable`. That is safe precisely because a request that *matters* mutates the
DOM when it lands, resetting the clock — only traffic that changes nothing takes the
shortcut. Measured on a 120 ms poller: **515 ms instead of a 5 s timeout.** And once a response has
arrived and the page has changed after it, the answer is there and the wait is over.

### Action programs, not single actions

```jsonc
{"steps": [
  {"do": "selectTab", "path": ["Network", "SMTP"]},
  {"do": "type",   "target": {"label": "SMTP host"}, "text": "smtp.acme.io", "clear": true},
  {"do": "check",  "target": {"label": "Use TLS"}, "checked": true},
  {"do": "click",  "target": {"role": "button", "name": "Save"}},
  {"do": "assert", "text": "Saved"}
]}
```

Need a value? `read` takes a target or a pattern, waits until it is there, and later steps use it:

```jsonc
{"steps": [
  {"do": "goto",  "url": "/account"},
  {"do": "click", "target": {"role": "button", "name": "Show recovery code"}},
  {"do": "read",  "pattern": "recovery code is ([A-Z]{6})", "as": "code"},
  {"do": "click", "target": {"role": "button", "name": "Close"}},
  {"do": "type",  "target": {"label": "Confirmation code"}, "text": "{{code}}", "clear": true},
  {"do": "click", "target": {"role": "button", "name": "Confirm"}},
  {"do": "read",  "pattern": "Code (accepted|rejected)", "as": "result"}
]}
```

A program that ends in `read` answers with the values alone: `code = "AWKJIL"`, `result = "accepted"`.

Programs are executed deterministically; control returns to the model only on divergence.
Targets **self-heal** — a stale ref falls through testId → role+name → label →
text and the step still runs. Ambiguity is never guessed: the error lists the
candidates. 28 step types including `read`, `selectTab`, `expand`, `drag`, `resize`,
`download`, `clickAt`, `eval`.

**Dragging** moves the way a hand does: press, a few pixels to start, the way there in steps, a moment
of rest, release. It works on sortable lists, boards, dividers, sliders and canvases:

```jsonc
{"do": "drag", "target": {"text": "Write tests"}, "to": {"text": "Release"}, "place": "before"}
{"do": "drag", "target": {"text": "Ticket 7"},    "to": {"role": "region", "name": "Done"}}
{"do": "drag", "target": {"role": "separator"},   "by": {"x": 120}}
{"do": "setValue", "target": {"role": "slider", "name": "Volume"}, "value": "75"}
```

With `place` the order is checked afterwards, and the step fails when the item is not where it was asked
to be. Tried with SortableJS, dnd-kit, hello-pangea/dnd, Radix sliders and react-resizable-panels.

A program may start with `goto`, so opening, acting and checking is one call. Steps wait
for their own targets, also through re-renders and slow loads.

**Quick, but never twice.** A click that was delivered is not sent again, whatever happens
to the page afterwards, and the next step never runs on a page that is about to go away.
Something in the way is named in about half a second, with the buttons it offers:
`covered by "We use cookies…" — answer that first; it offers: Reject all | Accept all`.

### Iframes and web components

Payment fields, embedded editors and consent dialogs live in iframes. They show up under
their frame, from any origin and nested, with refs like `f1e12`, and every step works on
them. Open shadow roots are part of the page. A frame that loads another document gets new
refs, so an old one can never hit a new button.

### Smart-lazy screenshots

Text perception is ~20× cheaper, so screenshots are an **escape hatch, not a
habit** — and the system tells the agent exactly when to reach for one:

- Canvas/WebGL-heavy pages **announce themselves** in the snapshot:
  `canvas-heavy page — browser_screenshot + clickAt {x,y} is the way in`
- Every default minimizes cost: JPEG q60, viewport clip, animations disabled,
  full-page height-capped. An **element clip is ~1 KB**; a viewport ~66 KB.
- With `path` the image goes to a file and costs the model one line.
- Image coordinates map 1:1 to `clickAt {x, y}` — see it, click it.

### Runtime network control

```jsonc
browser_net {"action": "mock", "pattern": "/api/users", "body": {"users": []}}   // develop against APIs that don't exist yet
browser_net {"action": "mock", "pattern": "/api/save", "status": 500}            // force the error path
browser_net {"action": "headers", "headers": {"Authorization": "Bearer …"}}      // skip the login UI entirely
browser_net {"action": "requests"}                                               // what did the page just fetch?
```

Documents are never mocked or blocked — the page itself always loads.

### It learns every site it visits

The code index needs your source. For everything else — a vendor admin panel,
a SaaS dashboard — **site memory** builds the map as a side effect of ordinary
browsing: pages (URLs generalised, `/users/17` → `/users/:id`), controls with
the *tab path they live under*, navigation edges, API endpoints, settle
timings. Zero extra calls.

```console
$ # second visit, fresh process:
learned (4):
  spinbutton "SMTP port" (1.00) — at http://acme.test/settings,
      tab Network > SMTP [data-testid=smtp-port] — seen 4x
```

The wait budget adapts per origin — measured 228 ms → 128 ms median settle
(navigation and interaction distributions kept separate, silent below 5
samples). Inspect with `fba sites list|show|forget`.

### Compiled trajectories

```jsonc
browser_act   {"steps": [...], "record": "configure-smtp"}
browser_skill {"action": "replay", "name": "configure-smtp", "params": {"host": "smtp.acme.io"}}
```

Replay is pure execution — zero model calls, 675 ms measured. Recorded
`assert` and `waitFor` steps double as verifiers: a changed UI fails fast and honestly.
A replay from an empty tab opens the starting page itself, and `browser_open` names the
flows it already knows for a site. Values typed into password fields are never written to
disk; they become a parameter.

### Parallel agents, isolated browsers

Every git workspace — including **linked worktrees**, detected properly via
`gitdir`/`commondir` — gets its own Chromium profile: separate cookies,
separate logins. Two agents on the *same* workspace don't corrupt the profile:
the second gets an auto-seeded ephemeral clone. And a fresh worktree can
inherit a login instead of redoing OAuth:

```bash
fba profiles seed --from myapp-a1b2c3d4 --to myapp-e5f6g7h8
```

Several workers **in one process** should each pass a `sessionKey` (or set
`FBA_SESSION_KEY`) so they get their own tab instead of silently driving each other's.
An agent can name the tab it opens — `browser_open {"url": "...", "label": "Checkout flow"}`
— and `browser_session {"action": "list"}` shows the label next to the session id.

And when a tool sits behind SSO or MFA that no agent can drive, inject the session an
operator already holds rather than automating the login at all:

```jsonc
browser_session {"action": "setCookies", "url": "https://app.example.com",
                 "cookies": "PHPSESSID=abc; clientid=42"}    // a devtools Cookie header
browser_session {"action": "importState", "path": "state.json"}  // a Playwright storageState
```

## CLI

```text
fba mcp        start the MCP stdio server
fba doctor     diagnose chromium, workspace, profiles, index — run this first
fba index      build/refresh the code index          fba map [q]   search it
fba open       open a url/route, print what the agent sees
fba act        run an action program from JSON       fba skill     manage trajectories
fba profiles   per-workspace browser profiles        fba sites     inspect learned memory
fba warm       pre-launch the browser                fba bench     honest latency numbers
```

## Configuration

Precedence: explicit overrides → env → `.fbarc.json` (workspace) → `config.json` (home) → defaults.
`executablePath`, `browserArgs` and `home` are ignored in the workspace file: it arrives with
the repository, and a repository must not choose which program is started.

| Variable | Default | |
|---|---|---|
| `FBA_WORKSPACE` | git root of cwd | Profile + code index scope |
| `FBA_HOME` | `~/.faster-browser-agent` | Profiles, skills, indexes, memory |
| `FBA_CHROMIUM_PATH` | auto-detected | Browser executable |
| `FBA_BASE_URL` | inferred from source | Dev-server origin for deep links |
| `FBA_SITE_MEMORY` | `true` | Learn pages/controls/timings per origin |
| `FBA_SESSION_KEY` | unset | Namespace the implicit session lookup for parallel workers |
| `routeRegistry` | unset | *(`.fbarc.json` only)* Parse a hand-rolled route table — see above |
| `FBA_BLOCKING` | `true` | Abort images/media/fonts/analytics |
| `FBA_HEADLESS` | `true` | |
| `FBA_MAX_NODES` / `FBA_TIMEOUT_MS` / `FBA_LOG_LEVEL` | `300` / `15000` / `warn` | |
| `FBA_CAPTURE_REQUESTS` | `false` | Record request headers/body so an observed call can be replayed |
| `FBA_MAX_ENDPOINTS` / `FBA_CAPTURE_BODIES` | `60` / `true` | Endpoint-table size, and whether response bodies are read for shapes |
| `FBA_MAX_BODY_BYTES` / `FBA_MAX_REQUEST_BODY_BYTES` | `256KB` / `32KB` | Caps on what network observation reads and keeps |

## Library use

The MCP server is one consumer of the library, not the library itself:

```ts
import { createAgentBrowser } from 'faster-browser-agent';

const { pool, executor, indexer, memory, shutdown } = await createAgentBrowser();
const session = await pool.acquire();
await session.goto('http://localhost:3000/settings');
const observation = await session.observe();   // compact tree or diff
await shutdown();
```

Everything the tools do is on the public surface — including session injection,
which an embedded integration usually needs before it can browse anything real:

```ts
import { setCookies, importState, readStateFile } from 'faster-browser-agent';

// A raw Cookie header, a { name: value } map, or Playwright cookie objects.
await setCookies(session.page.context(), 'PHPSESSID=abc; clientid=42', baseUrl);

// Or reuse a storageState file written by Playwright or by `browser_session`.
const state = await readStateFile('./state.json');
await importState(session.page.context(), session.page, state);
```

## Limits

- **Chromium only.** Firefox/WebKit are not wired up.
- **Closed shadow roots stay closed**, and only the first 12 iframes of a page are looked into.
- **The code index is regex-based, not a parser.** Fast and framework-agnostic;
  unusual routing setups may be missed. A miss is a *missing* route, never a wrong one —
  and `routeRegistry` in `.fbarc.json` is the escape hatch when convention fails.
- **Site memory needs ~5 samples** per origin before the adaptive settle kicks in.
- **Settle is a heuristic.** A page that mutates the DOM on a sub-200 ms interval (a
  live-updating clock) never goes quiet and hits the timeout cap.
- **No video/trace recording, no HAR replay.** Test-suite machinery, deliberately out of scope.
- **A fresh automated Chromium has a fresh fingerprint.** Sites behind aggressive
  bot detection may block it where your everyday browser sails through.

## Development

```bash
npm install && npm run build
npm test                  # 447 tests, most of them against a real Chromium
npm run typecheck         # strict, zero errors
node bench/charts.mjs     # redraw the charts from bench/results.json
```

## License

[MIT](LICENSE)
