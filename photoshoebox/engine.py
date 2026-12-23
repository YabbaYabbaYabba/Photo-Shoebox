"""Scanning, scoring and file operations for Photo Shoebox.

Sharpness score = variance of the Laplacian, computed per tile on a 4x4 grid of a
photo resized to 1024 px on its long side. The score kept is the *sharpest* tile,
so a portrait with a sharp subject and a blurred background is not flagged.
"""
from __future__ import annotations

import csv
import io
import os
import sqlite3
import threading
import time
from collections import deque
from concurrent.futures import ProcessPoolExecutor, as_completed

import cv2
import numpy as np
from PIL import Image, ImageOps

try:
    import pillow_heif

    pillow_heif.register_heif_opener()
    HEIF = True
except ImportError:  # HEIC support is optional
    HEIF = False

PHOTO_EXTS = {".jpg", ".jpeg", ".png", ".bmp", ".webp", ".tif", ".tiff"}
if HEIF:
    PHOTO_EXTS |= {".heic", ".heif"}
SKIP_DIRS = {"_todelete", "@eadir", "#recycle", "$recycle.bin", ".thumbnails"}
TODELETE = "_ToDelete"
LONG = 1024
BATCH = 64


class Eta:
    """Time-left estimate from the recent rate (last ~90 s), so it settles quickly
    and follows speed changes (a folder of big files, slow HEIC decoding, a busy NAS)."""

    def __init__(self, window=90.0):
        self.window = window
        self.samples: deque = deque()
        self.started = time.time()

    def update(self, done: float):
        now = time.time()
        self.samples.append((now, done))
        while len(self.samples) > 2 and now - self.samples[0][0] > self.window:
            self.samples.popleft()

    def rate(self):
        if len(self.samples) < 2:
            return None
        (t0, d0), (t1, d1) = self.samples[0], self.samples[-1]
        if t1 - t0 < 3 or d1 <= d0:
            return None
        return (d1 - d0) / (t1 - t0)

    def left(self, done: float, total: float):
        r = self.rate()
        return None if not r else round(max(0.0, total - done) / r)

    def elapsed(self):
        return round(time.time() - self.started)


class Unreachable(OSError):
    """The scanned folder can't be opened, e.g. the NAS is off. Saved results must stay."""

    def __init__(self, root):
        super().__init__(f"can't open {root} – is the NAS or drive on? Nothing saved was changed")


def under_any(path: str, folders) -> bool:
    """Is path one of these folders / files, or inside one of them?"""
    return any(path == d or path.startswith(d.rstrip("\\/") + os.sep) for d in folders)


def is_network(path: str) -> bool:
    """Network share, also when it is mapped to a drive letter (Z:). Windows has no
    Recycle Bin there."""
    path = os.path.abspath(path)
    if path.startswith("\\\\"):
        return True
    drive = os.path.splitdrive(path)[0]
    if os.name != "nt" or not drive:
        return False
    import ctypes

    return ctypes.windll.kernel32.GetDriveTypeW(drive + "\\") == 4  # DRIVE_REMOTE


def data_dir() -> str:
    env = os.environ.get("SHOEBOX_DATA")
    if env:
        os.makedirs(env, exist_ok=True)
        return env
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    d = os.path.join(base, "PhotoShoebox")
    if not os.path.isdir(d):
        _migrate(os.path.join(base, "BlurFinder"), d)
    os.makedirs(d, exist_ok=True)
    return d


def _migrate(old: str, new: str):
    """First run after the rename from Blur Finder: copy (not move) the library and
    settings, so nothing scanned is lost and the old exe keeps working. Thumbnails are
    rebuilt on demand."""
    if not os.path.isfile(os.path.join(old, "library.db")):
        return
    import shutil

    tmp = new + ".migrating"
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(tmp)
    for name in ("library.db", "library.db-wal", "library.db-shm", "settings.json"):
        src = os.path.join(old, name)
        if os.path.isfile(src):
            shutil.copy2(src, os.path.join(tmp, name))
    os.replace(tmp, new)  # only appears once fully copied


# ---------------------------------------------------------------- scoring

def _load_gray(path: str):
    ext = os.path.splitext(path)[1].lower()
    if ext in (".jpg", ".jpeg", ".png", ".bmp", ".webp", ".tif", ".tiff"):
        data = np.fromfile(path, dtype=np.uint8)  # works with unicode / UNC paths
        img = cv2.imdecode(data, cv2.IMREAD_REDUCED_GRAYSCALE_2)
        if img is None:
            img = cv2.imdecode(data, cv2.IMREAD_GRAYSCALE)
        if img is not None:
            return img
    im = Image.open(path)
    im.draft("L", (LONG, LONG))
    im = ImageOps.exif_transpose(im).convert("L")
    im.thumbnail((LONG, LONG))
    return np.asarray(im)


