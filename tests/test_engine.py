"""End-to-end engine test on generated demo photos (no real photos needed).

    python -m pytest tests     or     python tests/test_engine.py"""
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(HERE)


def run(tmp):
    os.environ["BLURFINDER_DATA"] = os.path.join(tmp, "data")
    sys.path.insert(0, ROOT_DIR)
    from blurfinder import engine

    photos = os.path.join(tmp, "Holiday Photos")
    subprocess.run([sys.executable, os.path.join(ROOT_DIR, "tools", "make_demo.py"), photos], check=True)
    root = os.path.normpath(photos)

    lib = engine.Library()
    sc = engine.Scanner(lib, workers=4)
    sc.start(root)
    while sc.status()["running"]:
        time.sleep(0.2)
    st = sc.status()
    assert st["phase"] == "done" and st["done"] == 70 and st["errors"] == 0, st

    hist = lib.histogram(root)
    assert hist["total"] == 70
    blurry = lib.query(root, 100, limit=500)
    sharp = lib.query(root, 1e9, sort="score", limit=500)["items"][-10:]
    assert 10 <= blurry["total"] <= 40, blurry["total"]
    assert min(s["score"] for s in sharp) > 300

    paths = [i["path"] for i in blurry["items"][:3]]
    r = engine.move_to_todelete(lib, root, paths)
    assert r["moved"] == 3 and not r["failed"]
    assert all(not os.path.exists(p) for p in paths)
    assert lib.query(root, 100, limit=500)["total"] == blurry["total"] - 3

    # rescanning must not pick up photos inside _ToDelete
    sc.start(root)
    while sc.status()["running"]:
        time.sleep(0.2)
    assert sc.status()["total"] == 0

    u = engine.undo(lib, r["batch"])
    assert u["restored"] == 3 and all(os.path.exists(p) for p in paths)
    assert lib.query(root, 100, limit=500)["total"] == blurry["total"]

    lib.set_status(paths[:1], "keep")
    assert lib.query(root, 100, limit=500)["total"] == blurry["total"] - 1
    assert lib.query(root, 100, show_kept=True, limit=500)["total"] == blurry["total"]
    assert engine.ThumbCache().get(paths[0])[:2] == bytes([0xFF, 0xD8])  # JPEG
    lib.db.close()
    return blurry["total"], [round(i["score"]) for i in blurry["items"]]


def test_engine():
    with tempfile.TemporaryDirectory() as tmp:
        run(tmp)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        print("OK", run(tmp))
