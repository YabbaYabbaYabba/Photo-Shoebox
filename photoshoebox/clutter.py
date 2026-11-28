"""Clutter: messenger pictures, screenshots, auto-made creations and pictures with no
camera info. Works from the duplicate scan's data (no extra reading of photos) and
only ever suggests - nothing is pre-selected, since a forwarded photo can be a keeper."""
from __future__ import annotations

import os
import re
import time

from . import engine

CATS = ("messenger", "screenshot", "auto", "nocamera")

_SHOT = re.compile(r"screen ?shot|screen_shot|scrnshot|bildschirmfoto|schermafbeelding|capture d.{1,2}[ée]cran"
                   r"|zrzut ekranu|snímek obrazovky|снимок экрана|screenrecord|screen_recording")
_APPS = [  # (name pattern, folder pattern, app)
    (r"-wa\d{3,}|^whatsapp (image|video)", r"whatsapp(?: images| video| animated gifs)?", "WhatsApp"),
    (r"^viber[_ ]", r"viber(?: images| videos)?", "Viber"),
    (r"^telegram|^photo_\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d", r"telegram(?: images| video)?", "Telegram"),
    (r"^signal-\d{4}", r"signal", "Signal"),
    (r"^fb_img_|^received_\d{6,}|^messenger_", r"messenger", "Facebook / Messenger"),
    (r"^snapchat-\d+", r"snapchat", "Snapchat"),
]
# folder names must match a whole path segment, so "Signal Hill trip" is not the Signal app
_APPS = [(re.compile(n), re.compile(rf"(^|[\\/])(?:{f})([\\/]|$)"), a) for n, f, a in _APPS]
_AUTO = re.compile(r"-(animation|motion|collage|effects|mix)(\(\d+\))?\.\w+$|^movie(\(\d+\))?\.\w+$|^highlight\d*\.\w+$")

WHY = {"screenshot": "screenshot", "auto": "made automatically by Google Photos",
       "nocamera": "no camera or capture date in the file – downloaded, saved or edited"}


def classify(path: str, kind: str, camera: str | None, taken: str | None, root: str = ""):
    """(category, why) or None."""
    name = os.path.basename(path).lower()
    folder = os.path.dirname(os.path.relpath(path, root) if root else path).lower()
    if _SHOT.search(name) or re.search(r"(^|[\\/])screenshots?([\\/]|$)", folder):
        return "screenshot", WHY["screenshot"]
    for npat, fpat, app in _APPS:
        if npat.search(name) or fpat.search(folder):
            return "messenger", f"{app} {'video' if kind == 'video' else 'picture'}"
    if _AUTO.search(name):
        return "auto", WHY["auto"]
    if kind == "image" and not camera and not taken:
        return "nocamera", WHY["nocamera"]
    return None


def _keep_key(path: str) -> str:
    return "keep:" + path


class ClutterIndex:
    """Cached clutter list per folder; recomputed when the library changes."""

    def __init__(self, lib: engine.Library):
        self.lib = lib
        self._cache: dict[str, tuple[int, list]] = {}

    def items(self, root: str) -> list[dict]:
        root = os.path.normpath(root)
        hit = self._cache.get(root)
        if hit and hit[0] == self.lib.version:
            return hit[1]
        ver = self.lib.version
        with self.lib.lock:
            rows = self.lib.db.execute(
                "SELECT path, kind, size, w, h, taken, camera FROM fingerprints"
                " WHERE root=? AND status NOT IN ('moved','recycled') AND (err IS NULL OR err='')",
                (root,)).fetchall()
            kept = {k for (k,) in self.lib.db.execute("SELECT key FROM dupe_ok WHERE key LIKE 'keep:%'")}
        out = []
        for path, kind, size, w, h, taken, camera in rows:
            if _keep_key(path) in kept:
                continue
            c = classify(path, kind, camera, taken, root)
            if c:
                out.append({"path": path, "rel": os.path.relpath(path, root), "kind": kind, "size": size or 0,
                            "w": w, "h": h, "taken": taken, "camera": camera, "cat": c[0], "why": c[1]})
        out.sort(key=lambda x: x["path"].lower())
        self._cache[root] = (ver, out)
        return out

    def summary(self, root: str) -> dict:
        s = {k: {"files": 0, "bytes": 0} for k in CATS}
        for it in self.items(root):
            s[it["cat"]]["files"] += 1
            s[it["cat"]]["bytes"] += it["size"]
        with self.lib.lock:
            n = self.lib.db.execute("SELECT COUNT(*) FROM fingerprints WHERE root=?",
                                    (os.path.normpath(root),)).fetchone()[0]
        return {"cats": s, "scanned": n or 0}

    def page(self, root: str, cat: str = "", sort: str = "name", offset: int = 0, limit: int = 120) -> dict:
        its = [i for i in self.items(root) if not cat or i["cat"] == cat]
        if sort == "size":
            its = sorted(its, key=lambda i: -i["size"])
        return {"total": len(its), "bytes": sum(i["size"] for i in its), "items": its[offset:offset + limit]}

    def keep(self, paths, on=True):
        with self.lib.lock, self.lib.db:
            if on:
                self.lib.db.executemany("INSERT OR IGNORE INTO dupe_ok(key, at) VALUES(?, ?)",
                                        [(_keep_key(p), time.time()) for p in paths])
            else:
                self.lib.db.executemany("DELETE FROM dupe_ok WHERE key=?", [(_keep_key(p),) for p in paths])
        self.lib.version += 1
