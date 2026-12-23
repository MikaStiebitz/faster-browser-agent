# Architecture

## The problem this solves

A browser agent built on a generic Playwright MCP server is slow for reasons that have
almost nothing to do with the browser. Measure a typical 25-step flow and the wall clock
breaks down roughly like this:

| Phase | Share of wall clock |
| --- | --- |
| LLM inference (one call per click) | 70–90 % |
| Perception (accessibility tree / screenshots) serialised into the prompt | 5–20 % |
| Actual browser work (navigate, click, type) | 2–10 % |

So the wins are, in order: **make fewer model calls**, **make each call carry fewer
tokens**, and only then **make the browser faster**. Every layer below is designed
against that ranking.

A second, structural problem: a generic driver is *blind*. It discovers a settings UI the
same way a first-time human user does — by clicking around and reading. But the
application's source code is usually sitting right there in the workspace, and it already
contains the route table, the tab definitions, the test ids and the config schema. Reading
it turns exploration into a lookup.

## Layers

```
L4  MCP surface        11 coarse tools, compact structured results
L3  Knowledge          code index (from source) + site memory (from browsing) + skill cache
L2  Executor           guarded action programs, self-healing resolution, bulk form fill
L1  Page runtime       one injected script: one-eval snapshot, settle detection, find()
L0  Browser pool       warm contexts, per-workspace profiles, request blocking
```

Each layer only knows the one below it through the interfaces in `src/contracts.ts`.

---

## L0 — Browser pool and workspace isolation

**Warm contexts.** A cold Chromium launch costs 1–8 s (measured 8.2 s on a cold container,
~0.4 s warm). The pool keeps one persistent context per workspace and hands out tabs, so
only the first call in a session pays launch cost — and `fba warm` / `browser_session
{action:'warm'}` moves even that off the critical path.

**Per-workspace profiles.** Each workspace root maps to a stable id
(`<basename>-<hash8>` of the realpath) and therefore to its own Chromium
`user-data-dir` under `~/.faster-browser-agent/profiles/`. Two agents working in two git
worktrees get two cookie jars, two localStorage areas, two logged-in identities — no
cross-talk.

Worktrees are detected properly: a `.git` **file** (rather than a directory) means a linked
worktree, and the file's `gitdir:` pointer plus the adjacent `commondir` yields the real
repository root. The workspace identity stays the worktree path, so each worktree is
independent by default.

**Locking.** Two Chromium processes sharing a `user-data-dir` corrupt it. Every profile
carries a `.fba-lock` with the owning pid. A dead pid's lock is stolen; a *live* pid's lock
does not fail the call — the manager clones an **ephemeral profile** seeded from the
primary and deletes it on release. Parallel agents on the same workspace therefore degrade
to "separate but similar state" rather than to an error.

**Seeding and session injection.** `profiles seed --from A --to B` copies the
cookie/localStorage/IndexedDB state between profiles, so a freshly created worktree
inherits a logged-in session instead of redoing an OAuth dance. For everything that lives
outside a profile, `browser_session` injects state directly: cookies (as a raw `Cookie`
header, a `{name: value}` map, or full cookie objects), web storage, or a whole Playwright
`storageState`. Many internal tools authenticate with a server-set session cookie behind
SSO or MFA — not automatable at all from an agent — so injecting the session an operator
already holds is the difference between being able to drive the tool and not.

**Session namespacing.** Within one workspace the implicit session lookup returns the
most-recently-used tab, which is right for a single agent and actively wrong for several
workers in one process: they would silently drive each other's page. `sessionKey` (or
`FBA_SESSION_KEY`) namespaces the lookup, so each worker gets its own tab while still
sharing the warm browser and the cookie jar.

**Request blocking.** Images, media and fonts are aborted by default, along with a list of
analytics/ads hosts. Documents and XHR/fetch are *never* blocked — the app needs its own
data. On heavy pages this roughly halves load time, and an agent never looks at a pixel of
what was dropped.

---

## L1 — The page runtime

The classic mistake is one CDP round trip per query: `page.$$eval` per selector, a separate
call for each attribute. A hundred of those is a few hundred milliseconds of pure latency,
repeated every step.

Instead a single self-contained script is injected via `addInitScript` (so it exists before
any page script runs) and exposes `window.__fba`. One `page.evaluate` returns the entire
observation.

