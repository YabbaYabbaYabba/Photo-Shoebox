"""Duplicate finder for Photo Shoebox.

Every photo gets a fingerprint: SHA-1 of its bytes, real size in pixels, a 64-bit
difference hash (dHash, after EXIF rotation), capture time and camera. Videos get
their length and size from the header, and are only hashed when another video has
exactly the same size.

Groups
  exact    byte-identical copies
  same     the same picture saved differently (resized, recompressed, edited):
           near-identical dHash, same aspect ratio, capture time equal or missing
  similar  near-identical but taken at different moments (bursts) - never pre-selected;
           the sharpest frame is suggested when the blur scores are known
  case     names that differ only by upper/lower case in one folder. Windows opens
           both names as the same file, so they can't be compared or moved safely
           from Windows - shown so they can be sorted out on the NAS itself.

In each group the best copy is suggested to keep: most pixels, then has a capture
date, then larger file, then shorter path.
"""
from __future__ import annotations

import hashlib
import io
import os
import threading
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED

from PIL import Image, ImageOps

from . import engine

Image.MAX_IMAGE_PIXELS = None
VIDEO_EXTS = engine.VIDEO_EXTS
VIDEO_PROBE_WEIGHT = 2_000_000  # reading a video's length costs about as much as reading 2 MB
IMAGE_EXTS = engine.PHOTO_EXTS | {".gif"}
NEAR = 4          # max differing bits (of 64) for "the same picture"
BANDS = 5         # pigeonhole bands for the candidate search; must be > NEAR
KINDS = ("exact", "same", "similar", "case")


Eta = engine.Eta


# ---------------------------------------------------------------- fingerprint

def dhash(img) -> int:
    g = img.convert("L").resize((9, 8), Image.LANCZOS).tobytes()
    bits = 0
    for r in range(8):
        for c in range(8):
            bits = (bits << 1) | (g[r * 9 + c] > g[r * 9 + c + 1])
    return bits


def fingerprint(path: str) -> dict:
    with open(path, "rb") as fh:
        data = fh.read()
    out = {"sha1": hashlib.sha1(data).hexdigest(), "w": 0, "h": 0, "dhash": None,
           "taken": None, "camera": None, "err": None}
    try:
        img = Image.open(io.BytesIO(data))
        exif = img.getexif()
        w, h = img.size
        if exif.get(0x0112, 1) in (5, 6, 7, 8):
            w, h = h, w
        out["w"], out["h"] = w, h
        sub = exif.get_ifd(0x8769)
        taken = sub.get(36867) or sub.get(36868) or exif.get(306)
        if isinstance(taken, bytes):
            taken = taken.decode(errors="ignore")
        out["taken"] = (str(taken).strip("\x00 ") or None) if taken else None
        make = str(exif.get(271, "") or "").strip("\x00 ")
        model = str(exif.get(272, "") or "").strip("\x00 ")
        if make and model.lower().startswith(make.lower().split()[0]):
            make = ""
        out["camera"] = f"{make} {model}".strip() or None
        if img.format == "JPEG":
            img.draft("RGB", (128, 128))
        out["dhash"] = dhash(ImageOps.exif_transpose(img))
    except Exception as e:  # noqa: BLE001 - unreadable picture still gets an exact-copy check
        out["err"] = f"{type(e).__name__}: {e}"[:200]
    return out


def _signed(v):
    return None if v is None else v - (1 << 63)


def _unsigned(v):
    return None if v is None else v + (1 << 63)


# ---------------------------------------------------------------- listing

