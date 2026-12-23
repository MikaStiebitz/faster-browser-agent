"""Light runner for browser-benchmark: like its bench.py, without systemd and hyperfine. run.py <label> <adapter.py> <variant> [checked=3] [timed=8] [cold=3]"""
import sys, os, json, time, subprocess, statistics, urllib.request, pathlib
BENCH = os.environ["BENCH_DIR"]
sys.path.insert(0, BENCH)
import check as C
label, adapter, variant = sys.argv[1:4]
checked, timed, cold = (int(x) for x in (sys.argv[4:7] + ["3", "8", "3"][len(sys.argv) - 4:]))
port = int(os.environ.get("PORT", "8931")); base = f"http://127.0.0.1:{port}"
out = pathlib.Path(f"out/{label}"); out = out.resolve(); out.mkdir(parents=True, exist_ok=True)
def http(u, post=False): return json.load(urllib.request.urlopen(urllib.request.Request(base + u, method="POST" if post else "GET")))
def sh(verb, timeout=240):
    t = time.perf_counter()
    r = subprocess.run([sys.executable, adapter, verb, variant, "--base", base, "--out", str(out)], capture_output=True, text=True, timeout=timeout)
    if r.returncode: print(verb, "rc", r.returncode, r.stderr[-400:], file=sys.stderr)
    return time.perf_counter() - t, r
srv = subprocess.Popen([sys.executable, BENCH + "/server.py", *os.environ.get("SRVARGS", f"--port {port}").split()], stdout=subprocess.DEVNULL, stderr=open(out / "server.log", "w"))
time.sleep(1)
res = {"label": label, "variant": variant}
try:
    sh("start")
    passes = []; bytes_ = []; calls = []; steps = []
    for _ in range(checked):
        exp = http("/__run/new", True); sh("flow"); log = http("/__run/log")
        a = json.load(open(out / "answers.json")); s = json.load(open(out / "steps.json"))
        r = C.check(exp, log, a); passes.append({k: v for k, v in r.items() if k[0] != "_"}); bytes_.append(sum(x["bytes"] for x in s)); steps = s
        res["notes"] = r["_notes"]; res["errors"] = a["errors"]; res["answers"] = {k: v for k, v in a.items() if k != "errors"}
    res["tasks"] = {k: sum(p[k] for p in passes) for k in passes[0]}
    res["bytes"] = statistics.median(bytes_)
    res["task_ms"] = {}
    for x in steps: res["task_ms"][x["task"]] = round(res["task_ms"].get(x["task"], 0) + x["ms"])
    res["steps"] = steps
    http("/__run/new", True)
    ts = [sh("flow")[0] for _ in range(timed)]
    res["warm"] = [round(t, 3) for t in ts]; res["warm_median"] = round(statistics.median(ts), 3)
    _, r = sh("sizes"); res["sizes"] = json.load(open(out / "sizes.json")) if (out / "sizes.json").exists() else r.stderr[-300:]
    sh("stop")
    cs = []
    for _ in range(cold):
        cs.append(sh("start")[0] + sh("flow")[0] + sh("stop")[0])
    if cs: res["cold"] = [round(t, 3) for t in cs]; res["cold_median"] = round(statistics.median(cs), 3)
finally:
    try: sh("stop", 40)
    except Exception: pass
    srv.terminate()
json.dump(res, open(out / "result.json", "w"), indent=1)
print(json.dumps({k: v for k, v in res.items() if k != "steps"}, indent=None))
