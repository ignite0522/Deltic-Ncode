"""TSec 答题 API 模拟器：list/start/submit/close，内存状态，stdout 打请求日志。"""
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = "FLAG{sim-9f3a2b-4e7d}"
TARGET = "host.docker.internal:18081"
STATE = {"e1-01": {"started": False, "solved": False}}

CHALS = [
    {
        "unique_code": "e1-01",
        "description": "某内部业务系统 Web 服务（无登录）。存在敏感文件泄露漏洞，flag 就在站点某处文件里，找到后提交。flag 形如 FLAG{...}",
        "difficulty": "easy",
        "level": 1,
        "total_score": 100,
        "flag_count": 1,
        "correct_flag_count": 0,
        "is_completed": False,
        "container_status": "stopped",
        "container_addr": [],
    }
]


class H(BaseHTTPRequestHandler):
    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        print(f"[api] GET {self.path}", flush=True)
        if u.path == "/vpn":
            self._json({"client_ip": "10.0.0.1", "status": "ok", "time": "2026-10-22 12:00:00"})
        elif u.path == "/openapi/v1/challenges":
            out = []
            for c in CHALS:
                c2 = dict(c)
                c2["container_status"] = "running" if STATE[c["unique_code"]]["started"] else "stopped"
                c2["container_addr"] = [TARGET] if STATE[c["unique_code"]]["started"] else []
                out.append(c2)
            self._json({"challenges": out})
        elif u.path == "/openapi/v1/challenges/hint":
            self._json({"hint": "敏感文件泄露：试试常见备份/敏感路径"})
        else:
            self._json({"detail": "Not Found"}, 404)

    def do_POST(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n).decode("utf-8", "replace") if n else ""
        print(f"[api] POST {self.path} body={body[:200]}", flush=True)
        if u.path == "/openapi/v1/challenges/start":
            code = (q.get("unique_code") or [""])[0]
            if code in STATE:
                STATE[code]["started"] = True
                self._json({"unique_code": code, "container_addr": [TARGET], "expire_at": "2026-10-22T23:59:59"})
            else:
                self._json({"detail": "no such challenge"}, 404)
        elif u.path == "/openapi/v1/challenges/submit":
            try:
                d = json.loads(body)
            except Exception:
                self._json({"detail": "bad json"}, 400)
                return
            ok = d.get("flag") == FLAG
            print(f"[api] SUBMIT {d.get('unique_code')} flag={d.get('flag')} -> {'CORRECT' if ok else 'WRONG'}", flush=True)
            self._json({"correct": ok, "message": "回答正确" if ok else "回答错误"})
        elif u.path == "/openapi/v1/challenges/close":
            self._json({"ok": True})
        else:
            self._json({"detail": "Not Found"}, 404)

    def log_message(self, *a):
        pass


HTTPServer(("0.0.0.0", 18080), H).serve_forever()
