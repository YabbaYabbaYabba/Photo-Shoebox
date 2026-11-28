"""Videos: every video in the library with its length, plus groups worth a look -
accidental short clips, iPhone Live Photo clips and the biggest files. Uses the
duplicate scan's data; nothing is pre-selected."""
from __future__ import annotations

import os
from collections import defaultdict

from . import engine

CATS = ("short", "live", "large")
SHORT = 3.0              # seconds: shorter clips are usually accidental
LIVE_MAX = 4.0           # iPhone Live Photo clips are about 3 s
LARGE = 300_000_000      # bytes
PHOTO_EXTS = {".jpg", ".jpeg", ".heic", ".heif", ".png"}
SORTS = {
    "size": lambda v: -v["size"],
    "long": lambda v: -(v["dur"] or 0),
    "short": lambda v: (v["dur"] if v["dur"] and v["dur"] > 0 else 1e9),
    "name": lambda v: v["path"].lower(),
}


def _why(v) -> str:
    if v["cat"] == "live":
        return "Live Photo clip – the photo next to it stays"
    if v["cat"] == "short":
        return "very short – often recorded by accident"
    if v["cat"] == "large":
        return "large file"
    return ""


class VideoIndex:
    """Cached video list per folder; recomputed when the library changes."""

    def __init__(self, lib: engine.Library):
        self.lib = lib
        self._cache: dict[str, tuple[int, list, int]] = {}

    def items(self, root: str):
        """(videos, how many still have no length)"""
        root = os.path.normpath(root)
        hit = self._cache.get(root)
        if hit and hit[0] == self.lib.version:
            return hit[1], hit[2]
        ver = self.lib.version
        with self.lib.lock:
            rows = self.lib.db.execute(
                "SELECT path, kind, size, w, h, dur FROM fingerprints"
                " WHERE root=? AND status NOT IN ('moved','recycled')", (root,)).fetchall()
            kept = {k for (k,) in self.lib.db.execute("SELECT key FROM dupe_ok WHERE key LIKE 'keep:%'")}
        # photos per folder, by lower-case name without extension, to spot Live Photo pairs
        photos = defaultdict(set)
        for path, kind, *_ in rows:
            stem, ext = os.path.splitext(path)
            if kind == "image" and ext.lower() in PHOTO_EXTS:
                photos[os.path.dirname(path).lower()].add(os.path.basename(stem).lower())
        out, missing = [], 0
        for path, kind, size, w, h, dur in rows:
            if kind != "video" or "keep:" + path in kept:
                continue
            if dur is None:
                missing += 1
            stem = os.path.basename(os.path.splitext(path)[0]).lower()
            known = dur is not None and dur > 0
            if known and dur <= LIVE_MAX and stem in photos[os.path.dirname(path).lower()]:
                cat = "live"
            elif known and dur < SHORT:
                cat = "short"
            elif (size or 0) >= LARGE:
                cat = "large"
            else:
                cat = ""
            v = {"path": path, "rel": os.path.relpath(path, root), "kind": "video", "size": size or 0,
                 "w": w, "h": h, "dur": dur if known else None, "cat": cat}
            v["why"] = _why(v)
            out.append(v)
        self._cache[root] = (ver, out, missing)
        return out, missing

    def summary(self, root: str) -> dict:
        vs, missing = self.items(root)
        s = {k: {"files": 0, "bytes": 0} for k in ("all",) + CATS}
        for v in vs:
            for k in ("all", v["cat"]):
                if k:
                    s[k]["files"] += 1
                    s[k]["bytes"] += v["size"]
        with self.lib.lock:
            n = self.lib.db.execute("SELECT COUNT(*) FROM fingerprints WHERE root=?",
                                    (os.path.normpath(root),)).fetchone()[0]
        return {"cats": s, "scanned": n or 0, "no_length": missing,
                "seconds": round(sum(v["dur"] or 0 for v in vs))}

    def page(self, root: str, cat: str = "", sort: str = "size", offset: int = 0, limit: int = 120) -> dict:
        vs, _ = self.items(root)
        vs = sorted((v for v in vs if not cat or v["cat"] == cat), key=SORTS.get(sort, SORTS["size"]))
        return {"total": len(vs), "bytes": sum(v["size"] for v in vs), "items": vs[offset:offset + limit]}
