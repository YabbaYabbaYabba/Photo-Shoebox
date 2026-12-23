"""Things that must never go wrong: losing a saved scan, skipping photos, removing the
last copy, leaving companion files behind.

    python -m pytest tests     or     python tests/test_safety.py"""
import os
import shutil
import sys
import tempfile
import time

import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)


def photo(path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    cv2.imwrite(path, np.random.randint(0, 255, (90, 120, 3), np.uint8))


def touch(path):
    with open(path, "w") as f:
        f.write("{}")


def scan(sc, root):
    assert sc.start(root)
    while sc.status()["running"]:
        time.sleep(0.02)
    return sc.status()


def run(tmp):
    os.environ["SHOEBOX_DATA"] = os.path.join(tmp, "data")
    from photoshoebox import dupes, engine
    from photoshoebox.app import Api
    from test_videos import make_clip

    api = Api()
    lib, ds, bs = api._lib, api._dscanner, engine.Scanner(api._lib, workers=2)

    def count(root, where="1=1", table="fingerprints"):
        return lib.db.execute(f"SELECT COUNT(*) FROM {table} WHERE root=? AND {where}", (root,)).fetchone()[0]

    # --- pause and resume reads every photo
    root = os.path.join(tmp, "lib")
    for i in range(40):
        photo(os.path.join(root, "a" if i % 2 else "b", f"p{i}.jpg"))
    real = dupes.fingerprint

    def slow(p):
        time.sleep(0.05)
        return real(p)
    dupes.fingerprint = slow
    ds.start(root)
    while ds.status()["done"] < 3:
        time.sleep(0.01)
    ds.stop()
    while ds.status()["running"]:
        time.sleep(0.02)
    dupes.fingerprint = real
    left = count(root, "sha1 IS NULL")
    assert left > 0 and ds.status()["phase"] == "stopped"
    st = scan(ds, root)
    assert st["total"] == left and count(root, "sha1 IS NULL") == 0, st
    assert scan(ds, root)["total"] == 0

    # --- NAS off: nothing saved is lost, for both scans; also for an empty mount point
    assert scan(bs, root)["phase"] == "done"
    lib.db.execute("UPDATE photos SET score=NULL WHERE path LIKE '%p0.jpg'")
    lib.db.commit()
    os.rename(root, root + "_off")
    for empty in (False, True):
        if empty:
            os.makedirs(root)
        for sc in (ds, bs):
            st = scan(sc, root)
            assert st["phase"] == "failed" and "Nothing saved was changed" in st["message"], st
        assert count(root) == 40 and count(root, table="photos") == 40
    os.rmdir(root)
    os.rename(root + "_off", root)

    # --- one folder that can't be listed keeps its records; a deleted photo goes from both lists
    os.remove(os.path.join(root, "a", "p1.jpg"))
    scandir, bad = os.scandir, os.path.join(root, "b")

    def flaky(d="."):
        if os.path.normpath(str(d)) == bad:
            raise OSError(64, "The specified network name is no longer available", str(d))
        return scandir(d)
    os.scandir = flaky
    try:
        assert scan(ds, root)["phase"] == "done" and scan(bs, root)["phase"] == "done"
    finally:
        os.scandir = scandir
    assert count(root) == 39 and count(root, table="photos") == 39 - 1  # p0 (unscored, in b) waits for a retry
    scan(bs, root)
    assert count(root, "score IS NOT NULL", "photos") == 39

    # --- moved photos survive a blur rescan, so Undo brings them back into the list
    p3 = os.path.join(root, "a", "p3.jpg")
    r = engine.move_to_todelete(lib, root, [p3])
    scan(bs, root)
    assert engine.undo(lib, r["batch"])["restored"] == 1
    assert p3 in [i["path"] for i in lib.query(root, 1e9, limit=99)["items"]]

    # --- a dropped connection isn't remembered as "unreadable" (photos and videos)
    root = os.path.join(tmp, "drop")
    for i in range(5):
        photo(os.path.join(root, f"p{i}.jpg"))
    make_clip(os.path.join(root, "v.mp4"), 2)
    info = engine.video_info

    def gone(p):
        raise OSError("network name no longer available")
    dupes.fingerprint = engine.video_info = gone
    st = scan(ds, root)
    dupes.fingerprint, engine.video_info = real, info
    assert st["errors"] == 6 and "6 files could not be read" in st["message"], st
    st = scan(ds, root)
    assert st["errors"] == 0 and count(root, "err IS NOT NULL OR (sha1 IS NULL AND dur IS NULL)") == 0, st

    # --- duplicates: the keeper must still be there, for moving and for the Recycle Bin
    root = os.path.join(tmp, "dup")
    photo(os.path.join(root, "x.jpg"))
    shutil.copy2(os.path.join(root, "x.jpg"), os.path.join(root, "x copy.jpg"))
    scan(ds, root)
    m = api._dupes.groups(root)[0]["members"]
    keep, extra = m[0]["path"], m[1]["path"]
    assert api.start_recycle(root, [keep, extra], True)["refused"]
    os.rename(keep, keep + ".away")
    r = api.move_dupes(root, [extra])
    assert r["moved"] == 0 and "missing" in r["failed"][0]["error"] and os.path.exists(extra), r
    assert api.start_recycle(root, [extra], True)["started"]
    while api.job_status()["running"]:
        time.sleep(0.02)
    assert api.job_status()["result"]["moved"] == 0 and os.path.exists(extra)
    os.rename(keep + ".away", keep)
    assert api.move_dupes(root, [extra])["moved"] == 1

    # --- companions follow their photo, and only theirs
    root = os.path.join(tmp, "comp")
    j = lambda n: os.path.join(root, n)  # noqa: E731
    for n in ("IMG_1.JPG", "IMG_2.JPG", "IMG_3.JPG", "IMG_3.PNG", "IMG_10.JPG"):
        photo(j(n))
    make_clip(j("IMG_1.MOV"), 2.5)
    make_clip(j("IMG_2.MOV"), 9)  # a normal video that happens to share the name
    side = ["IMG_1.JPG.json", "IMG_1.JPG.supplemental-metadata.json", "IMG_1.aae", "IMG_1.MOV.json",
            "IMG_10.JPG.json", "IMG_3.xmp", "IMG_3.JPG.json", "IMG_1.txt.bak"]
    for n in side:
        touch(j(n))
    before = sorted(os.listdir(root))
    scan(ds, root)
    # the clip is selected too: counted once as a file of its own
    r = engine.move_to_todelete(lib, root, [j("IMG_1.JPG"), j("IMG_1.MOV"), j("IMG_2.JPG"), j("IMG_3.JPG")])
    assert r["moved"] == 4 and r["along"] == 5 and not r["failed"] and not r["left"], r
    assert sorted(os.listdir(root)) == sorted(["_ToDelete", "IMG_2.MOV", "IMG_3.PNG", "IMG_3.xmp", "IMG_10.JPG",
                                               "IMG_10.JPG.json", "IMG_1.txt.bak"]), os.listdir(root)
    assert count(root, "status='moved'") == 4
    assert engine.undo(lib, r["batch"])["restored"] == 9
    assert sorted(n for n in os.listdir(root) if n != "_ToDelete") == before
    r = engine.move_to_todelete(lib, root, [j("IMG_3.JPG"), j("IMG_3.PNG")])  # last user of the name takes it
    assert not os.path.exists(j("IMG_3.xmp")) and r["along"] == 2, r

    # --- a clip that follows its photo must not be the last copy of a video
    root = os.path.join(tmp, "last")
    photo(j("main/A.JPG"))
    os.makedirs(j("album"))
    shutil.copy2(j("main/A.JPG"), j("album/A.JPG"))
    make_clip(j("album/A.MOV"), 2.5)
    shutil.copy2(j("album/A.MOV"), j("main/B.MOV"))
    scan(ds, root)
    r = api.move_dupes(root, [os.path.normpath(j("main/B.MOV")), os.path.normpath(j("album/A.JPG"))])
    assert r["moved"] == 2 and len(r["left"]) == 1 and os.path.exists(j("album/A.MOV")), r

    # --- 100 % zoom gets the original, not the 2400 px version; sizes are after rotation
    from PIL import Image
    import io
    from urllib.parse import quote
    from urllib.request import urlopen
    root = os.path.join(tmp, "zoom")
    os.makedirs(root)
    im = Image.fromarray(np.random.randint(0, 255, (300, 400, 3), np.uint8)).resize((3200, 2400))
    ex = Image.Exif()
    ex[0x0112] = 6  # stored lying down, shown upright
    im.save(j("up.jpg"), exif=ex)
    im.save(j("scan.tif"))
    im.save(j("really a png.jpg"), "PNG")
    b = api.image_base()

    def fetch(name, orig):
        with urlopen(f"{b['base']}/full?t={b['token']}&p={quote(j(name))}{'&orig=1' if orig else ''}") as r:
            return r.headers["Content-Type"], r.read()
    assert api.image_size(j("up.jpg")) == {"w": 2400, "h": 3200} and api.image_size(j("nope.jpg")) is None
    assert Image.open(io.BytesIO(fetch("up.jpg", False)[1])).size == (1800, 2400)
    with open(j("up.jpg"), "rb") as f:
        assert fetch("up.jpg", True) == ("image/jpeg", f.read())
    ct, data = fetch("scan.tif", True)
    assert ct == "image/jpeg" and Image.open(io.BytesIO(data)).size == (3200, 2400)
    assert fetch("really a png.jpg", True)[0] == "image/png"

    # --- bursts: the sharpest frame is suggested, only when the comparison is fair
    def fr(n, score, w=4000, dh=0, sha=None, ext="jpg"):
        return {"path": rf"X:\b\{n}.{ext}", "kind": "image", "size": 1000, "sha1": sha or n, "w": w, "h": w * 3 // 4,
                "dhash": (0x9A5C3E71B2D48F06 ^ dh) - (1 << 63), "taken": "2024:01:01 10:00:00", "camera": None,
                "err": None, "score": score}

    def first(*rows):
        g = dupes.find_groups(list(rows))
        assert len(g) == 1 and g[0]["type"] == "similar", g
        assert not any(m["role"] == "extra" for m in g[0]["members"]) and g[0]["saving"] == 0
        return os.path.splitext(g[0]["members"][0]["path"])[0][-1], g[0]["sharpest"], [m["why"] for m in g[0]["members"]]
    assert first(fr("a", 100), fr("b", 300, dh=1), fr("c", 280, dh=2)) == (
        "b", True, ["sharpest of 3", "less sharp", "about as sharp"])
    assert first(fr("a", 100), fr("b", 105, dh=1))[0] == "a"                      # a tiny lead isn't enough
    assert first(fr("a", 100), fr("b", None, dh=1))[:2] == ("a", False)           # not checked for blur
    assert first(fr("a", 100), fr("b", 900, dh=1, ext="heic"))[:2] == ("a", False)
    assert first(fr("a", 100), fr("b", 200, dh=1), fr("c", 9000, w=1000, dh=3))[0] == "b"  # a small copy never wins
    # the same through the real scans: a blurred frame loses to the sharp one
    root = os.path.join(tmp, "burst")
    os.makedirs(root)
    im = cv2.resize(np.random.randint(0, 255, (12, 16, 3), np.uint8), (1600, 1200), interpolation=cv2.INTER_NEAREST)
    cv2.imwrite(j("a.jpg"), cv2.GaussianBlur(im, (0, 0), 6))
    cv2.imwrite(j("b.jpg"), im)
    from PIL import Image
    for n, s in (("a", 1), ("b", 2)):
        ex = Image.Exif()
        ex.get_ifd(0x8769)[36867] = f"2024:01:01 10:00:0{s}"
        Image.open(j(n + ".jpg")).save(j(n + "2.jpg"), exif=ex, quality=95)
        os.remove(j(n + ".jpg"))
    scan(ds, root)
    assert api.dupe_summary(root)["unscored"] == 2 and not api._dupes.groups(root)[0]["sharpest"]
    scan(bs, root)
    g = api._dupes.groups(root)[0]
    assert g["type"] == "similar" and g["sharpest"] and g["members"][0]["path"] == j("b2.jpg"), g
    assert api.dupe_summary(root)["unscored"] == 0 and api.dupe_suggested(root) == []

    # --- _ToDelete: list, put back and delete single photos with what belongs to them
    root = os.path.join(tmp, "bin")
    for n in ("a/P1.JPG", "a/P2.JPG", "b/P3.JPG", "b/P4.JPG"):
        photo(j(n))
    make_clip(j("a/P1.MOV"), 2.5)
    for n in ("a/P1.JPG.json", "b/P3.xmp"):
        touch(j(n))
    scan(ds, root)
    norm = lambda n: os.path.normpath(j(n))  # noqa: E731
    r = engine.move_to_todelete(lib, root, [norm("a/P1.JPG"), norm("b/P3.JPG"), norm("b/P4.JPG")])
    assert r["moved"] == 3 and r["along"] == 3
    photo(j("_ToDelete/c/own.jpg"))  # put there by hand
    s = api.trash_summary(root)
    assert s["cats"]["image"]["files"] == 4 and s["cats"]["video"]["files"] == 1 and s["other"] == 2 and s["reachable"], s
    pg = api.trash_items(root)
    assert pg["total"] == 5 and pg["items"][-1]["at"] is None and pg["items"][0]["w"], pg
    assert [i["kind"] for i in api.trash_items(root, "video")["items"]] == ["video"]
    t = lambda n: norm("_ToDelete/" + n)  # noqa: E731
    # nothing outside _ToDelete can be deleted, whatever is asked
    bad = [norm("a/P2.JPG"), t("../a/P2.JPG"), os.path.join(root, "_ToDelete", "..", "a", "P2.JPG")]
    x = engine.delete_todelete(lib, root, bad)
    assert x["moved"] == 0 and len(x["failed"]) == 3 and os.path.exists(j("a/P2.JPG")), x
    # never overwrites
    photo(j("b/P4.JPG"))
    x = engine.restore_todelete(lib, root, [t("a/P1.JPG"), t("b/P4.JPG"), t("c/own.jpg")])
    assert x["moved"] == 2 and x["along"] == 2 and "already" in x["failed"][0]["error"], x
    assert all(os.path.exists(j(n)) for n in ("a/P1.JPG", "a/P1.MOV", "a/P1.JPG.json", "c/own.jpg", "_ToDelete/b/P4.JPG"))
    assert not os.path.exists(j("_ToDelete/a")) and not os.path.exists(j("_ToDelete/c"))
    assert count(root, "status='moved'") == 2 and engine.undo_count(lib, r["batch"]) == 3
    x = engine.delete_todelete(lib, root, [t("b/P3.JPG")])
    assert x["moved"] == 1 and x["along"] == 1 and engine.undo_count(lib, r["batch"]) == 1, x
    assert os.listdir(j("_ToDelete/b")) == ["P4.JPG"] and not os.path.exists(j("b/P3.JPG"))
    engine.delete_todelete(lib, root, [t("b/P4.JPG")])
    assert not os.path.exists(j("_ToDelete")) and os.path.exists(j("b/P4.JPG"))
    assert api.trash_items(root)["total"] == 5  # pages stay as they were at the last summary
    assert api.trash_summary(root)["cats"]["image"]["files"] == 0 and api.trash_items(root)["total"] == 0
    assert not api.trash_summary(root + "_gone")["reachable"]

    # --- network folders, also when mapped to a letter
    assert engine.is_network(r"\\NAS\Photos") and not engine.is_network(tmp)
    if os.name == "nt":
        import ctypes
        kind = ctypes.windll.kernel32.GetDriveTypeW
        try:
            ctypes.windll.kernel32.GetDriveTypeW = lambda d: 4 if d == "Z:\\" else 3
            assert engine.is_network("Z:\\Photos") and not engine.is_network("C:\\Photos")
        finally:
            ctypes.windll.kernel32.GetDriveTypeW = kind
    lib.db.close()


def test_safety():
    with tempfile.TemporaryDirectory() as tmp:
        run(tmp)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        run(tmp)
    print("OK")