**Snapshot.** One `TreeWalker` pass over the DOM produces a *tree* of interactive and
structurally meaningful nodes: role (normalised onto a small closed vocabulary), accessible
name, value, state flags, and a ref. Refs are written back onto the element as `data-fba`,
which makes them stable across re-snapshots and React re-renders — that stability is what
makes diffing possible.

Four compressions do the heavy lifting on token count:

1. **Viewport-first scoping** — off-screen nodes are dropped, but structural ancestors are
   kept so the tree still reads as a page.
2. **Overlay scoping** — when a modal is open, the tree is scoped to the modal. The rest of
   the page is one note, not 200 lines.
3. **Collapsed containers** — a collapsed accordion or an unselected tab panel is emitted as
   a single line with a child count, not expanded. Deep config UIs are mostly collapsed, so
   this is where the biggest savings come from.
4. **Repeat-pattern compression** — a table row is one line (`A-1 | Ada | 12.00 €`), and a long
   run is cut by what it costs, not by how many entries it has: up to 40 lines are shown,
   beyond that the start, the last entry and `… 261 more like these`. A filter is applied
   before that cut and to the whole page.

**Frames and shadow roots.** The runtime runs in every frame, whatever its origin. The Node
side asks each visible frame for its own view and hangs it under the iframe's node, with the
frame's prefix on every ref (`f1e12`). A frame that loads another document gets a new prefix,
so an old ref can never hit a new element. Open shadow roots are walked as part of the page.

**Settle detection.** `waitForTimeout(2000)` sprinkled through a script is the most common
hidden time sink. The runtime instead tracks DOM mutations (one `MutationObserver`) and
in-flight requests (patched `fetch`/`XHR` plus a `PerformanceObserver`). Crucially the wait
resolves **in-page**, so it costs one round trip rather than a polling loop.

**The to-do list comes first.** Silence is only evidence that a page is done. The runtime runs
before the page's own scripts, so it can wrap what they schedule work with and look it up:
`setTimeout`, `requestAnimationFrame`, `requestIdleCallback`, messages a page sends itself (how
React asks for the next slice of a render), response bodies and streams being read, IndexedDB,
`scheduler.postTask`, view transitions, sockets and workers. `nothingPending` is true when the
document is complete, nothing on that list is due within the quiet window, and no answer is in
that has not been shown. Two looks, one task apart, with no activity in between settle the page
at once, without a frame or a timer: 1 to 5 ms instead of the 50 ms of a quiet window.

It is only ever a shortcut. A click that has changed nothing, a page that is leaving (the
Navigation API says so before the browser has asked for the new document), an observer that has
yet to be told what is on screen, a runtime injected after the page had started: whatever cannot
be accounted for falls back to the windows below. The Node side adds requests the page cannot
see, such as an `import()`, and has the page look again when they are in. After typing, the
closing look also waits for timers the page set while it handled the text, which is how a search
box waits for the typing to stop.

**The quiet windows.** The rule is **DOM quiet is necessary; network quiet is sufficient but not necessary.**

Requiring both — the original design — is wrong for any app that polls: a React Query
refetch interval, a session heartbeat, an analytics beacon, a dev-server HMR channel. None
of those ever leave a 300 ms gap, so every action burned the entire timeout. Measured
against a real Next.js admin console: **3.3 s per settle, 96 % of wall-clock**, on a page
that was visibly done in ~150 ms.

So when the DOM has been still for a longer confidence window (2.5× `domQuietMs`, floor
500 ms, clamped to 40 % of the budget) while traffic continues, the runtime settles anyway
and reports `dom-stable`. This cannot fire prematurely, and that is exactly why it is safe:
**a request that matters mutates the DOM when it lands**, which resets the quiet clock and
makes us wait again. Only traffic that changes nothing an agent can perceive takes this
path. Measured on a 120 ms-interval poller: 515 ms instead of the full 5 s timeout.

The Node side sees requests the in-page patch cannot (the document, subresources predating
injection), so it keeps its own counter — but it abandons the wait the moment the page
reports `dom-stable`, or it would reintroduce the very stall the rule removes. That counter
comes from Playwright's `request`/`requestfinished` events, so it is free — no round trip.

