"""Duplicate finder test on generated demo photos.

    python -m pytest tests     or     python tests/test_dupes.py"""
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
    from photoshoebox import dupes, engine
    from photoshoebox.app import Api

    photos = os.path.join(tmp, "Family Photos")
    subprocess.run([sys.executable, os.path.join(ROOT_DIR, "tools", "make_demo.py"), photos, "--dupes"], check=True)
    root = os.path.normpath(photos)

    api = Api()
    api.start_dupe_scan(root)
    while api.dupe_status()["running"]:
        time.sleep(0.2)
    st = api.dupe_status()
    assert st["phase"] == "done" and st["done"] == 70 + 3 + 3 + 2 and st["errors"] == 0, st

    s = api.dupe_summary(root)["types"]
    assert s["exact"]["groups"] == 3 and s["exact"]["files"] == 3, s
    assert s["same"]["groups"] == 3 and s["same"]["files"] == 3, s
    assert s["similar"]["groups"] == 1, s

    same = api.dupe_groups(root, "same")["groups"]
    for g in same:  # the full-size original is the one to keep, the small copy goes
        best = [m for m in g["members"] if m["role"] == "best"][0]
        extra = [m for m in g["members"] if m["role"] == "extra"][0]
        assert best["w"] == 1600 and extra["w"] == 800 and "Shared with me" in extra["path"], g
    for g in api.dupe_groups(root, "exact")["groups"]:  # keep the copy in the main year folder
        best = [m for m in g["members"] if m["role"] == "best"][0]
        assert "Photos from 2021" in best["path"], g
    sim = api.dupe_groups(root, "similar")["groups"][0]
    assert all(m["role"] in ("best", "review") for m in sim["members"])

    # refuses to remove every copy
    exact = api.dupe_groups(root, "exact")["groups"][0]
    allp = [m["path"] for m in exact["members"]]
    r = api.move_dupes(root, allp)
    assert r["refused"] and all(os.path.exists(p) for p in allp)

    sugg = [x["path"] for x in api.dupe_suggested(root)]
    assert len(sugg) == 6
    r = api.move_dupes(root, sugg)
    assert r["moved"] == 6 and not r["failed"], r
    assert all(not os.path.exists(p) for p in sugg)
    s = api.dupe_summary(root)["types"]
    assert s["exact"]["groups"] == 0 and s["same"]["groups"] == 0, s

    # a rescan skips _ToDelete and reads nothing new
    api.start_dupe_scan(root)
    while api.dupe_status()["running"]:
        time.sleep(0.2)
    assert api.dupe_status()["total"] == 0
    assert api.dupe_summary(root)["types"]["exact"]["groups"] == 0

    u = engine.undo(api._lib, r["batch"])
    assert u["restored"] == 6
    api.start_dupe_scan(root)
    while api.dupe_status()["running"]:
        time.sleep(0.2)
    assert api.dupe_summary(root)["types"]["same"]["groups"] == 3

    api.dupe_ignore([sim["key"]])
    assert api.dupe_summary(root)["types"]["similar"]["groups"] == 0

    # case clash detection (works on any file system: synthetic rows)
    rows = [{"path": p, "kind": "image", "size": 1, "sha1": None, "w": 0, "h": 0, "dhash": None,
             "taken": None, "camera": None, "err": "case clash"} for p in (r"X:\a\IMG.JPG", r"X:\a\IMG.jpg")]
    g = dupes.find_groups(rows)
    assert len(g) == 1 and g[0]["type"] == "case" and all(m["role"] == "manual" for m in g[0]["members"])

    # burst frames in the same second: same size, slightly different picture -> similar, not same
    def fp(p, w, dh, taken, sha):
        return {"path": p, "kind": "image", "size": 1000, "sha1": sha, "w": w, "h": w * 3 // 4,
                "dhash": dh - (1 << 63), "taken": taken, "camera": None, "err": None}
    t = "2018:07:04 17:23:46"
    base = 0x9A5C3E71B2D48F06
    burst = [fp(r"X:\b\f1.jpg", 4000, base, t, "a"), fp(r"X:\b\f2.jpg", 4000, base ^ 0b11, t, "b")]
    g = dupes.find_groups(burst)
    assert [x["type"] for x in g] == ["similar"], g
    assert not any(m["role"] == "extra" for m in g[0]["members"])
    # a smaller re-saved copy of one frame is still "same"
    g = dupes.find_groups([burst[0], fp(r"X:\s\f1-small.jpg", 1600, base ^ 0b1, None, "c")])
    assert [x["type"] for x in g] == ["same"], g
    # look-alike documents/screenshots of almost the same size are not copies
    doc = [fp(r"X:\d\week1.png", 320, base, None, "d"), fp(r"X:\d\week2.png", 316, base ^ 0b101, None, "e")]
    assert [x["type"] for x in dupes.find_groups(doc)] == ["similar"]
    # ...but a chain small-copy -> two different full-size frames must not be pre-selected
    g = dupes.find_groups(burst + [fp(r"X:\s\f1-small.jpg", 1600, base ^ 0b1, None, "c")])
    assert [x["type"] for x in g] == ["similar"], g

    eta = engine.Eta()
    eta.samples.extend([(0, 0), (10, 100)])
    assert eta.left(100, 1100) == 100
    api._lib.db.close()
    return s


def test_dupes():
    with tempfile.TemporaryDirectory() as tmp:
        run(tmp)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        print("OK", run(tmp))
