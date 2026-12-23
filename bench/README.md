# How the numbers in the README were measured

Everything in the comparison charts was measured on one machine, one tool after another: the scripted
flow on 2026-12-23, the runs with a model on 2026-12-22, before the change that made the scripted flow
faster. Both with the same Chrome for Testing (159) in headless mode. Raw results: [`results.json`](results.json).

## The flow

The tasks, the test site and the pass rules are not ours. They come from
[BeLazy167/browser-benchmark](https://github.com/BeLazy167/browser-benchmark) (commit `627349f`): read a
price, follow two links, fill a form, wait for late content, copy a code out of a dialog, take a
screenshot, read a token from an iframe and one from a shadow root. The site makes new values for every
run and records what reached it, so a pass means the work was done.

| Row | What it is |
| --- | --- |
| **fba, one step per call** | The neutral flow: open, look, click, look. The same actions every other tool gets. |
| **fba, steps bundled** | The same flow; steps up to the next look travel in one `browser_act`. |
| **fba, known workflow** | Our own flow: one program per task that ends in `read`. For an agent that already knows the pages. Not comparable with the neutral rows one to one, and marked as such. |
| everything else | The benchmark's own adapters, unchanged, with the newest version of each tool. |

`run.py` replaces the benchmark's `bench.py`, which needs systemd and hyperfine. It does the same: checked
runs first, then timed runs with the session already open, median reported.

- **Seconds**: wall time of one complete flow, tool already running. About 0.7 s of it is the site's own
  delay in the *wait* task.
- **Bytes**: all text the tool printed during one flow, which is what lands in the model's context.
- **Tool definitions**: what an MCP server puts into the context before the first action.

## With a model

Scripts say nothing about how well a model gets along with a tool, so the same tasks were given to a
model as well. See *With a model* in [`results.json`](results.json) and the method notes there.

## Limits

One machine, one small and friendly site, no login walls, no bot detection. Tools that wait less after an
action may be less reliable elsewhere; this site does not test that.

## Run it again

```bash
git clone https://github.com/BeLazy167/browser-benchmark /tmp/browser-benchmark
npm run build
export BENCH_DIR=/tmp/browser-benchmark BENCH_CHROME_BIN=/path/to/chrome
python3 bench/run.py fba-step    bench/fba.py       step    3 8 3
python3 bench/run.py fba-bundled bench/fba.py       program 3 8 3
python3 bench/run.py fba-known   bench/fba_known.py known   3 8 3
node bench/charts.mjs            # redraws docs/assets from bench/results.json
```
