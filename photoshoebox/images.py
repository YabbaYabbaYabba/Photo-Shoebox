"""Tiny localhost image server, so thumbnails load natively in the page
(lazy, parallel, cached) instead of going through the JS bridge."""
from __future__ import annotations

import os
import re
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from . import engine


VIDEO_TYPES = {".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/mp4",  # Chromium plays H.264 .mov as mp4
               ".3gp": "video/3gpp", ".mkv": "video/webm", ".webm": "video/webm", ".avi": "video/x-msvideo",
               ".wmv": "video/x-ms-wmv", ".mts": "video/mp2t"}


def _send_video(handler: BaseHTTPRequestHandler, path: str):
    """Stream a video with HTTP Range support, so the player can seek without
    reading the whole file from the NAS first."""
    ext = os.path.splitext(path)[1].lower()
    if ext not in engine.VIDEO_EXTS or not os.path.isfile(path):
        handler.send_error(404)
        return
    size = os.path.getsize(path)
    start, end = 0, size - 1
    rng = handler.headers.get("Range", "")
    m = re.match(r"bytes=(\d*)-(\d*)$", rng.strip())
    if m and (m.group(1) or m.group(2)):
        if m.group(1):
            start = int(m.group(1))
            end = min(int(m.group(2)), size - 1) if m.group(2) else size - 1
        else:  # last N bytes
            start = max(0, size - int(m.group(2)))
        if start > end or start >= size:
            handler.send_response(416)
            handler.send_header("Content-Range", f"bytes */{size}")
            handler.end_headers()
            return
        handler.send_response(206)
        handler.send_header("Content-Range", f"bytes {start}-{end}/{size}")
    else:
        handler.send_response(200)
    handler.send_header("Content-Type", VIDEO_TYPES.get(ext, "application/octet-stream"))
    handler.send_header("Accept-Ranges", "bytes")
    handler.send_header("Content-Length", str(end - start + 1))
    handler.end_headers()
    left = end - start + 1
    try:
        with open(path, "rb") as f:
            f.seek(start)
            while left > 0:
                chunk = f.read(min(1 << 20, left))
                if not chunk:
                    break
                handler.wfile.write(chunk)
                left -= len(chunk)
    except (ConnectionError, OSError):
        pass  # the player cancels requests while seeking - that's normal


def handle(handler: BaseHTTPRequestHandler, thumbs: engine.ThumbCache, token: str | None) -> bool:
    """Serve /thumb, /full and /video ?p=… . Returns False if the path isn't one of them."""
    u = urlparse(handler.path)
    if u.path not in ("/thumb", "/full", "/video"):
        return False
    q = parse_qs(u.query)
    if token is not None and q.get("t", [""])[0] != token:
        handler.send_error(403)
        return True
    path = q.get("p", [""])[0]
    if u.path == "/video":
        _send_video(handler, path)
        return True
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