def score_file(path: str):
    """Return (path, best_tile, global, w, h, note). Runs in worker processes."""
    try:
        g = _load_gray(path)
        if g is None:
            return path, None, None, 0, 0, "unreadable"
        h, w = g.shape[:2]
        s = LONG / max(h, w)
        if s < 1:
            g = cv2.resize(g, (int(w * s), int(h * s)), interpolation=cv2.INTER_AREA)
            h, w = g.shape[:2]
        lap = cv2.Laplacian(g, cv2.CV_64F)
        tiles = [
            lap[i * h // 4:(i + 1) * h // 4, j * w // 4:(j + 1) * w // 4].var()
            for i in range(4) for j in range(4)
        ]
        return path, round(float(max(tiles)), 1), round(float(lap.var()), 1), w, h, ""
    except Exception as e:  # noqa: BLE001 - report any decode problem per file
        return path, None, None, 0, 0, f"error: {e}"[:200]


# ---------------------------------------------------------------- database

class Library:
    """SQLite store of scores. One row per photo; status is '', 'keep', 'moved' or 'recycled'."""

    def __init__(self, path: str | None = None):
        self.path = path or os.path.join(data_dir(), "library.db")
        self.lock = threading.Lock()
        self.db = sqlite3.connect(self.path, check_same_thread=False)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.executescript(
            """
            CREATE TABLE IF NOT EXISTS photos(
                path TEXT PRIMARY KEY, root TEXT, score REAL, gscore REAL,
                w INT, h INT, size INT, mtime REAL, note TEXT, status TEXT DEFAULT '');
            CREATE INDEX IF NOT EXISTS ix_root_score ON photos(root, score);
            CREATE TABLE IF NOT EXISTS moves(
                id INTEGER PRIMARY KEY, batch INT, original TEXT, dest TEXT, kind TEXT, at REAL);
            CREATE TABLE IF NOT EXISTS fingerprints(
                path TEXT PRIMARY KEY, root TEXT, kind TEXT, size INT, mtime REAL, sha1 TEXT,
                w INT, h INT, dhash INT, taken TEXT, camera TEXT, err TEXT, status TEXT DEFAULT '');
            CREATE INDEX IF NOT EXISTS ix_fp_root ON fingerprints(root);
            CREATE TABLE IF NOT EXISTS dupe_ok(key TEXT PRIMARY KEY, at REAL);
            """
        )
        cols = {r[1] for r in self.db.execute("PRAGMA table_info(fingerprints)")}
        if "dur" not in cols:  # added in 1.2: video length in seconds (-1 = could not be read)
            with self.db:
                self.db.execute("ALTER TABLE fingerprints ADD COLUMN dur REAL")
        self.version = 0  # bumped on every change that can alter duplicate groups

    def roots(self):
        with self.lock:
            blur = {r[0]: (r[1], r[2] or 0) for r in self.db.execute(
                "SELECT root, COUNT(*), SUM(score IS NULL) FROM photos GROUP BY root")}
            dup = {r[0]: r[1] for r in self.db.execute(
                "SELECT root, COUNT(*) FROM fingerprints GROUP BY root")}
        return [{"root": r, "count": blur.get(r, (0, 0))[0], "errors": blur.get(r, (0, 0))[1],
                 "dupe_count": dup.get(r, 0)} for r in sorted(set(blur) | set(dup))]

    def known(self, root: str, errors=True) -> set[str]:
        with self.lock:
            return {r[0] for r in self.db.execute(
                "SELECT path FROM photos WHERE root=?" + ("" if errors else " AND score IS NOT NULL"), (root,))}

    def forget_missing(self, root: str, seen: set[str], unlisted):
        """Drop photos that are no longer on disk. Moved ones stay, so Undo can bring them
        back, and so does anything in a folder that could not be listed this time."""
        there = {os.path.normcase(p) for p in seen}
        with self.lock, self.db:
            rows = self.db.execute("SELECT path FROM photos WHERE root=? AND status IN ('','keep')", (root,)).fetchall()
            self.db.executemany("DELETE FROM photos WHERE path=?", [
                (p,) for (p,) in rows if os.path.normcase(p) not in there and not under_any(p, unlisted)])

    def add(self, root: str, results):
        with self.lock, self.db:
            self.db.executemany(
                "INSERT OR REPLACE INTO photos(path,root,score,gscore,w,h,size,mtime,note,status)"
                " VALUES(?,?,?,?,?,?,?,?,?,'')",
                [(p, root, b, g, w, h, sz, mt, n) for p, b, g, w, h, n, sz, mt in results],
            )

    def forget_errors(self, root: str):
        with self.lock, self.db:
            self.db.execute("DELETE FROM photos WHERE root=? AND score IS NULL", (root,))

    def remove_root(self, root: str):
        with self.lock, self.db:
            self.db.execute("DELETE FROM photos WHERE root=?", (root,))
            self.db.execute("DELETE FROM fingerprints WHERE root=?", (root,))
        self.version += 1

    def histogram(self, root: str):
        with self.lock:
            scores = [r[0] for r in self.db.execute(
                "SELECT score FROM photos WHERE root=? AND score IS NOT NULL AND status IN ('','keep')", (root,))]
        if not scores:
            return {"total": 0, "bins": [], "edges": []}
        edges = [0, 10, 20, 30, 40, 50, 60, 75, 100, 125, 150, 200, 250, 300, 400, 500]
        a = np.array(scores)
        counts = [int(((a >= lo) & (a < hi)).sum()) for lo, hi in zip(edges, edges[1:])]
        return {"total": len(scores), "bins": counts, "edges": edges}

    def query(self, root, threshold, folder="", show_kept=False, sort="score", offset=0, limit=120):
        where = ["root=?", "score IS NOT NULL", "score < ?"]
        args: list = [root, threshold]
        where.append("status IN ('', 'keep')" if show_kept else "status=''")
        if folder:
            where.append("path LIKE ?")
            args.append(os.path.join(root, folder) + os.sep + "%")
        order = {"score": "score", "name": "path", "size": "size DESC"}.get(sort, "score")
        sql_where = " AND ".join(where)
        with self.lock:
            total, size = self.db.execute(
                f"SELECT COUNT(*), COALESCE(SUM(size),0) FROM photos WHERE {sql_where}", args).fetchone()
            rows = self.db.execute(
                f"SELECT path, score, w, h, size, status FROM photos WHERE {sql_where}"
                f" ORDER BY {order} LIMIT ? OFFSET ?", args + [limit, offset]).fetchall()
        return {
            "total": total, "bytes": size,
            "items": [{"path": p, "rel": os.path.relpath(p, root), "score": s, "w": w, "h": h,
                       "size": sz, "status": st} for p, s, w, h, sz, st in rows],
        }

    def folders(self, root: str, threshold: float):
        with self.lock:
            rows = self.db.execute(
                "SELECT path FROM photos WHERE root=? AND score < ? AND status=''", (root, threshold))
            counts: dict[str, int] = {}
            for (p,) in rows:
                top = os.path.relpath(p, root).split(os.sep)[0]
                if top != os.path.basename(p):
                    counts[top] = counts.get(top, 0) + 1
        return sorted(({"name": k, "count": v} for k, v in counts.items()), key=lambda x: x["name"])

    def set_status(self, paths, status):
        """Blur 'keep' is only about blur; moves/recycles apply to both views."""
        with self.lock, self.db:
            self.db.executemany("UPDATE photos SET status=? WHERE path=?", [(status, p) for p in paths])
            if status in ("", "moved", "recycled"):
                self.db.executemany("UPDATE fingerprints SET status=? WHERE path=?",
                                    [(status, p) for p in paths])
        self.version += 1


# ---------------------------------------------------------------- scanner

class Scanner:
    def __init__(self, lib: Library, workers: int | None = None):
        self.lib = lib
        self.workers = workers or max(2, min(12, (os.cpu_count() or 4) - 2))
        self.state = {"running": False, "phase": "idle", "root": "", "done": 0, "total": 0,
                      "errors": 0, "started": 0.0, "eta": None, "message": ""}
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._eta = Eta()

    def status(self):
        s = dict(self.state)
        s["elapsed"] = self._eta.elapsed() if s["running"] else None
        if s["running"] and s["phase"] == "scanning":
            rate = self._eta.rate()
            s["rate"] = round(rate * 60) if rate else None
            s["eta"] = self._eta.left(s["done"], s["total"])
        return s

    def start(self, root: str, rescan_errors=True):
        if self.state["running"]:
            return False
        root = os.path.normpath(root)
        self._stop.clear()
        self._eta = Eta()
        self.state.update(running=True, phase="listing", root=root, done=0, total=0, errors=0,
                          started=0.0, eta=None, message="Finding photos…")
        self._thread = threading.Thread(target=self._run, args=(root, rescan_errors), daemon=True)
        self._thread.start()
        return True

    def stop(self):
        self._stop.set()

    def _run(self, root, rescan_errors):
        try:
            known = self.lib.known(root, errors=not rescan_errors)
            todo, seen, unlisted = [], set(), []

            def cant_list(e):
                if os.path.normpath(e.filename or root) == root:
                    raise Unreachable(root)
                unlisted.append(e.filename)

            for dp, dns, fns in os.walk(root, onerror=cant_list):
                dns[:] = [d for d in dns if d.lower() not in SKIP_DIRS and not d.startswith(".")]
                if self._stop.is_set():
                    break
                for fn in fns:
                    seen.add(os.path.join(dp, fn))
                    if os.path.splitext(fn)[1].lower() in PHOTO_EXTS:
                        p = os.path.join(dp, fn)
                        if p not in known:
                            todo.append(p)
                self.state["message"] = f"Finding photos… {len(todo):,} new"
            if not self._stop.is_set():
                if known and not seen:  # an empty mount point looks just like this
                    raise Unreachable(root)
                if rescan_errors:
                    self.lib.forget_errors(root)
                self.lib.forget_missing(root, seen, unlisted)
            self.state.update(phase="scanning", total=len(todo), started=time.time(),
                              message=f"{len(known):,} already scanned" if known else "")
            self._eta = Eta()
            self._eta.update(0)
            if self._stop.is_set() or not todo:
                return
            pending = []
            with ProcessPoolExecutor(max_workers=self.workers) as ex:
                it = iter(todo)
                futs = {}
                for p in it:  # keep a bounded window in flight so Stop is quick
                    futs[ex.submit(score_file, p)] = p
                    if len(futs) >= self.workers * 4:
                        break
                while futs:
                    done_f = next(as_completed(futs))
                    futs.pop(done_f)
                    p, b, g, w, h, note = done_f.result()
                    try:
                        st = os.stat(p)
                        sz, mt = st.st_size, st.st_mtime
                    except OSError:
                        sz, mt = 0, 0
                    pending.append((p, b, g, w, h, note, sz, mt))
                    self.state["done"] += 1
                    self._eta.update(self.state["done"])
                    if b is None:
                        self.state["errors"] += 1
                    if len(pending) >= BATCH:
                        self.lib.add(root, pending)
                        pending = []
                    if not self._stop.is_set():
                        nxt = next(it, None)
                        if nxt:
                            futs[ex.submit(score_file, nxt)] = nxt
                if pending:
                    self.lib.add(root, pending)
        except Exception as e:  # noqa: BLE001
            self.state["message"] = f"Scan failed: {e}"
        finally:
            self.lib.version += 1  # new scores can change which burst frame is the sharpest
            stopped = self._stop.is_set()
            failed = self.state["message"].startswith("Scan failed")
            self.state.update(running=False, phase="failed" if failed else "stopped" if stopped else "done", eta=None)
            if not failed:
                self.state["message"] = "Paused – press Scan to resume" if stopped else "Scan complete"


# ---------------------------------------------------------------- import

def import_csv(lib: Library, csv_path: str, root: str) -> int:
    """Import a scores.csv (path, global_var, best_tile_var, w, h, note)."""
    root = os.path.normpath(root)
    rows = []
    with open(csv_path, newline="", encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            p = r.get("path", "")
            if not p:
                continue
            b = float(r["best_tile_var"]) if r.get("best_tile_var") else None
            g = float(r["global_var"]) if r.get("global_var") else None
            if b is None:
                continue  # leave errors for a rescan
            if b < 500 and not os.path.exists(p):
                continue  # already moved or deleted since that scan
            rows.append((p, b, g, int(r.get("w") or 0), int(r.get("h") or 0), r.get("note", ""), 0, 0))
    lib.add(root, rows)
    return len(rows)


# ---------------------------------------------------------------- images

def image_jpeg(path: str, size: int, quality=78) -> bytes:
    im = Image.open(path)
    im.draft("RGB", (size * 2, size * 2))
    im = ImageOps.exif_transpose(im).convert("RGB")
    im.thumbnail((size, size))
    b = io.BytesIO()
    im.save(b, "JPEG", quality=quality)
    return b.getvalue()


def image_size(path: str) -> dict | None:
    """Real width and height as shown (after EXIF rotation), from the header only."""
    try:
        with Image.open(path) as im:
            w, h = im.size
            if im.getexif().get(0x0112, 1) in (5, 6, 7, 8):
                w, h = h, w
        return {"w": w, "h": h}
    except Exception:  # noqa: BLE001 - unreadable picture
        return None


VIDEO_EXTS = {".mp4", ".mov", ".m4v", ".avi", ".3gp", ".mkv", ".mts", ".wmv"}


def is_video(path: str) -> bool:
    return os.path.splitext(path)[1].lower() in VIDEO_EXTS


def mp4_duration(path: str) -> float | None:
    """Length in seconds from the 'mvhd' box of an MP4 / MOV / 3GP file. Only reads
    box headers (the 'moov' box may be at the end - it's found by seeking)."""
    import struct

    def boxes(f, start, end):
        pos = start
        while pos + 8 <= end:
            f.seek(pos)
            hdr = f.read(16)
            if len(hdr) < 8:
                return
            size, typ = struct.unpack(">I4s", hdr[:8])
            head = 8
            if size == 1 and len(hdr) >= 16:
                size, head = struct.unpack(">Q", hdr[8:16])[0], 16
            elif size == 0:
                size = end - pos
            if size < head:
                return
            yield typ, pos + head, pos + size
            pos += size

    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            end = f.tell()
            for typ, s, e in boxes(f, 0, end):
                if typ != b"moov":
                    continue
                for t2, s2, _ in boxes(f, s, e):
                    if t2 != b"mvhd":
                        continue
                    f.seek(s2)
                    ver = f.read(1)[0]
                    f.seek(s2 + (20 if ver == 1 else 12))
                    if ver == 1:
                        scale, dur = struct.unpack(">IQ", f.read(12))
                    else:
                        scale, dur = struct.unpack(">II", f.read(8))
                    return round(dur / scale, 2) if scale and dur not in (0, 0xFFFFFFFF) else None
    except (OSError, struct.error, IndexError):
        return None
    return None


def mp4_video_codec(path: str) -> str | None:
    """Four-letter code of the first video track in an MP4 / MOV file ('avc1', 'hvc1',
    'hev1', 'dvh1', 'mp4v', ...), from its 'stsd' box. Only reads box headers."""
    import struct

    def boxes(f, start, end):
        pos = start
        while pos + 8 <= end:
            f.seek(pos)
            hdr = f.read(16)
            if len(hdr) < 8:
                return
            size, typ = struct.unpack(">I4s", hdr[:8])
            head = 8
            if size == 1 and len(hdr) >= 16:
                size, head = struct.unpack(">Q", hdr[8:16])[0], 16
            elif size == 0:
                size = end - pos
            if size < head:
                return
            yield typ, pos + head, pos + size
            pos += size

    def child(f, s, e, name):
        for t, cs, ce in boxes(f, s, e):
            if t == name:
                return cs, ce
        return None

    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            moov = child(f, 0, f.tell(), b"moov")
            if not moov:
                return None
            for t, ts, te in boxes(f, *moov):
                if t != b"trak":
                    continue
                mdia = child(f, ts, te, b"mdia")
                hdlr = mdia and child(f, *mdia, b"hdlr")
                if not hdlr:
                    continue
                f.seek(hdlr[0] + 8)  # version/flags + pre_defined
                if f.read(4) != b"vide":
                    continue
                minf = child(f, *mdia, b"minf")
                stbl = minf and child(f, *minf, b"stbl")
                stsd = stbl and child(f, *stbl, b"stsd")
                if not stsd:
                    return None
                f.seek(stsd[0] + 8 + 4)  # version/flags, entry count, then the first entry's size
                code = f.read(4)
                return code.decode("latin-1") if len(code) == 4 else None
    except (OSError, struct.error, TypeError):
        return None
    return None


# Codecs the built-in (Edge WebView2) player usually can't show on Windows without an
# extra codec. The sound often still plays, so the page can't tell from an error alone.
HEVC_CODES = {"hvc1", "hev1", "dvh1", "dvhe"}


def ffmpeg_exe() -> str | None:
    """ffmpeg from imageio-ffmpeg (bundled in the exe), else one on PATH."""
    try:
        import imageio_ffmpeg

        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and os.path.isfile(exe):
            return exe
    except Exception:  # noqa: BLE001 - not installed or no binary for this platform
        pass
    import shutil

    return shutil.which("ffmpeg")


def video_info(path: str) -> dict:
    """Length (s), width and height of a video from its header - no decoding.
    dur is -1 when it can't be read, so it isn't retried on every scan."""
    dur = mp4_duration(path) if os.path.splitext(path)[1].lower() in (".mp4", ".mov", ".m4v", ".3gp") else None
    cap = cv2.VideoCapture(path)
    try:
        if not cap.isOpened():
            return {"dur": dur or -1, "w": 0, "h": 0}
        if dur is None:
            fps = cap.get(cv2.CAP_PROP_FPS) or 0
            n = cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0
            # some phones store the time base (e.g. 90000) where the frame rate should be
            dur = round(n / fps, 2) if 0 < fps <= 1000 and n > 0 else -1
        return {"dur": dur, "w": int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), "h": int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))}
    finally:
        cap.release()


