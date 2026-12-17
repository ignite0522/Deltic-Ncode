"""精确审计：词边界匹配 TSec/题号，输出上下文行。"""
import json
import os
import re

CTX = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "docker", "_context")
chals = json.load(open(r"//wsl.localhost/kali-linux/ncode-clean-20261020-linux/chals.json", encoding="utf-8"))
codes = [c["unique_code"] for c in chals]
word_code_res = [(c, re.compile(r"(?<![\w-])" + re.escape(c) + r"(?![\w-])")) for c in codes]
tsec_res = re.compile(r"(?i)(?<![\w-])tsec(?:bench)?(?![\w-])")

for root, dirs, files in os.walk(CTX):
    for f in files:
        p = os.path.join(root, f)
        rel = os.path.relpath(p, CTX)
        if rel == "pi":
            continue
        try:
            text = open(p, "rb").read().decode("utf-8", "ignore")
        except Exception:
            continue
        tsec_lines = [ln.strip()[:100] for ln in text.splitlines() if tsec_res.search(ln)]
        code_hits = [(c, [ln.strip()[:80] for ln in text.splitlines() if r.search(ln)][:2]) for c, r in word_code_res if r.search(text)]
        if tsec_lines or code_hits:
            print("==", rel)
            for ln in tsec_lines[:3]:
                print("  TSEC:", ln)
            for c, lns in code_hits[:3]:
                print("  CODE", c + ":", lns)
