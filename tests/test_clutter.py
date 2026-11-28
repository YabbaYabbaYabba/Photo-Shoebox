"""Clutter rules (messenger pictures, screenshots, auto-made creations, no camera info).

    python -m pytest tests     or     python tests/test_clutter.py"""
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from photoshoebox import clutter, engine  # noqa: E402

R = r"\\NAS\Photos"
CAM, DATE = "samsung SM-G973F", "2024:05:01 10:00:00"

CASES = [
    # (relative path, kind, camera, taken) -> category or None
    (r"2018\IMG-20180115-WA0011.jpg", "image", None, None, "messenger"),
    (r"2018\VID-20180920-WA0001.mp4", "video", None, None, "messenger"),
    (r"2024\WhatsApp Image 2024-05-01 at 10.00.00.jpeg", "image", None, None, "messenger"),
    (r"Phone\WhatsApp\Media\WhatsApp Images\holiday.jpg", "image", CAM, DATE, "messenger"),
    (r"2020\viber_image_2020-01-01_10-00-00.jpg", "image", None, None, "messenger"),
    (r"2021\photo_2021-03-04_12-00-00.jpg", "image", None, None, "messenger"),
    (r"2019\FB_IMG_1550000000000.jpg", "image", None, None, "messenger"),
    (r"2019\received_1234567890123.jpeg", "image", None, None, "messenger"),
    (r"2022\signal-2022-01-01-100000.jpg", "image", None, None, "messenger"),
    (r"2025\DCIM\Screenshots\Screenshot_20250519_223149.jpg", "image", None, DATE, "screenshot"),
    (r"2025\Screenshot_20250408_084008_WhatsApp.jpg", "image", None, None, "screenshot"),  # a screenshot, not a forward
    (r"2018\Screen Shot 2018-12-13 at 11.51.07.png", "image", None, None, "screenshot"),
    (r"2019\20190711_154537-ANIMATION.gif", "image", None, None, "auto"),
    (r"2014\IMG_2230-MOTION.gif", "image", None, None, "auto"),
    (r"2019\IMG_20190121_080713-EFFECTS.jpg", "image", CAM, DATE, "auto"),
    (r"2019\MOVIE(12).mp4", "video", None, None, "auto"),
    (r"2014\IMG_1451.JPG", "image", None, None, "nocamera"),
    # real camera photos and videos are never clutter
    (r"2019\20190820_143905.jpg", "image", CAM, DATE, None),
    (r"2019\20190820_143905.mp4", "video", None, None, None),  # videos have no camera info in the scan
    (r"2014\IMG_1451.JPG", "image", None, DATE, None),
    # folder names must match whole: a trip to Signal Hill is not the Signal app
    (r"Signal Hill trip\DSC_0001.JPG", "image", CAM, DATE, None),
    (r"Signal Hill trip\DSC_0002.JPG", "image", None, None, "nocamera"),
    (r"Whatsappening party\IMG_1.jpg", "image", CAM, DATE, None),
]


def test_classify():
    bad = []
    for rel, kind, cam, taken, want in CASES:
        got = clutter.classify(os.path.join(R, rel), kind, cam, taken, R)
        if (got[0] if got else None) != want:
            bad.append((rel, want, got))
    assert not bad, bad


def test_index_keep_and_moves():
    with tempfile.TemporaryDirectory() as tmp:
        lib = engine.Library(os.path.join(tmp, "library.db"))
        try:
            _check_index(lib)
        finally:
            lib.db.close()


def _check_index(lib):
    rows = [(os.path.join(R, rel), R, kind, 1000 + i, cam, taken)
            for i, (rel, kind, cam, taken, _) in enumerate(CASES)]
    with lib.db:
        lib.db.executemany("INSERT OR REPLACE INTO fingerprints(path, root, kind, size, camera, taken)"
                           " VALUES(?,?,?,?,?,?)", rows)
    ci = clutter.ClutterIndex(lib)
    s = ci.summary(R)
    assert s["scanned"] == len({r[0] for r in rows})
    assert {k: v["files"] for k, v in s["cats"].items()} == {"messenger": 9, "screenshot": 3, "auto": 4, "nocamera": 1}, s
    page = ci.page(R, "messenger", "size", 0, 3)
    assert page["total"] == 9 and len(page["items"]) == 3
    assert page["items"][0]["size"] >= page["items"][1]["size"] >= page["items"][2]["size"]
    assert page["items"][0]["rel"].startswith("2022")  # relative to the library folder

    shot = os.path.join(R, r"2018\Screen Shot 2018-12-13 at 11.51.07.png")
    ci.keep([shot])
    assert ci.summary(R)["cats"]["screenshot"]["files"] == 2
    ci.keep([shot], on=False)
    assert ci.summary(R)["cats"]["screenshot"]["files"] == 3

    fb = os.path.join(R, r"2019\FB_IMG_1550000000000.jpg")
    lib.set_status([fb], "moved")  # moved to _ToDelete -> no longer listed
    assert ci.summary(R)["cats"]["messenger"]["files"] == 8


if __name__ == "__main__":
    test_classify()
    test_index_keep_and_moves()
    print("OK")