def walk(root: str, stop: threading.Event, progress=None, unlisted=None):
    """Yield (path, kind, size, mtime, clash). Folders and files that can't be read right now
    are added to `unlisted`; if the top folder itself can't be, raises Unreachable. Uses scandir, whose stat comes with the
    directory listing on Windows - much faster than stat-ing each file on a NAS."""
    stack = [root]
    n = 0
    while stack and not stop.is_set():
        d = stack.pop()
        try:
            entries = list(os.scandir(d))
        except OSError:
            if d == root:
                raise engine.Unreachable(root) from None
            if unlisted is not None:
                unlisted.append(d)
            continue
        folded = defaultdict(int)
        for e in entries:
            folded[e.name.casefold()] += 1
        for e in sorted(entries, key=lambda e: e.name):
            try:
                if e.is_dir(follow_symlinks=False):
                    if e.name.lower() not in engine.SKIP_DIRS and not e.name.startswith("."):
                        stack.append(e.path)
                    continue
                ext = os.path.splitext(e.name)[1].lower()
                kind = "image" if ext in IMAGE_EXTS else "video" if ext in VIDEO_EXTS else None
                if not kind:
                    continue
                st = e.stat(follow_symlinks=False)
            except OSError:
                if unlisted is not None:
                    unlisted.append(e.path)
                continue
            n += 1
            if progress and n % 200 == 0:
                progress(n)
            yield e.path, kind, st.st_size, st.st_mtime, folded[e.name.casefold()] > 1


# ---------------------------------------------------------------- scanner