def video_jpeg(path: str, size: int, quality=78) -> bytes:
    """A frame about a second in (or 10 % in for very short clips) as a JPEG."""
    cap = cv2.VideoCapture(path)
    try:
        if not cap.isOpened():
            raise OSError("can't open video")
        fps = cap.get(cv2.CAP_PROP_FPS) or 30
        fps = fps if fps <= 1000 else 30  # see video_info
        n = cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0
        target = min(fps, n * 0.1) if n else 0
        if target >= 1:
            cap.set(cv2.CAP_PROP_POS_FRAMES, int(target))
        ok, frame = cap.read()
        if not ok:
            cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
            ok, frame = cap.read()
        if not ok:
            raise OSError("no frame")
    finally:
        cap.release()
    im = Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
    im.thumbnail((size, size))
    b = io.BytesIO()
    im.save(b, "JPEG", quality=quality)
    return b.getvalue()


class ThumbCache:
    def __init__(self):
        self.dir = os.path.join(data_dir(), "thumbs")
        os.makedirs(self.dir, exist_ok=True)

    def get(self, path: str) -> bytes:
        import hashlib

        key = hashlib.sha1(path.encode("utf-8")).hexdigest()
        f = os.path.join(self.dir, key[:2], key + ".jpg")
        if os.path.exists(f):
            with open(f, "rb") as fh:
                return fh.read()
        data = video_jpeg(path, 360, 72) if is_video(path) else image_jpeg(path, 360, 72)
        os.makedirs(os.path.dirname(f), exist_ok=True)
        with open(f, "wb") as fh:
            fh.write(data)
        return data


