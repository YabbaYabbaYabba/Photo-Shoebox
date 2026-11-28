"""Tiny localhost image server, so thumbnails load natively in the page
(lazy, parallel, cached) instead of going through the JS bridge."""
from __future__ import annotations

import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from . import engine


def handle(handler: BaseHTTPRequestHandler, thumbs: engine.ThumbCache, token: str | None) -> bool:
    """Serve /thumb?p=… and /full?p=… . Returns False if the path isn't an image route."""
    u = urlparse(handler.path)
    if u.path not in ("/thumb", "/full"):
        return False
    q = parse_qs(u.query)
    if token is not None and q.get("t", [""])[0] != token:
        handler.send_error(403)
        return True
    path = q.get("p", [""])[0]
    try:
        data = thumbs.get(path) if u.path == "/thumb" else engine.image_jpeg(path, 2400, 88)
    except Exception:  # noqa: BLE001
        handler.send_error(404)
        return True
    handler.send_response(200)
    handler.send_header("Content-Type", "image/jpeg")
    handler.send_header("Content-Length", str(len(data)))
    handler.send_header("Cache-Control", "max-age=3600")
    handler.end_headers()
    handler.wfile.write(data)
    return True


class ImageServer:
    def __init__(self, thumbs: engine.ThumbCache):
        self.token = secrets.token_urlsafe(16)
        token = self.token

        class H(BaseHTTPRequestHandler):
            def do_GET(self):
                if not handle(self, thumbs, token):
                    self.send_error(404)

            def log_message(self, *a):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.httpd.daemon_threads = True
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.httpd.server_address[1]}"
