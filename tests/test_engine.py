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
    os.environ["SHOEBOX_DATA"] = os.path.join(tmp, "data")
    sys.path.insert(0, ROOT_DIR)
    from photoshoebox import engine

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

    # background move with progress; Stop after 2 files keeps History right
    many = [i["path"] for i in blurry["items"][:6]]
    job, seen = engine.FileJob(), []

    def slow_move(prog, cancel):
        def p(done, total):
            seen.append((done, total))
            prog(done, total)
            if done == 2:
                cancel.set()
        return engine.move_to_todelete(lib, root, many, p, cancel)

    assert job.start("move", len(many), slow_move)
    while job.status()["running"]:
        time.sleep(0.05)
    jr = job.status()["result"]
    assert jr["stopped"] and jr["moved"] == 2 and seen == [(1, 6), (2, 6)], (jr, seen)
    assert [os.path.exists(p) for p in many] == [False, False, True, True, True, True]
    assert engine.undo_count(lib, jr["batch"]) == 2
    assert job.start("undo", 2, lambda prog, cancel: engine.undo(lib, jr["batch"], prog, cancel))
    while job.status()["running"]:
        time.sleep(0.05)
    assert job.status()["result"]["restored"] == 2 and all(os.path.exists(p) for p in many)

    # emptying _ToDelete deletes for good, removes the folder and clears those moves from History
    r2 = engine.move_to_todelete(lib, root, many[3:])
    info = engine.todelete_info(root)
    assert info["files"] == 3 and info["bytes"] > 0, info
    steps = []
    e = engine.empty_todelete(lib, root, lambda d, t: steps.append((d, t)))
    assert e["deleted"] == 3 and e["bytes"] == info["bytes"] and not e["failed"], e
    assert steps[0] == (0, 3) and steps[-1] == (3, 3)
    assert not os.path.exists(os.path.join(root, engine.TODELETE))
    assert engine.undo_count(lib, r2["batch"]) == 0
    assert engine.todelete_info(root) == {"files": 0, "bytes": 0, "exists": False}
    blurry["total"] -= 3

    lib.set_status(paths[:1], "keep")
    assert lib.query(root, 100, limit=500)["total"] == blurry["total"] - 1
    assert lib.query(root, 100, show_kept=True, limit=500)["total"] == blurry["total"]
    assert engine.ThumbCache().get(paths[0])[:2] == bytes([0xFF, 0xD8])  # JPEG
    lib.db.close()
    return blurry["total"], [round(i["score"]) for i in blurry["items"]]


def test_migrate_from_blur_finder():
    sys.path.insert(0, ROOT_DIR)
    from photoshoebox import engine

    with tempfile.TemporaryDirectory() as tmp:
        os.makedirs(os.path.join(tmp, "BlurFinder"))
        old = engine.Library(os.path.join(tmp, "BlurFinder", "library.db"))
        old.add(r"X:\Photos", [(r"X:\Photos\a.jpg", 12.0, 10.0, 100, 80, "", 1, 1)])
        old.db.close()
        saved = os.environ.pop("SHOEBOX_DATA", None), os.environ.get("LOCALAPPDATA")
        os.environ["LOCALAPPDATA"] = tmp
        try:
            d = engine.data_dir()
            lib = engine.Library(os.path.join(d, "library.db"))
            assert d == os.path.join(tmp, "PhotoShoebox")
            assert lib.roots()[0]["count"] == 1
            lib.db.close()
            assert os.path.isfile(os.path.join(tmp, "BlurFinder", "library.db"))  # old copy left alone
        finally:
            if saved[0]:
                os.environ["SHOEBOX_DATA"] = saved[0]
            os.environ["LOCALAPPDATA"] = saved[1] or ""


def test_engine():
    with tempfile.TemporaryDirectory() as tmp:
        run(tmp)


if __name__ == "__main__":
    test_migrate_from_blur_finder()
    with tempfile.TemporaryDirectory() as tmp:
        print("OK", run(tmp))