class DupeScanner:
    def __init__(self, lib: engine.Library, workers: int = 8):
        self.lib = lib
        self.workers = workers
        self.state = {"running": False, "phase": "idle", "root": "", "done": 0, "total": 0,
                      "bytes_done": 0, "bytes_total": 0, "errors": 0, "message": ""}
        self._eta = Eta()
        self._stop = threading.Event()
        self._thread = None

    def status(self):
        s = dict(self.state)
        s["elapsed"] = self._eta.elapsed() if s["running"] else None
        s["eta"] = None
        if s["running"] and s["phase"] == "scanning":
            s["eta"] = self._eta.left(s["bytes_done"], s["bytes_total"])
            r = self._eta.rate()
            s["mbps"] = round(r / 1e6, 1) if r else None
        return s

    def start(self, root: str):
        if self.state["running"]:
            return False
        root = os.path.normpath(root)
        self._stop.clear()
        self._eta = Eta()
        self.state.update(running=True, phase="listing", root=root, done=0, total=0, bytes_done=0,
                          bytes_total=0, errors=0, message="Finding photos and videos…")
        self._thread = threading.Thread(target=self._run, args=(root,), daemon=True)
        self._thread.start()
        return True

    def stop(self):
        self._stop.set()

    def _run(self, root):
        lib = self.lib
        self._unread = 0
        try:
            with lib.lock:
                known, unread = {}, set()
                for p, s, m, no_hash in lib.db.execute(
                        "SELECT path, size, mtime, sha1 IS NULL FROM fingerprints WHERE root=?", (root,)):
                    known[p] = (s, m)
                    if no_hash:  # listed, but the scan was paused or the file couldn't be read
                        unread.add(p)

            def listed(n):
                self.state["message"] = f"Finding photos and videos… {n:,} so far"

            todo, seen, new_rows, unlisted = [], set(), [], []
            for p, kind, size, mtime, clash in walk(root, self._stop, listed, unlisted):
                seen.add(p)
                if known.get(p) == (size, mtime):
                    if kind == "image" and not clash and p in unread:
                        todo.append((p, size))
                    continue
                err = "case clash" if clash else None
                new_rows.append((p, root, kind, size, mtime, None, 0, 0, None, None, None, err))
                if kind == "image" and not clash:
                    todo.append((p, size))
            if self._stop.is_set():
                return
            if known and not seen:  # an empty mount point looks just like this
                raise engine.Unreachable(root)
            gone = [p for p in known if p not in seen and not engine.under_any(p, unlisted)]
            with lib.lock, lib.db:
                lib.db.executemany(
                    "INSERT OR REPLACE INTO fingerprints(path,root,kind,size,mtime,sha1,w,h,dhash,"
                    "taken,camera,err,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'')", new_rows)
                lib.db.executemany("DELETE FROM fingerprints WHERE path=?", [(p,) for p in gone])
            lib.version += 1

            # videos: read the length of any we don't know yet (cheap, header only), and
            # hash only the ones that share a size with another video
            with lib.lock:
                vids = lib.db.execute(
                    "SELECT path, size, sha1 IS NULL AND size IN (SELECT size FROM fingerprints WHERE root=?"
                    " AND kind='video' AND status='' GROUP BY size HAVING COUNT(*)>1), dur IS NULL"
                    " FROM fingerprints WHERE root=? AND kind='video' AND status=''"
                    " AND (err IS NULL OR err LIKE 'could not read%')",
                    (root, root)).fetchall()
            # job: (path, size, kind, hash it, read its length, weight for the time estimate)
            jobs = [(p, s, "image", True, False, s) for p, s in todo] + [
                (p, s, "video", bool(h), bool(d), s if h else min(s, VIDEO_PROBE_WEIGHT))
                for p, s, h, d in vids if h or d]
            self.state.update(phase="scanning", total=len(jobs), bytes_total=sum(j[5] for j in jobs),
                              message=f"{len(seen) - len(jobs):,} unchanged since last scan" if known else "")
            self._eta = Eta()
            self._eta.update(0)
            self._process(jobs)
        except Exception as e:  # noqa: BLE001
            self.state["message"] = f"Scan failed: {e}"
        finally:
            lib.version += 1
            stopped = self._stop.is_set()
            failed = self.state["message"].startswith("Scan failed")
            self.state.update(running=False, phase="failed" if failed else "stopped" if stopped else "done")
            if not failed:
                n = self._unread
                self.state["message"] = ("Paused – press Find duplicates to resume" if stopped else
                                         f"{n:,} files could not be read – scan again to retry them" if n else
                                         "Duplicate scan complete")

    def _process(self, jobs):
        lib, pending = self.lib, []

        vpending = []

        def work(job):
            p, size, kind, want_hash, want_info, _ = job
            if kind == "video":
                r = engine.video_info(p) if want_info else {}
                if r.get("dur") == -1:  # no length in it, or the NAS went away? the latter raises
                    with open(p, "rb") as fh:
                        fh.read(1)
                if want_hash:
                    h = hashlib.sha1()
                    with open(p, "rb") as fh:
                        for chunk in iter(lambda: fh.read(4 << 20), b""):
                            h.update(chunk)
                            if self._stop.is_set():
                                raise InterruptedError
                    r["sha1"] = h.hexdigest()
                return r
            return fingerprint(p)

        def flush():
            with lib.lock, lib.db:
                lib.db.executemany(
                    "UPDATE fingerprints SET sha1=?, w=?, h=?, dhash=?, taken=?, camera=?, err=? WHERE path=?",
                    pending)
                # videos: keep what we already knew (an earlier hash, or the length)
                lib.db.executemany(
                    "UPDATE fingerprints SET sha1=COALESCE(?, sha1), dur=COALESCE(?, dur), w=COALESCE(?, w),"
                    " h=COALESCE(?, h), err=? WHERE path=?", vpending)
            pending.clear()
            vpending.clear()

        with ThreadPoolExecutor(self.workers) as ex:
            it = iter(jobs)
            futs = {}
            for job in it:
                futs[ex.submit(work, job)] = job
                if len(futs) >= self.workers * 3:
                    break
            while futs:
                done, _ = wait(futs, return_when=FIRST_COMPLETED)
                for f in done:
                    p, size, kind, _, _, weight = futs.pop(f)
                    try:
                        r = f.result()
                    except InterruptedError:
                        continue
                    except Exception as e:  # noqa: BLE001
                        r = {"err": f"could not read: {e}"[:200]}
                        self._unread += 1
                    if r.get("err"):
                        self.state["errors"] += 1
                    if kind == "video":
                        vpending.append((r.get("sha1"), r.get("dur"), r.get("w") or None, r.get("h") or None,
                                         r.get("err"), p))
                    else:
                        pending.append((r.get("sha1"), r.get("w") or 0, r.get("h") or 0, _signed(r.get("dhash")),
                                        r.get("taken"), r.get("camera"), r.get("err"), p))
                    self.state["done"] += 1
                    self.state["bytes_done"] += weight
                    self._eta.update(self.state["bytes_done"])
                    if len(pending) + len(vpending) >= 64:
                        flush()
                    if not self._stop.is_set():
                        nxt = next(it, None)
                        if nxt:
                            futs[ex.submit(work, nxt)] = nxt
            if pending or vpending:
                flush()


