"""faster-browser-agent when the workflow is known: one browser_act program per task, answers through `read`.
Same site, same checks (check.py); only the flow differs from common.py, so this row is not the neutral flow."""
import re
import fba
from fba import common
O = common.ORDER
def go(d, *steps): return d.program(list(steps))
def val(text, name):
    m = re.search(rf'^{name} = "(.*)"$', text, re.M); return m.group(1) if m else None
def click(role, name): return {"do": "click", "target": {"role": role, "name": name}}
def fill(label, text): return {"do": "type", "target": {"label": label}, "text": text, "clear": True}
def read(pattern, name): return {"do": "read", "pattern": pattern, "as": name}
def t_read(d, b, out, a):
    a["read_price"] = val(go(d, {"do": "goto", "url": b + "/"}, read(r"Bracket[^$]*(\$\d+\.\d\d)", "price")), "price")
def t_nav(d, b, out, a):
    a["navigate_release"] = val(go(d, {"do": "goto", "url": b + "/"}, click("link", "Docs"), click("link", "Changelog"), read(r"Latest release\D*(v[\d.]+\d)", "release")), "release")
def t_form(d, b, out, a):
    a["form_order"] = val(go(d, {"do": "goto", "url": b + "/order"}, fill("Full name", O["name"]), fill("Email", O["email"]),
        {"do": "select", "target": {"label": "Size"}, "option": O["size"]}, {"do": "check", "target": {"role": "checkbox", "name": "Gift wrap"}},
        {"do": "check", "target": {"role": "radio", "name": O["shipping"]}}, click("button", "Place order"), read(r"Order (#\d+) confirmed", "order")), "order")
def t_wait(d, b, out, a):
    a["wait_last_item"] = val(go(d, {"do": "goto", "url": b + "/inventory"}, click("button", "Load more"), {"do": "waitFor", "text": "Loaded 5 more"},
        read(r"(Item [A-Z]{6})(?![\s\S]*Item [A-Z]{6})", "last")), "last")
def t_dialog(d, b, out, a):
    r = go(d, {"do": "goto", "url": b + "/account"}, click("button", "Show recovery code"), read(r"recovery code is\s*([A-Z]{6})", "code"), click("button", "Close"),
        fill("Confirmation code", "{{code}}"), click("button", "Confirm"), read(r"Code (accepted|not accepted|rejected)", "result"))
    a["dialog_code"] = val(r, "code"); a["dialog_result"] = "accepted" if val(r, "result") == "accepted" else "not accepted"
def t_embed(d, b, out, a):
    r = go(d, {"do": "goto", "url": b + "/embed"}, read(r"Frame token\W*([A-Z]{8})", "frame"), read(r"Shadow token\W*([A-Z]{8})", "shadow"))
    a["embed_frame"] = val(r, "frame"); a["embed_shadow"] = val(r, "shadow")
common.TASKS = {"read": t_read, "navigate": t_nav, "form": t_form, "wait": t_wait, "dialog": t_dialog, "screenshot": common.task_screenshot, "embed": t_embed}
class Known(fba.Fba):
    def program(self, steps): return self.call("browser_act", {"steps": steps})
if __name__ == "__main__": common.main(Known)