Two refinements keep that rule both quick and honest. A GET that recurs on an even beat is
recognised as a poller after a few repetitions and no longer counts as traffic, so a polling
page settles as fast as a quiet one; the same request off the beat, which is what a click
causes, still counts. And a write (`POST`, `PUT`, `PATCH`, `DELETE`) in flight is never taken
for background noise during its first 3 s, however still the page is.

A third keeps short waits short: once the last response has arrived *and* the DOM has changed
after it, the page has shown its answer, and the network window is not sat out as well.

**find().** A ranked in-page search by role/name/text/label/placeholder/testId. This is the
backbone of self-healing: a stale ref never fails a step if the element is still findable.

---

## L2 — Action programs

The round-trip killer. Rather than `click` → observe → `type` → observe → `click`, the model
emits one guarded program:

```json
[ {"do":"selectTab","path":["Settings","Advanced"]},
  {"do":"type","target":{"label":"SMTP host"},"text":"smtp.acme.io","clear":true},
  {"do":"check","target":{"label":"Use TLS"},"checked":true},
  {"do":"click","target":{"role":"button","name":"Save"}},
  {"do":"assert","text":"Saved"} ]
```

Executed deterministically, returning one diff. Control returns to the model only on
divergence — which is what `assert` steps are for.

**Self-healing resolution.** Targets are over-specified on purpose. The resolver walks
`ref → testId → css → role+name → label → placeholder → text → name`, reports which
strategy won and whether it healed. Ambiguity is an error that *lists the top candidates*,
so disambiguation costs one round trip instead of a guess.

**Moving pages.** A step waits up to 5 s for a target that has not rendered yet
(`waitFor` waits for its whole timeout). It then acts on the resolved node itself: if a
re-render replaces that node before anything was done to it, the target is resolved again
instead of the step waiting out its timeout on a dead selector. A bare `ref` is only
recovered when a whole-page snapshot shows that its role and name identified one control.
Waiting is event-driven: the page reports its next DOM change, and only then is the target
looked for again.

**Input is delivered once.** A step is repeated only while nothing has reached the page. Once a
click, key press or appended text has been delivered, neither a lost page context nor
`onFailure: 'retry'` sends it again: a second click on "Pay" is a second payment, and after a
page change it may hit the next page's "Next". (`eval` is the exception, its code is the
caller's own.) For the same reason a click does not wait for the page load it starts. The
program waits for it between steps, for as long as its budget lasts, and never runs the next
step against the page that is about to go away. If the server has still not answered at the
end, the observation says so instead of describing the old page.

**Something in the way.** A click that is held up asks what covers the element. A layer that
offers something to press (a cookie banner, a dialog) stays until someone answers it, so the
step fails after about half a second with the layer's text and its buttons. A layer without controls is
a spinner or a transition and is waited for. Nothing is clicked away unasked.

**Secrets.** Text typed into a password or one-time-code field is not repeated in step reports
and is stored in a recorded skill as a parameter, never as the value.

**Step budget.** With `onFailure: 'stop'` a step may use whatever the program has left, up
to the per-action timeout. With `continue` or `retry` each step gets a share of at least
5 s, so one dead step cannot starve the rest.

**Going out at once.** Playwright watches an element for two frames before it clicks, about
30 ms. The runtime can often vouch for it in one look (`aim`): enabled, in view, uncovered, no
animation that could move it, no frame loop, no scrolling. Then the press goes straight to its
coordinates. A capture listener that was there before any listener of the page watches where it
lands. If something has slipped under the pointer, the whole press is swallowed and the careful way
follows, so nothing is ever pressed by mistake or twice. Fields, native selects and
checkboxes take the same route; iframes, modifiers and everything unusual go through Playwright.

**Dragging.** `dragTo` jumps from one point to the other, which most drag libraries do not take for
a drag. The step moves 15 px first, looks where the target is after the pick-up, goes there in
eight moves and rests before it lets go. If the page shows no trace of it, the press is repeated once
and held for 350 ms, for boards that want a long press; never for native drag and drop or a canvas.
With `place` the order in the DOM is checked. Lists that swap by index put an item on the far side of
its neighbour, and the same drag once more puts it on the right one.

**Inter-step settling.** Where the page cannot prove that it is done, short windows apply between
steps (50 ms quiet, 1.5 s cap), the full budget only after the last one. They can be this short because they are not what finds the
next target, every step waits for its own. A closing `waitFor` or `assert` that held replaces
the full settle too: the program has seen the outcome it was written for. `goto` inside a
program does not settle at all, the next step does the waiting. `waitFor` and `assert` count
only visible text.

