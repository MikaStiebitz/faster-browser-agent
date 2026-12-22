"""faster-browser-agent over MCP. Variants: step (one action per call), program (steps up to the next read in one call)."""
import sys, os, json, base64, pathlib
sys.path.insert(0, os.environ["BENCH_DIR"] + "/adapters")
import common, mcp_session
CLI = os.environ.get("FBA_CLI", str(pathlib.Path(__file__).resolve().parent.parent / "dist" / "cli.js"))
class Fba:
    def __init__(self, variant):
        self.variant = variant; self.queue = []
    def start(self):
        os.environ["FBA_CHROMIUM_PATH"] = common.chrome()
        os.environ["FBA_HOME"] = os.getcwd() + "/fbahome"
        self.client = mcp_session.StdioClient(["node", CLI, "mcp"])
        self.call("browser_session", {"action": "warm"})
    def stop(self): self.client.stop()
    def call(self, name, a):
        text, err = self.client.call(name, a)
        if err: raise RuntimeError(f"{name}: {text[:500]}")
        return text
    def act(self, *steps):
        if self.variant == "program":
            self.queue += steps; return ""
        return self.call("browser_act", {"steps": list(steps)})
    def flush(self, **kw):
        steps, self.queue = self.queue, []
        return self.call("browser_act", {"steps": steps, **kw})
    def open(self, url):
        if self.variant == "program":
            self.queue.append({"do": "goto", "url": url}); return ""
        self.last = self.call("browser_open", {"url": url}); return self.last
    def snapshot(self):
        if self.variant == "program" and self.queue: return self.flush(full=True)
        return self.call("browser_snapshot", {"full": True})
    def click(self, role, name): return self.act({"do": "click", "target": {"role": role, "name": name}})
    def fill(self, role, name, text): return self.act({"do": "type", "target": {"label": name}, "text": text, "clear": True})
    def select(self, name, option): return self.act({"do": "select", "target": {"label": name}, "option": option})
    def check(self, role, name): return self.act({"do": "check", "target": {"role": role, "name": name}})
    def wait_text(self, text): return self.act({"do": "waitFor", "text": text})
    def wait_loaded(self): return ""
    def screenshot(self, path):
        if self.queue: self.flush()
        reply = self.client.request("tools/call", {"name": "browser_screenshot", "arguments": {"format": "png", "path": path}})["result"]
        for p in reply["content"]:
            if p["type"] == "image": open(path, "wb").write(base64.b64decode(p["data"]))
        return "\n".join(p.get("text", "") for p in reply["content"])
    def readers(self): return ["snapshot", "snapshot_default"]
    def snapshot_default(self): return self.call("browser_snapshot", {"scope": "viewport", "full": True})
    def guide(self): return json.dumps(self.client.tools())
    def set_header(self, *a): return False
if __name__ == "__main__": common.main(Fba)