# ---------------------------------------------------------------- grouping

class _DSU:
    def __init__(self):
        self.p = {}

    def find(self, x):
        self.p.setdefault(x, x)
        while self.p[x] != x:
            self.p[x] = self.p[self.p[x]]
            x = self.p[x]
        return x

    def union(self, a, b):
        self.p[self.find(a)] = self.find(b)

    def components(self):
        c = defaultdict(list)
        for x in list(self.p):
            c[self.find(x)].append(x)
        return [v for v in c.values() if len(v) > 1]


def _rank(f, folder_size):
    # best picture first; among equal copies keep the one in the bigger folder (the main
    # library, e.g. "Photos from 2021") rather than a stray copy in an album or share
    return (-(f["w"] * f["h"]), 0 if f["taken"] else 1, -f["size"],
            -folder_size.get(os.path.dirname(f["path"]), 0), len(f["path"]), f["path"])


def _reason(f, best, kind):
    if f["sha1"] and f["sha1"] == best["sha1"]:
        return "identical copy"
    bp, fp = best["w"] * best["h"], f["w"] * f["h"]
    if kind == "similar":
        if f["taken"] and best["taken"] and f["taken"] != best["taken"]:
            return "taken at a different moment"
        return "smaller copy or another frame" if fp < bp else "likely another frame of a burst"
    if fp < bp:
        return f"smaller: {fp / 1e6:.1f} vs {bp / 1e6:.1f} MP"
    if best["taken"] and not f["taken"]:
        return "no capture date"
    if f["size"] < best["size"]:
        return "more compressed"
    return "another copy"


def _close_size(a, b) -> bool:
    """Pixel counts within 10 % of each other (a re-saved copy is clearly smaller)."""
    pa, pb = a[0] * a[1], b[0] * b[1]
    return min(pa, pb) >= 0.9 * max(pa, pb)


def _sharpest(fs: list[dict]):
    """Of burst frames in best-first order: (sharpest one, how many were compared), or None
    when they can't be compared fairly. Only frames of about the same size and file type
    count - a small copy scores differently - and a tiny lead doesn't beat the usual order."""
    top = fs[0]
    cands = [f for f in fs if f["kind"] == "image" and _close_size((f["w"], f["h"]), (top["w"], top["h"]))]
    exts = {os.path.splitext(f["path"])[1].lower().replace("jpeg", "jpg") for f in cands}
    if len({f["sha1"] for f in cands}) < 2 or len(exts) > 1 or any(f.get("score") is None for f in cands):
        return None
    best = max(cands, key=lambda f: f["score"])  # the first of equals, so identical copies keep their order
    return (best if best["score"] > top["score"] * 1.1 else top), len({f["sha1"] for f in cands})


def group_key(paths) -> str:
    return hashlib.sha1("\n".join(sorted(paths)).encode("utf-8")).hexdigest()[:20]