# ---------------------------------------------------------------- file actions

SIDECARS = {".json", ".xmp", ".aae"}
LIVE_MAX = 4.0  # seconds: an iPhone Live Photo clip is about 3 s


class _Companions:
    """Files that belong to a photo and should go where it goes: its Live Photo clip
    (IMG_1.MOV beside IMG_1.HEIC) and its .json / .xmp / .aae sidecar files."""

    def __init__(self):
        self.dirs: dict[str, tuple[dict, dict]] = {}

    def _index(self, d):
        if d not in self.dirs:
            stems, named = {}, {}
            try:
                names = os.listdir(d)
            except OSError:
                names = []
            for n in names:
                low = n.lower()
                stem, ext = os.path.splitext(low)
                stems.setdefault(stem, set()).add(n)
                if ext in SIDECARS:  # IMG_1.jpg.json, IMG_1.jpg.supplemental-metadata.json
                    parts = stem.split(".")
                    for k in range(1, len(parts) + 1):
                        named.setdefault(".".join(parts[:k]), set()).add(n)
            self.dirs[d] = stems, named
        return self.dirs[d]

    def of(self, path: str) -> list[str]:
        d, name = os.path.split(path)
        stem, ext = os.path.splitext(name.lower())
        if ext not in PHOTO_EXTS and ext not in VIDEO_EXTS and ext not in (".heic", ".heif", ".gif"):
            return []
        stems, named = self._index(d)
        out = set(named.get(name.lower(), ()))  # carries this file's full name, so it's only his
        same = {n for n in stems.get(stem, ()) if n != name}
        side = {n for n in same if os.path.splitext(n)[1].lower() in SIDECARS}
        rest = same - side
        clips = set()
        if ext not in VIDEO_EXTS:
            clips = {n for n in rest if is_video(n) and 0 < (mp4_duration(os.path.join(d, n)) or 0) <= LIVE_MAX}
        if not rest - clips:  # shared by name only: stay while another photo or video uses them
            out |= side | clips
        for c in clips & out:
            out |= named.get(c.lower(), set())
        return [os.path.join(d, n) for n in sorted(out)]

    def moved(self, path: str):
        d, name = os.path.split(path)
        if d in self.dirs:
            stems, named = self.dirs[d]
            parts = os.path.splitext(name.lower())[0].split(".")
            stems.get(".".join(parts), set()).discard(name)
            for k in range(1, len(parts) + 1):
                named.get(".".join(parts[:k]), set()).discard(name)


