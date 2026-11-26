"""Blur Finder desktop window: pywebview shell + a JS-callable API."""
from __future__ import annotations

import json
import os
import subprocess
import sys

import webview

from . import __version__, engine
from .images import ImageServer


def resource(*parts):
    base = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(base, *parts)


class Api:
    def __init__(self):
        self._lib = engine.Library()
        self._scanner = engine.Scanner(self._lib)
        self._thumbs = engine.ThumbCache()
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

    # -- review
    def histogram(self, root):
        return self._lib.histogram(root)

    def folders(self, root, threshold):
        return self._lib.folders(root, float(threshold))

    def query(self, root, threshold, folder="", show_kept=False, sort="score", offset=0, limit=120):
        return self._lib.query(root, float(threshold), folder, bool(show_kept), sort, int(offset), int(limit))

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

    def reveal(self, path):
        subprocess.Popen(["explorer", "/select,", os.path.normpath(path)])
        return True

    def open_folder(self, path):
        if os.path.isdir(path):
            os.startfile(path)  # noqa: S606 - user's own folder
        return True


def headless_scan(folder: str) -> int:
    """BlurFinder.exe --scan <folder>: scan without opening a window (e.g. a scheduled task)."""
    import time

    lib = engine.Library()
    sc = engine.Scanner(lib)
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
    api = Api()
    window = webview.create_window(
        "Blur Finder", url=resource("ui", "index.html"), js_api=api,
        width=1320, height=860, min_size=(820, 560), background_color="#16161a",
    )
    api._window = window
    webview.start(debug="--debug" in sys.argv)