**Bulk form fill.** `browser_form` matches human field names against the live control pool
(and the code index), picks the action from the *control's role* rather than the value's
type, skips fields already at the requested value, and runs everything as one program. A
30-field configuration page becomes one call. Only controls that hold a value are matched,
never tabs, buttons or links, and fields that are still loading are waited for.

---

## L3 — Knowledge: code index and skill cache

### Code index — the differentiator

The workspace is scanned (via `git ls-files`, an order of magnitude faster than a JS walk)
and mined with regexes rather than a parser — framework-agnostic, and fast enough to rebuild
a 2000-file repo in well under a second. It extracts:

- **Routes** from Next.js (app + pages), SvelteKit, Nuxt, Astro, Remix, React Router, Vue
  Router, Angular, Django, Rails, Flask/FastAPI.
- **Selectors** — `data-testid`/`data-cy`/`id`/`aria-label`/`placeholder` literals, plus
  `getByTestId(...)`/`getByRole(...)` from the existing test suite, which is a goldmine of
  known-good selectors.
- **Nav/tab groups** — declarative arrays like
  `[{ id:'general', label:'General' }, { id:'advanced', label:'Advanced' }]`, which describe
  exactly the tab structures agents otherwise have to discover by clicking.
- **Config fields** from zod/yup/JSON Schema/TS `*Config` interfaces, with enum values.
- **Base URL** inferred from dev scripts, vite/next config, `.env`, docker-compose.

The payoff: `browser_open {route: "settings/advanced"}` is a **deep link**. Reaching a
third-level config tab drops from three navigations and three snapshots to one navigation
and one snapshot. And `browser_find {query:"SMTP port"}` answers from the index — with the
source location — without touching the page.

### Site memory — learning without source code

The code index has a hard boundary: it only helps for applications whose source is
in the workspace. Site memory covers everything else, and it is built from
*browsing* rather than from reading.

It is written as a side effect of `observe()` — the one place a fresh, structured
view of the page already exists. Folding it into a per-origin record costs no
browser work, no navigation and no model call, which is the only way a learning
layer stays switched on by default. It accumulates:

- **pages**, with volatile URL segments generalised (`/users/17` → `/users/:id`)
  and the tab paths observed on each,
- **controls**, each tagged with the page *and tab path* it lives under — the tab
  path is recomputed per node, not taken from the page's currently open tab, so a
  control found in a closed panel is remembered where it actually is,
- **navigation edges**, recorded by the executor because it is the only layer that
  knows *what was activated* to cause a navigation,
- **API endpoints** the page called,
- **settle timings**.

Storage is one JSON file per origin, buffered and flushed with a read-merge-write
under an atomic rename. Concurrent agents converge rather than clobber. There is
deliberately no lock: a lost update costs a little relearning, never correctness,
and locking would serialise agents that have no other reason to wait on each other.

**The adaptive settle budget** is where this turns into wall-clock. Navigation and
interaction settles are kept in *separate* distributions — a page load and a tab
click are different events, and one median over both is simultaneously too loose
for the fast one and too tight for the slow one. Below five samples per kind the
budget stays silent, because a guess from two samples is worse than the default.

Measured on the fixture, identical workload, the only variable being where the
settle windows come from:

| | median settle |
| --- | --- |
| memory off (generic 300/200 default) | 228 ms |
| memory on, learning during the run | 128 ms, switching at the 6th sample |
| memory on, primed | 128 ms |

### When convention fails: configured route registries

The built-in extractors encode twelve frameworks' conventions, which is worth exactly
nothing to an application that has its own. A legacy monolith typically keeps its entire
navigation in one hand-maintained array — `'page' => …, 'sub' => …, 'aclKey' => …` — and
against such a repo the index finds zero routes, which takes the headline feature with it.

Rather than growing a thirteenth special case, `routeRegistry` in `.fbarc.json` names the
file, a URL template and a field mapping. A single generic scanner reads `key => value`
records out of PHP, JS or JSON literals (skipping strings and comments, so a `]` inside a
label cannot desynchronise it), and the template renders each record into a deep link.
Query segments whose placeholder is empty are dropped rather than emitted as `&sub=`,
because a trailing empty parameter changes which page a real application serves.