class _Batch:
    """Records finished moves every few files, so History is right even if the app
    is closed or the job is stopped half way."""

    def __init__(self, lib, kind, status, progress=None, cancel=None):
        self.lib, self.kind, self.status = lib, kind, status
        self.batch = int(time.time() * 1000)
        self.progress, self.cancel = progress, cancel
        self.pending, self.count, self.failed = [], 0, []
        self.along, self.left = set(), []  # companion files that went too / could not go
        self._comp = _Companions()
        self.flushed = time.time()

    def stopped(self) -> bool:
        return bool(self.cancel and self.cancel.is_set())

    def run(self, paths, act, guard=None):
        """act(path) -> new path. guard(path) -> why it must stay, or None. Companion files
        follow their photo; they're logged for Undo but not counted as photos."""
        for i, p in enumerate(paths):
            if self.stopped():
                break
            if p in self.along:  # selected itself, and already gone with its photo
                self.along.discard(p)
                self.count += 1
            else:
                try:
                    why = guard(p) if guard else None
                    if why:
                        raise RuntimeError(why)
                    extra = self._comp.of(p)
                    self.ok(p, act(p))
                    self._comp.moved(p)
                    for c in extra:
                        try:
                            why = guard(c) if guard else None
                            if why:
                                raise RuntimeError(why)
                            self.ok(c, act(c), along=True)
                            self._comp.moved(c)
                        except Exception as e:  # noqa: BLE001
                            self.left.append({"path": c, "error": str(e)})
                except Exception as e:  # noqa: BLE001
                    self.fail(p, e)
            self.step(i + 1, len(paths))
        return self.result()

    def ok(self, orig, dest, along=False):
        self.pending.append((orig, dest))
        if along:
            self.along.add(orig)
        else:
            self.count += 1
        if len(self.pending) >= 200 or time.time() - self.flushed > 2:
            self.flush()

    def fail(self, path, err):
        self.failed.append({"path": path, "error": str(err)})

    def step(self, i, total):
        if self.progress:
            self.progress(i, total)

    def flush(self):
        if self.pending:
            _log_moves(self.lib, self.batch, self.pending, self.kind)
            self.lib.set_status([o for o, _ in self.pending], self.status)
            self.pending = []
        self.flushed = time.time()

    def result(self):
        self.flush()
        return {"moved": self.count, "failed": self.failed, "batch": self.batch, "stopped": self.stopped(),
                "along": len(self.along), "left": self.left}


