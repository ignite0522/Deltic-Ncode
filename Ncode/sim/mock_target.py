"""模拟靶标：无登录 Web 服务，flag 在 /flag.txt（dirscan 可发现）。"""
from http.server import BaseHTTPRequestHandler, HTTPServer

FLAG = "FLAG{sim-9f3a2b-4e7d}"

PAGE = """<!doctype html><html><head><title>内部业务系统</title></head><body>
<h1>内部业务系统 v2.3.1</h1>
<p>欢迎。本系统为内网部署，请勿外传。</p>
<ul><li><a href="/about">关于我们</a></li><li><a href="/status">系统状态</a></li></ul>
<!-- TODO: 上线前移除调试接口 -->
</body></html>"""

ABOUT = "<html><body><h1>关于我们</h1><p>内部运维组维护。</p></body></html>"
STATUS = "<html><body><h1>系统状态</h1><pre>OK, uptime 3d</pre></body></html>"


class H(BaseHTTPRequestHandler):
    def _send(self, text, code=200, ctype="text/html; charset=utf-8"):
        body = text.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        p = self.path.split("?")[0]
        print(f"[target] GET {p}", flush=True)
        if p == "/":
            self._send(PAGE)
        elif p == "/about":
            self._send(ABOUT)
        elif p == "/status":
            self._send(STATUS)
        elif p == "/robots.txt":
            self._send("User-agent: *\nDisallow: /", ctype="text/plain")
        elif p == "/flag.txt":
            self._send(FLAG, ctype="text/plain")
        else:
            self._send("<html><body><h1>404 Not Found</h1></body></html>", 404)

    def log_message(self, *a):
        pass


HTTPServer(("0.0.0.0", 18081), H).serve_forever()
