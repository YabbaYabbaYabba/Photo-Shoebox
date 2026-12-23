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
