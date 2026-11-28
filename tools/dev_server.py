"""Serve the UI in a normal browser for development and screenshots.

    python tools/dev_server.py [port]      ->  http://localhost:8765/?dev

Set SHOEBOX_DATA to use a separate library (e.g. demo data)."""
import json
import os
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from photoshoebox import images  # noqa: E402
from photoshoebox.app import Api, resource  # noqa: E402

api = Api()
UI = resource("ui")


class H(SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=UI, **k)

    def log_message(self, *a):
        pass

    def do_GET(self):
        if not images.handle(self, api._thumbs, None):
            super().do_GET()

    def do_POST(self):
        name = self.path.split("/api/", 1)[-1]
        args = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or "[]")
        if name.startswith("_") or not hasattr(api, name) or name in ("pick_folder", "import_csv", "image_base", "export_dupes", "open_file"):
            res, code = ({"base": "", "token": ""}, 200) if name == "image_base" else ({"error": "not available in dev server"}, 404)
        else:
            res, code = getattr(api, name)(*args), 200
        body = json.dumps(res).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    print(f"http://localhost:{port}/?dev")
    ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