def move_to_todelete(lib: Library, root: str, paths: list[str], progress=None, cancel=None, guard=None):
    """Move files into <root>/_ToDelete keeping their sub-folders. Never deletes.
    progress(done, total) is called after each file; setting `cancel` stops after the current one."""
    def act(p):
        rel = os.path.relpath(p, root)
        if rel.startswith(".."):
            raise ValueError("outside the scanned folder")
        dest = os.path.join(root, TODELETE, rel)
        if os.path.exists(dest):
            raise FileExistsError("already in _ToDelete")
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        os.replace(p, dest)  # same folder tree, so a fast rename (server-side on a NAS)
        return dest

    return _Batch(lib, "move", "moved", progress, cancel).run(paths, act, guard)


def recycle(lib: Library, paths: list[str], progress=None, cancel=None, guard=None):
    from send2trash import send2trash

    def act(p):
        send2trash(p)
        return ""

    return _Batch(lib, "recycle", "recycled", progress, cancel).run(paths, act, guard)


def _todelete_files(root: str):
    """All files under <root>/_ToDelete as (path, size), deepest folders included."""
    out, stack = [], [os.path.join(root, TODELETE)]
    while stack:
        d = stack.pop()
        try:
            with os.scandir(d) as it:
                for e in it:
                    if e.is_dir(follow_symlinks=False):
                        stack.append(e.path)
                    else:
                        try:
                            out.append((e.path, e.stat(follow_symlinks=False).st_size))
                        except OSError:
                            out.append((e.path, 0))
        except OSError:
            pass
    return out


