"""Photo Shoebox desktop window: pywebview shell + a JS-callable API."""
from __future__ import annotations

import json
import os
import subprocess
import sys

import webview

from . import __version__, clutter, dupes, engine, videos
from .images import ImageServer


def resource(*parts):
    base = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(base, *parts)


class Api:
    def __init__(self):
        self._lib = engine.Library()
        self._scanner = engine.Scanner(self._lib)
        self._dscanner = dupes.DupeScanner(self._lib)
        self._dupes = dupes.DupeIndex(self._lib)
        self._clutter = clutter.ClutterIndex(self._lib)
        self._videos = videos.VideoIndex(self._lib)
        self._trash = engine.TrashIndex(self._lib)
        self._thumbs = engine.ThumbCache()
        self._job = engine.FileJob()
        self._window: webview.Window | None = None
        self._images: ImageServer | None = None
        self._settings_path = os.path.join(engine.data_dir(), "settings.json")

    # -- settings
    def get_settings(self):
        try:
            with open(self._settings_path, encoding="utf-8") as f:
                s = json.load(f)
        except (OSError, ValueError):
            s = {}
        s.setdefault("threshold", 100)
        s.setdefault("theme", "system")
        s["version"] = __version__
        s["heic"] = engine.HEIF
        return s

    def save_settings(self, patch: dict):
        s = self.get_settings()
        s.update(patch or {})
        with open(self._settings_path, "w", encoding="utf-8") as f:
            json.dump(s, f, indent=2)
        return s

    # -- library
    def libraries(self):
        return self._lib.roots()

    def pick_folder(self):
        r = self._window.create_file_dialog(webview.FileDialog.FOLDER)
        return r[0] if r else None

    def remove_library(self, root):
        self._lib.remove_root(root)
        return True

    def import_csv(self, root):
        r = self._window.create_file_dialog(webview.FileDialog.OPEN, file_types=("CSV files (*.csv)",))
        if not r:
            return None
        return engine.import_csv(self._lib, r[0], root)

    # -- scan
    def start_scan(self, root):
        return self._scanner.start(root)

    def stop_scan(self):
        self._scanner.stop()
        return True

    def scan_status(self):
        return self._scanner.status()

    # -- duplicates
    def start_dupe_scan(self, root):
        return self._dscanner.start(root)

    def stop_dupe_scan(self):
        self._dscanner.stop()
        return True

    def dupe_status(self):
        return self._dscanner.status()

    def dupe_summary(self, root):
        return self._dupes.summary(root)

    def dupe_groups(self, root, kind="", offset=0, limit=40):
        return self._dupes.page(root, kind, int(offset), int(limit))

    def dupe_suggested(self, root, kinds=("exact", "same")):
        return self._dupes.suggested(root, tuple(kinds))  # [{path, size}]

    def dupe_ignore(self, keys):
        self._dupes.ignore(list(keys))
        return True

    def export_dupes(self, root):
        import csv

        r = self._window.create_file_dialog(webview.FileDialog.SAVE, save_filename="duplicates.csv",
                                            file_types=("CSV files (*.csv)",))
        if not r:
            return None
        out = r if isinstance(r, str) else r[0]
        with open(out, "w", newline="", encoding="utf-8-sig") as f:
            w = csv.writer(f)
            w.writerow(["group", "type", "suggestion", "path", "width", "height", "bytes", "taken", "camera", "why"])
            for i, g in enumerate(self._dupes.groups(root), 1):
                for m in g["members"]:
                    w.writerow([i, g["type"], {"best": "keep", "extra": "remove", "review": "check",
                                               "manual": "on the NAS"}[m["role"]], m["path"], m["w"], m["h"],
                                m["size"], m["taken"] or "", m["camera"] or "", m["why"]])
        return out

    def move_dupes(self, root, paths):
        """Like move, but refuses anything that would remove every copy of a picture
        or touch a case-clash file."""
        refused = self._refuse_dupes(root, paths)
        return refused or engine.move_to_todelete(self._lib, root, paths, guard=self._keeper_guard(root, paths))

    def _keeper_guard(self, root, paths):
        """Checked right before each file goes: a copy that stays must really be on disk
        still, unchanged in size - it may have been deleted elsewhere since the scan. Covers
        every grouped file, because a Live Photo clip that follows its photo can be a keeper."""
        want = set(paths)
        stays: dict[str, list] = {}
        for g in self._dupes.groups(root):
            left = [] if g["type"] == "case" else [(m["path"], m["size"]) for m in g["members"] if m["path"] not in want]
            for m in g["members"]:
                stays.setdefault(m["path"], []).append([x for x in left if x[0] != m["path"]])

        def there(p, size):
            try:
                return os.path.getsize(p) == size
            except OSError:
                return False

        def guard(path):
            if all(any(there(p, s) for p, s in left) for left in stays.get(path, [])):
                return None
            return "the copy to keep is missing or has changed – scan again"

        return guard

    def _refuse_dupes(self, root, paths):
        want = set(paths)
        bad = []
        for g in self._dupes.groups(root):
            ps = [m["path"] for m in g["members"]]
            hit = want.intersection(ps)
            if not hit:
                continue
            if g["type"] == "case":
                bad += sorted(hit)
            elif len(hit) == len(ps):
                bad.append(sorted(hit)[0])
        if bad:
            return {"moved": 0, "batch": None, "refused": True,
                    "failed": [{"path": p, "error": "would remove every copy, or is a case-clash file"} for p in bad]}
        return None

    # -- clutter (messenger pictures, screenshots, ...) - uses the duplicate scan's data
    def clutter_summary(self, root):
        return self._clutter.summary(root)

    def clutter_items(self, root, cat="", sort="name", offset=0, limit=120):
        return self._clutter.page(root, cat, sort, int(offset), int(limit))

    def clutter_keep(self, paths, on=True):
        self._clutter.keep(list(paths), bool(on))
        return len(paths)

    # -- videos - also from the duplicate scan, which reads each video's length
    def video_summary(self, root):
        return self._videos.summary(root)

    def video_items(self, root, cat="", sort="size", offset=0, limit=120):
        return self._videos.page(root, cat, sort, int(offset), int(limit))

    def video_probe(self, path):
        """What the viewer needs before playing: the video codec, its length, and
        whether a converted preview can be made when the built-in player can't show it."""
        ext = os.path.splitext(path)[1].lower()
        codec = engine.mp4_video_codec(path) if ext in (".mp4", ".mov", ".m4v", ".3gp") else None
        dur = engine.mp4_duration(path) if codec else None
        return {"codec": codec, "hevc": codec in engine.HEVC_CODES, "dur": dur,
                # worth trying in the built-in player first (.avi, .wmv, .mts never play there)
                "native": ext in (".mp4", ".mov", ".m4v", ".3gp", ".mkv", ".webm")
                and codec not in ("mp4v", "s263", "h263", "jpeg", "mjpa", "mjpb"),
                "convert": engine.ffmpeg_exe() is not None}

    def open_file(self, path):
        """Open a video in the default player when the built-in one can't play it."""
        if os.path.isfile(path) and engine.is_video(path):
            os.startfile(path)  # noqa: S606 - the user's own video
        return True

    # -- review
    def histogram(self, root):
        return self._lib.histogram(root)

    def folders(self, root, threshold):
        return self._lib.folders(root, float(threshold))

    def query(self, root, threshold, folder="", show_kept=False, sort="score", offset=0, limit=120):
        return self._lib.query(root, float(threshold), folder, bool(show_kept), sort, int(offset), int(limit))

    def image_size(self, path):
        return engine.image_size(path)

    def image_base(self):
        """Where the page loads thumbnails / full images from."""
        if self._images is None:
            self._images = ImageServer(self._thumbs)
        return {"base": self._images.base, "token": self._images.token}

    # -- actions
    def keep(self, paths):
        self._lib.set_status(paths, "keep")
        return len(paths)

    def unkeep(self, paths):
        self._lib.set_status(paths, "")
        return len(paths)

    def move(self, root, paths):
        return engine.move_to_todelete(self._lib, root, paths)

    def recycle(self, paths):
        return engine.recycle(self._lib, paths)

    def history(self):
        return engine.history(self._lib)

    def undo(self, batch):
        return engine.undo(self._lib, int(batch))

    # -- the same actions in the background, with progress (job_status)
    def start_move(self, root, paths, dupes_only=False):
        paths, guard = list(paths), None
        if dupes_only:
            refused = self._refuse_dupes(root, paths)
            if refused:
                return refused
            guard = self._keeper_guard(root, paths)
        ok = self._job.start("move", len(paths),
                             lambda prog, cancel: engine.move_to_todelete(self._lib, root, paths, prog, cancel, guard))
        return {"started": ok}

    def start_recycle(self, root, paths, dupes_only=False):
        paths, guard = list(paths), None
        if dupes_only:
            refused = self._refuse_dupes(root, paths)
            if refused:
                return refused
            guard = self._keeper_guard(root, paths)
        ok = self._job.start("recycle", len(paths),
                             lambda prog, cancel: engine.recycle(self._lib, paths, prog, cancel, guard))
        return {"started": ok}

    def is_network(self, root):
        return engine.is_network(root)

    def start_undo(self, batch):
        batch = int(batch)
        ok = self._job.start("undo", engine.undo_count(self._lib, batch),
                             lambda prog, cancel: engine.undo(self._lib, batch, prog, cancel))
        return {"started": ok}

    def todelete_info(self, root):
        return engine.todelete_info(root)

    def trash_summary(self, root):
        return self._trash.summary(root)

    def trash_items(self, root, cat="", sort="new", offset=0, limit=120):
        return self._trash.page(root, cat, sort, int(offset), int(limit))

    def start_restore(self, root, paths):
        paths = list(paths)
        ok = self._job.start("restore", len(paths),
                             lambda prog, cancel: engine.restore_todelete(self._lib, root, paths, prog, cancel))
        return {"started": ok}

    def start_delete(self, root, paths):
        paths = list(paths)
        ok = self._job.start("delete", len(paths),
                             lambda prog, cancel: engine.delete_todelete(self._lib, root, paths, prog, cancel))
        return {"started": ok}

    def start_empty_todelete(self, root):
        ok = self._job.start("delete", 0,
                             lambda prog, cancel: engine.empty_todelete(self._lib, root, prog, cancel))
        return {"started": ok}

    def job_status(self):
        return self._job.status()

    def stop_job(self):
        self._job.stop()
        return True

    def reveal(self, path):
        subprocess.Popen(["explorer", "/select,", os.path.normpath(path)])
        return True

    def open_folder(self, path):
        if os.path.isdir(path):
            os.startfile(path)  # noqa: S606 - user's own folder
        return True


def headless_scan(folder: str, dupe=False) -> int:
    """PhotoShoebox.exe --scan|--dupes <folder>: scan without opening a window (e.g. a scheduled task)."""
    import time

    lib = engine.Library()
    sc = dupes.DupeScanner(lib) if dupe else engine.Scanner(lib)
    sc.start(folder)
    while sc.status()["running"]:
        time.sleep(0.5)
    st = sc.status()
    with open(os.path.join(engine.data_dir(), "last-scan.json"), "w", encoding="utf-8") as f:
        json.dump(st, f, indent=2)
    return 0 if st["phase"] == "done" else 1


def main():
    if "--scan" in sys.argv:
        sys.exit(headless_scan(sys.argv[sys.argv.index("--scan") + 1]))
    if "--dupes" in sys.argv:
        sys.exit(headless_scan(sys.argv[sys.argv.index("--dupes") + 1], dupe=True))
    api = Api()
    window = webview.create_window(
        "Photo Shoebox", url=resource("ui", "index.html"), js_api=api,
        width=1320, height=860, min_size=(820, 560), background_color="#16161a",
    )
    api._window = window
    webview.start(debug="--debug" in sys.argv)