def find_groups(rows: list[dict]) -> list[dict]:
    """rows: fingerprint dicts. Returns groups sorted exact, same, similar, case."""
    by_path = {r["path"]: r for r in rows}
    clash = [r for r in rows if r["err"] == "case clash"]
    rows = [r for r in rows if r["err"] != "case clash"]

    by_sha = defaultdict(list)
    for r in rows:
        if r["sha1"]:
            by_sha[r["sha1"]].append(r["path"])
    reps = [ps[0] for ps in by_sha.values()]

    imgs = []
    for p in reps:
        r = by_path[p]
        dh = _unsigned(r["dhash"])
        if r["kind"] == "image" and dh is not None and dh not in (0, (1 << 64) - 1) and r["h"]:
            imgs.append((p, dh, r["w"] / r["h"], r["taken"], (r["w"], r["h"])))
    width = 64 // BANDS + 1
    buckets = defaultdict(list)
    for i, (_, dh, _, _, _) in enumerate(imgs):
        for b in range(BANDS):
            buckets[(b, (dh >> (b * width)) & ((1 << width) - 1))].append(i)
    same, similar, seen_pairs = _DSU(), _DSU(), set()
    for idxs in buckets.values():
        if len(idxs) < 2 or len(idxs) > 3000:
            continue
        for a in range(len(idxs)):
            pa, da, ra, ta, sa = imgs[idxs[a]]
            for b in range(a + 1, len(idxs)):
                key = (idxs[a], idxs[b])
                if key in seen_pairs:
                    continue
                seen_pairs.add(key)
                pb, db, rb, tb, sb = imgs[idxs[b]]
                dist = bin(da ^ db).count("1")
                if dist > NEAR or abs(ra - rb) / max(ra, rb) > 0.03:
                    continue
                # Two files of (nearly) the same pixel size whose pictures differ even
                # slightly are usually burst frames (capture time only has 1 s resolution)
                # or look-alike screenshots/documents - not a re-saved copy. Re-saved copies
                # are clearly smaller (messengers, downloads), or identical in content.
                burst = dist > 0 and _close_size(sa, sb)
                (similar if burst or (ta and tb and ta != tb) else same).union(pa, pb)

    def distinct_frames(comp):
        """A 'same' group made of a chain (a small copy of frame A that also looks like
        frame B) must not hide two different shots: check every pair of members."""
        ms = [(_unsigned(by_path[p]["dhash"]), (by_path[p]["w"], by_path[p]["h"]), by_path[p]["taken"]) for p in comp]
        for i in range(len(ms)):
            for j in range(i + 1, len(ms)):
                (hi, si, ti), (hj, sj, tj) = ms[i], ms[j]
                if (hi != hj and _close_size(si, sj)) or (ti and tj and ti != tj):
                    return True
        return False

    def expand(reps_):
        return sorted({m for r in reps_ for m in (by_sha[by_path[r]["sha1"]] if by_path[r]["sha1"] else [r])})

    groups, used = [], set()
    for comp in same.components():
        if distinct_frames(comp):
            for p in comp:            # hand over to "similar": reviewed, never pre-selected
                similar.union(comp[0], p)
            continue
        ps = expand(comp)
        used.update(ps)
        groups.append(("same", ps))
    for ps in by_sha.values():
        if len(ps) > 1 and ps[0] not in used:
            used.update(ps)
            groups.append(("exact", sorted(ps)))
    for comp in similar.components():
        comp = [p for p in comp if p not in used]
        if len(comp) > 1:
            groups.append(("similar", expand(comp)))
    folded = defaultdict(list)
    for r in clash:
        folded[r["path"].casefold()].append(r["path"])
    groups += [("case", sorted(ps)) for ps in folded.values() if len(ps) > 1]

    folder_size = defaultdict(int)
    for p in by_path:
        folder_size[os.path.dirname(p)] += 1
    out = []
    for kind, ps in groups:
        fs = sorted((by_path[p] for p in ps), key=lambda f: _rank(f, folder_size))
        sharp = _sharpest(fs) if kind == "similar" else None
        if sharp:
            fs.remove(sharp[0])
            fs.insert(0, sharp[0])
        best = fs[0]
        members = []
        for k, f in enumerate(fs):
            if kind == "case":
                role, why = "manual", "name differs only by upper/lower case"
            elif k == 0:
                role, why = "best", f"sharpest of {sharp[1]}" if sharp else "best copy"
            else:
                role, why = ("review" if kind == "similar" else "extra"), _reason(f, best, kind)
                if sharp and f["sha1"] != best["sha1"] and _close_size((f["w"], f["h"]), (best["w"], best["h"])):
                    why = "less sharp" if f["score"] * 1.1 < best["score"] else "about as sharp"
            members.append({"path": f["path"], "kind": f["kind"], "w": f["w"], "h": f["h"], "size": f["size"],
                            "taken": f["taken"], "camera": f["camera"], "role": role, "why": why,
                            "score": f.get("score")})
        extra = sum(m["size"] for m in members if m["role"] == "extra")
        out.append({"key": group_key(ps), "type": kind, "members": members, "saving": extra,
                    "sharpest": bool(sharp)})
    order = {k: i for i, k in enumerate(KINDS)}
    out.sort(key=lambda g: (order[g["type"]], -g["saving"], g["members"][0]["path"]))
    return out