def todelete_info(root: str):
    files = _todelete_files(root)
    return {"files": len(files), "bytes": sum(s for _, s in files),
            "exists": os.path.isdir(os.path.join(root, TODELETE))}


class _TrashBatch(_Batch):
    """Restores or deletes single files from _ToDelete, and takes them out of History."""

    def __init__(self, lib, root, restore, progress, cancel):
        super().__init__(lib, "", "", progress, cancel)
        self.root, self.top, self.restore = root, os.path.join(root, TODELETE), restore
        with lib.lock:
            self.origs = dict(lib.db.execute("SELECT dest, original FROM moves WHERE kind='move' ORDER BY id"))
        self.dirs = set()

    def act(self, p):
        rel = os.path.relpath(p, self.top)
        if not under_any(os.path.normpath(p), [self.top]) or rel == ".":
            raise ValueError("not in _ToDelete")
        self.dirs.add(os.path.dirname(p))
        if not self.restore:
            _remove(p)
            return ""
        orig = self.origs.get(p) or os.path.join(self.root, rel)  # same sub-folders, also if put there by hand
        if os.path.exists(orig):
            raise FileExistsError("a file is already at the original location")
        os.makedirs(os.path.dirname(orig), exist_ok=True)
        os.replace(p, orig)
        return orig

    def flush(self):
        if self.pending:
            with self.lib.lock, self.lib.db:
                self.lib.db.executemany("DELETE FROM moves WHERE kind='move' AND dest=?", [(p,) for p, _ in self.pending])
            if self.restore:
                self.lib.set_status([o for _, o in self.pending], "")
            self.pending = []
        self.flushed = time.time()

    def result(self):
        for d in sorted(self.dirs, key=len, reverse=True):  # tidy up folders that are empty now
            while under_any(d, [self.top]):
                try:
                    os.rmdir(d)
                except OSError:
                    break
                d = os.path.dirname(d)
        return super().result()


def restore_todelete(lib: Library, root: str, paths: list[str], progress=None, cancel=None):
    """Put single files from _ToDelete back where they came from. Never overwrites."""
    b = _TrashBatch(lib, os.path.normpath(root), True, progress, cancel)
    return b.run(paths, b.act)


def delete_todelete(lib: Library, root: str, paths: list[str], progress=None, cancel=None):
    """Permanently delete single files from _ToDelete (after the user confirmed)."""
    b = _TrashBatch(lib, os.path.normpath(root), False, progress, cancel)
    return b.run(paths, b.act)


class TrashIndex:
    """The photos and videos in _ToDelete, read from disk each time summary() is called."""

    def __init__(self, lib: Library):
        self.lib = lib
        self._cache: dict[str, list] = {}

    def summary(self, root: str) -> dict:
        root = os.path.normpath(root)
        top = os.path.join(root, TODELETE)
        with self.lib.lock:
            moves = {d: (o, a) for d, o, a in self.lib.db.execute(
                "SELECT dest, original, at FROM moves WHERE kind='move' ORDER BY id")}
            known = {r[0]: r[1:] for r in self.lib.db.execute(
                "SELECT path, w, h, taken, dur FROM fingerprints WHERE root=? AND status='moved'", (root,))}
        items, other = [], 0
        for p, size in _todelete_files(root):
            ext = os.path.splitext(p)[1].lower()
            kind = "video" if ext in VIDEO_EXTS else "image" if ext in PHOTO_EXTS or ext in (".gif", ".heic", ".heif") else None
            if not kind:
                other += 1
                continue
            rel = os.path.relpath(p, top)
            orig, at = moves.get(p, (os.path.join(root, rel), None))
            w, h, taken, dur = known.get(orig, (0, 0, None, None))
            items.append({"path": p, "rel": rel, "kind": kind, "size": size, "w": w, "h": h, "taken": taken,
                          "dur": dur if dur and dur > 0 else None, "at": at, "why": ""})
        self._cache[root] = items
        cats = {k: {"files": 0, "bytes": 0} for k in ("image", "video")}
        for i in items:
            cats[i["kind"]]["files"] += 1
            cats[i["kind"]]["bytes"] += i["size"]
        return {"cats": cats, "other": other, "scanned": 1, "reachable": os.path.isdir(root)}

    def page(self, root: str, cat="", sort="new", offset=0, limit=120) -> dict:
        root = os.path.normpath(root)
        if root not in self._cache:
            self.summary(root)
        key = {"size": lambda i: (-i["size"], i["path"]), "name": lambda i: i["path"].lower()}.get(
            sort, lambda i: (-(i["at"] or 0), i["path"].lower()))
        its = sorted((i for i in self._cache[root] if not cat or i["kind"] == cat), key=key)
        return {"total": len(its), "bytes": sum(i["size"] for i in its), "items": its[offset:offset + limit]}