A declared `aclField` rides along on the route. That converts the most confusing failure
mode an agent meets — a page that loads but renders nothing — from a guessing game into a
stated fact: the injected session lacks this permission.

### The return path: screen to source

Finding "Print delivery note" in a translation catalogue answers half the question. The
other half — *which template renders it* — was left to the caller to grep out by hand.

So catalogue extraction runs a second pass over the source, collecting every
`trans('key')` / `translate('key')` / `{{ 'key'|trans }}` call site and attaching it to the
entry. The permissive call patterns are made safe by intersecting with keys a catalogue
actually defines, so unrelated `t('some string')` calls cannot pollute the index. Server
template extensions (`.php`, `.twig`, `.erb`, `.hbs`, `.ejs`) are scanned for exactly this
reason: without them a server-rendered app's entire `templates/` tree is invisible, which
is most of its UI.

### Skill cache — compiled trajectories

Once a flow succeeds, its action program is stored under `(origin, name)`. Replaying is pure
execution: **zero model calls**. Every `assert` or `waitFor` recorded in the skill doubles as a verifier,
so a changed UI fails fast and honestly, and the caller falls back to model-driven navigation
and re-records. Recurring flows go from minutes to seconds.

What is stored has to mean the same thing on another day. A bare `ref` is replaced by the role
and name it stood for, or the program is not recorded. The page the program started on is kept
and opened first when a replay starts from an empty tab, so a known flow is one call from cold.
`browser_open` names the skills known for the site it opened.

---

## L4 — MCP surface

Tool definitions occupy the model's context on *every* call, so the surface is itself a
latency cost. Eleven coarse tools, short descriptions, tight schemas — no fine-grained
`click`/`type`/`press` tools, because those are steps inside `browser_act`.

Steps are *validated* against a strict union of all 27 kinds but *advertised* as one flat
object with a line of grammar. The union repeated the target schema some twenty times, in two
tools. Advertising it flat halved the whole surface, from about 6,000 to 2,900 tokens per turn;
a malformed step is still rejected with a message that names it.

A program that ran as written is reported in one line. Failed, skipped and healed steps, and
steps whose detail is an answer (`eval`, `download`), keep their own.

**Smart-lazy vision.** `browser_screenshot` exists but is an escape hatch, not a habit:
every default minimizes cost (JPEG q60, viewport clip, animations disabled, full-page
height-capped at 4000px; an element clip is ~1KB), and the trigger is inverted — the
*snapshot* detects canvas-heavy viewports and notes "browser_screenshot + clickAt {x,y}
is the way in", so vision is suggested exactly when text perception fails and never
otherwise. Image coordinates map 1:1 onto the `clickAt` step.

**Runtime network control.** `browser_net` exposes the agent-shaped half of Playwright's
network API — mock an endpoint (develop against an API that does not exist yet, force a
500), block a pattern, inject auth headers instead of driving a login UI, go offline,
list recent traffic. One catch-all route consulting rule tables keeps add/remove
trivially correct; documents are never mocked or blocked, so the page itself always
loads. HAR replay, websocket routing and video/trace recording are deliberately out of
scope — test-suite machinery whose schemas would tax every model turn.

Results are compact indented text rather than JSON (braces and quotes are pure overhead) and
default to a **diff**:

```
@ tab Settings > General -> Settings > Advanced
~ e12 text "SMTP host" "" -> "smtp.acme.io"
~ e30 btn "Save" [disabled -> enabled]
```

Errors carry a code and a recovery hint, because an error that explains what to try next
costs one round trip while an opaque one costs several.

---

## Where the time actually goes now

| Operation | Before (generic driver) | Here |
| --- | --- | --- |
| Reach a 3rd-level config tab | 3 navigations + 3 snapshots + 3 model calls | 1 deep link + 1 snapshot + 1 model call |
| Observe a heavy settings page | full a11y tree, 20–50k tokens | scoped + compressed tree, ~1–2k tokens |
| Fill a 30-field form | ~30 model calls | 1 `browser_form` call |
| Repeat a known flow | full model-driven run | skill replay, 0 model calls |
| Wait after an action | fixed 2 s sleeps | none once the page has nothing left to do, 1–5 ms to find out |
| First browser call | 1–8 s cold launch | warm pool, ~0.4 s |
| Revisiting a site with no source | blind, re-explored every time | answered from memory; 44 % less waiting per settle |
