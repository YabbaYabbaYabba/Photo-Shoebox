"""Tiny localhost image server, so thumbnails load natively in the page
(lazy, parallel, cached) instead of going through the JS bridge."""
from __future__ import annotations

import os
import re
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from PIL import Image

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


PREVIEW_MAX = 1280  # longest side of the converted preview - enough to decide, quick to make


def transcode_cmd(ffmpeg: str, path: str, start: float = 0.0) -> list[str]:
    """ffmpeg command that converts any video to a streamable H.264 + AAC MP4 on the fly.
    Fragmented MP4 starts playing at once, without waiting for the whole file."""
    m = PREVIEW_MAX
    scale = (f"scale='if(gte(iw,ih),min({m},iw),-2)':'if(gte(iw,ih),-2,min({m},ih))',"
             "format=yuv420p")
    cmd = [ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error"]
    if start > 0:
        cmd += ["-ss", f"{start:.2f}"]
    return cmd + ["-i", path, "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn",
                  "-vf", scale, "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
                  "-g", "60", "-c:a", "aac", "-b:a", "160k", "-ac", "2",
                  "-movflags", "frag_keyframe+empty_moov+default_base_moof",
                  "-f", "mp4", "pipe:1"]


def _send_preview(handler: BaseHTTPRequestHandler, path: str, start: float):
    """Stream a converted copy, for videos the built-in player can't show
    (e.g. iPhone HEVC on a PC without the HEVC extension)."""
    import subprocess

    ffmpeg = engine.ffmpeg_exe()
    if not ffmpeg or not engine.is_video(path) or not os.path.isfile(path):
        handler.send_error(404)
        return
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)  # no console window flashing up on Windows
    proc = subprocess.Popen(transcode_cmd(ffmpeg, path, start), stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, creationflags=flags)
    try:
        first = proc.stdout.read(64 * 1024)
        if not first:
            handler.send_error(415)
            return
        handler.send_response(200)
        handler.send_header("Content-Type", "video/mp4")
        handler.send_header("Cache-Control", "no-store")
        handler.end_headers()
        handler.wfile.write(first)
        while True:
            chunk = proc.stdout.read(256 * 1024)
            if not chunk:
                break
            handler.wfile.write(chunk)
    except (ConnectionError, OSError):
        pass  # the viewer moved on or seeked - stop converting
    finally:
        proc.kill()
        proc.wait()


RAW_TYPES = {"JPEG": "image/jpeg", "MPO": "image/jpeg", "PNG": "image/png", "WEBP": "image/webp",
             "BMP": "image/bmp", "GIF": "image/gif"}


def original(path: str) -> tuple[bytes, str]:
    """The photo in its full size, for 100 % zoom: the file itself when the page can show
    it (going by its content, not its name), else converted without shrinking (HEIC, TIFF)."""
    with Image.open(path) as im:
        ctype = RAW_TYPES.get(im.format)
    if ctype:
        with open(path, "rb") as f:
            return f.read(), ctype
    return engine.image_jpeg(path, 100_000, 93), "image/jpeg"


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
        if q.get("tx", [""])[0] == "1":
            try:
                start = max(0.0, float(q.get("ss", ["0"])[0]))
            except ValueError:
                start = 0.0
            _send_preview(handler, path, start)
        else:
            _send_video(handler, path)
        return True
    try:
        ctype = "image/jpeg"
        if u.path == "/thumb":
            data = thumbs.get(path)
        elif q.get("orig", [""])[0] == "1":
            data, ctype = original(path)
        else:
            data = engine.image_jpeg(path, 2400, 88)
    except Exception:  # noqa: BLE001
        handler.send_error(404)
        return True
    handler.send_response(200)
    handler.send_header("Content-Type", ctype)
    handler.send_header("Content-Length", str(len(data)))
    handler.send_header("Cache-Control", "max-age=3600")
    handler.end_headers()
    try:
        handler.wfile.write(data)
    except ConnectionError:
        pass  # the viewer moved on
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