def _remove(p: str):
    import stat

    try:
        os.remove(p)
    except PermissionError:
        os.chmod(p, stat.S_IWRITE)  # read-only file
        os.remove(p)


def empty_todelete(lib: Library, root: str, progress=None, cancel=None):
    """Permanently delete everything in <root>/_ToDelete (after the user confirmed).
    Deleted files leave History, since they can't be undone any more."""
    top = os.path.join(root, TODELETE)
    files = _todelete_files(root)
    total = len(files)
    if progress:
        progress(0, total)
    deleted, freed, failed, gone = 0, 0, [], []

    def forget():
        if gone:
            with lib.lock, lib.db:
                lib.db.executemany("DELETE FROM moves WHERE kind='move' AND dest=?", [(g,) for g in gone])
            gone.clear()

    for i, (p, size) in enumerate(files):
        if cancel and cancel.is_set():
            break
        try:
            _remove(p)
            deleted += 1
            freed += size
            gone.append(p)
        except FileNotFoundError:
            gone.append(p)
        except Exception as e:  # noqa: BLE001
            failed.append({"path": p, "error": str(e)})
        if len(gone) >= 200:
            forget()
        if progress:
            progress(i + 1, total)
    forget()
    # remove the now-empty folders, deepest first, then _ToDelete itself
    for d, _, _ in os.walk(top, topdown=False):
        try:
            os.rmdir(d)
        except OSError:
            pass
    return {"deleted": deleted, "bytes": freed, "failed": failed, "stopped": bool(cancel and cancel.is_set())}


class FileJob:
    """Runs one move / recycle / undo at a time in the background and reports progress."""

    def __init__(self):
        self._lock = threading.Lock()
        self._cancel = threading.Event()
        self._st = {"running": False, "kind": "", "done": 0, "total": 0, "result": None}
        self._eta = Eta(30)

    def start(self, kind: str, total: int, fn) -> bool:
        """fn(progress, cancel) -> result dict. Returns False if a job is already running."""
        with self._lock:
            if self._st["running"]:
                return False
            self._cancel.clear()
            self._eta = Eta(30)
            self._st = {"running": True, "kind": kind, "done": 0, "total": total, "result": None}

        def progress(done, tot):
            self._st["done"], self._st["total"] = done, tot
            self._eta.update(done)

        def run():
            try:
                res = fn(progress, self._cancel)
            except Exception as e:  # noqa: BLE001
                res = {"moved": 0, "restored": 0, "failed": [{"path": "", "error": str(e)}], "batch": None}
            self._st.update(running=False, result=res)

        threading.Thread(target=run, daemon=True).start()
        return True

    def stop(self):
        self._cancel.set()

    def status(self):
        s = dict(self._st)
        if s["running"]:
            s["eta"] = self._eta.left(s["done"], s["total"])
            s["elapsed"] = self._eta.elapsed()
            r = self._eta.rate()
            s["rate"] = round(r * 60) if r else None
        return s


def _log_moves(lib, batch, pairs, kind):
    with lib.lock, lib.db:
        lib.db.executemany("INSERT INTO moves(batch,original,dest,kind,at) VALUES(?,?,?,?,?)",
                           [(batch, o, d, kind, time.time()) for o, d in pairs])


def history(lib: Library):
    with lib.lock:
        rows = lib.db.execute(
            "SELECT batch, kind, COUNT(*), MIN(at) FROM moves GROUP BY batch ORDER BY batch DESC LIMIT 30"
        ).fetchall()
    return [{"batch": b, "kind": k, "count": c, "at": a} for b, k, c, a in rows]


def undo_count(lib: Library, batch: int) -> int:
    with lib.lock:
        return lib.db.execute("SELECT COUNT(*) FROM moves WHERE batch=?", (batch,)).fetchone()[0]


def undo(lib: Library, batch: int, progress=None, cancel=None):
    with lib.lock:
        rows = lib.db.execute("SELECT id, original, dest, kind FROM moves WHERE batch=?", (batch,)).fetchall()
    restored, failed = 0, []
    for i, (mid, orig, dest, kind) in enumerate(rows):
        if cancel and cancel.is_set():
            break
        if progress and i:
            progress(i, len(rows))
        if kind != "move":
            failed.append({"path": orig, "error": "restore this one from the Recycle Bin"})
            continue
        try:
            if os.path.exists(orig):
                raise FileExistsError("a file is already at the original location")
            os.makedirs(os.path.dirname(orig), exist_ok=True)
            os.replace(dest, orig)
            with lib.lock, lib.db:
                lib.db.execute("DELETE FROM moves WHERE id=?", (mid,))
            lib.set_status([orig], "")
            restored += 1
        except Exception as e:  # noqa: BLE001
            failed.append({"path": orig, "error": str(e)})
    if progress and rows:
        progress(len(rows), len(rows))
    return {"restored": restored, "failed": failed, "stopped": bool(cancel and cancel.is_set())}