class DupeIndex:
    """Cached groups per folder; recomputed when the library changes."""

    def __init__(self, lib: engine.Library):
        self.lib = lib
        self._cache: dict[str, tuple[int, list]] = {}

    def groups(self, root: str) -> list[dict]:
        root = os.path.normpath(root)
        hit = self._cache.get(root)
        if hit and hit[0] == self.lib.version:
            return hit[1]
        ver = self.lib.version
        with self.lib.lock:
            cur = self.lib.db.execute(
                # the blur score, unless the file changed since (imported scores have size 0)
                "SELECT f.path, f.kind, f.size, f.sha1, f.w, f.h, f.dhash, f.taken, f.camera, f.err, p.score"
                " FROM fingerprints f LEFT JOIN photos p ON p.path=f.path AND p.size IN (0, f.size)"
                " WHERE f.root=? AND f.status NOT IN ('moved','recycled')", (root,))
            cols = [c[0] for c in cur.description]
            rows = [dict(zip(cols, r)) for r in cur.fetchall()]
            ignored = {k for (k,) in self.lib.db.execute("SELECT key FROM dupe_ok")}
        gs = [g for g in find_groups(rows) if g["key"] not in ignored]
        self._cache[root] = (ver, gs)
        return gs

    def summary(self, root: str) -> dict:
        gs = self.groups(root)
        s = {k: {"groups": 0, "files": 0, "bytes": 0} for k in KINDS}
        for g in gs:
            t = s[g["type"]]
            t["groups"] += 1
            t["files"] += sum(m["role"] == "extra" for m in g["members"])
            t["bytes"] += g["saving"]
        with self.lib.lock:
            n, pending = self.lib.db.execute(
                "SELECT COUNT(*), SUM(kind='image' AND sha1 IS NULL AND err IS NULL) FROM fingerprints"
                " WHERE root=?", (root,)).fetchone()
        unscored = sum(m["score"] is None and m["kind"] == "image" for g in gs if g["type"] == "similar"
                       for m in g["members"])
        return {"types": s, "scanned": n or 0, "pending": pending or 0, "unscored": unscored}

    def page(self, root: str, kind: str = "", offset: int = 0, limit: int = 40) -> dict:
        gs = [g for g in self.groups(root) if not kind or g["type"] == kind]
        items = gs[offset:offset + limit]
        for g in items:
            for m in g["members"]:
                m["rel"] = os.path.relpath(m["path"], root)
        return {"total": len(gs), "groups": items}

    def suggested(self, root: str, kinds=("exact", "same")) -> list[dict]:
        return [{"path": m["path"], "size": m["size"]} for g in self.groups(root) if g["type"] in kinds
                for m in g["members"] if m["role"] == "extra"]

    def ignore(self, keys: list[str]):
        with self.lib.lock, self.lib.db:
            self.lib.db.executemany("INSERT OR IGNORE INTO dupe_ok(key, at) VALUES(?, ?)",
                                    [(k, time.time()) for k in keys])
        self.lib.version += 1
