"""Videos: length from the header, frame thumbnails, Live Photo / short clip groups,
and streaming with HTTP Range (generated test clips, no real videos needed).

    python -m pytest tests     or     python tests/test_videos.py"""
import os
import sys
import tempfile
import time
import urllib.request

import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))


def make_clip(path, seconds, fps=10, size=(160, 120)):
    w = cv2.VideoWriter(path, cv2.VideoWriter_fourcc(*"mp4v"), fps, size)
    for i in range(int(seconds * fps)):
        frame = np.full((size[1], size[0], 3), (i * 7) % 255, np.uint8)
        cv2.putText(frame, str(i), (10, 60), cv2.FONT_HERSHEY_SIMPLEX, 1, (0, 0, 255), 2)
        w.write(frame)
    w.release()


def run(tmp):
    os.environ["SHOEBOX_DATA"] = os.path.join(tmp, "data")
    from photoshoebox import dupes, engine, images, videos

    root = os.path.join(tmp, "Videos")
    os.makedirs(os.path.join(root, "2024"))
    clips = {"2024/IMG_0001.MOV": 2.5,   # Live Photo clip: a photo of the same name is next to it
             "2024/VID_0002.mp4": 1.5,   # accidental short clip
             "2024/VID_0003.mp4": 12.0}  # normal video
    for rel, s in clips.items():
        make_clip(os.path.join(root, rel), s)
    cv2.imwrite(os.path.join(root, "2024", "IMG_0001.JPG"), np.full((120, 160, 3), 128, np.uint8))

    info = engine.video_info(os.path.join(root, "2024", "VID_0003.mp4"))
    assert abs(info["dur"] - 12.0) < 0.2 and (info["w"], info["h"]) == (160, 120), info
    jpg = engine.video_jpeg(os.path.join(root, "2024", "VID_0003.mp4"), 360)
    assert jpg[:2] == b"\xff\xd8"

    lib = engine.Library()
    sc = dupes.DupeScanner(lib)
    sc.start(root)
    while sc.status()["running"]:
        time.sleep(0.1)
    assert sc.status()["phase"] == "done", sc.status()

    vi = videos.VideoIndex(lib)
    s = vi.summary(root)
    assert s["no_length"] == 0 and s["cats"]["all"]["files"] == 3, s
    by = {v["rel"].replace("\\", "/"): v for v in vi.page(root)["items"]}
    assert by["2024/IMG_0001.MOV"]["cat"] == "live", by
    assert by["2024/VID_0002.mp4"]["cat"] == "short"
    assert by["2024/VID_0003.mp4"]["cat"] == "" and abs(by["2024/VID_0003.mp4"]["dur"] - 12) < 0.2
    assert [v["rel"][-8:] for v in vi.page(root, sort="long")["items"]][0] == "0003.mp4"

    # a second scan reads nothing again
    sc.start(root)
    while sc.status()["running"]:
        time.sleep(0.1)
    assert sc.status()["total"] == 0, sc.status()

    # thumbnails of videos come from a frame; the player gets byte ranges
    th = engine.ThumbCache()
    assert th.get(os.path.join(root, "2024", "VID_0003.mp4"))[:2] == b"\xff\xd8"
    srv = images.ImageServer(th)
    p = os.path.join(root, "2024", "VID_0003.mp4")
    url = f"{srv.base}/video?t={srv.token}&p={urllib.request.quote(p)}"
    whole = open(p, "rb").read()
    req = urllib.request.Request(url, headers={"Range": "bytes=100-199"})
    with urllib.request.urlopen(req) as r:
        assert r.status == 206 and r.headers["Content-Range"] == f"bytes 100-199/{len(whole)}"
        assert r.read() == whole[100:200]
    with urllib.request.urlopen(url) as r:
        assert r.status == 200 and r.read() == whole
    bad = f"{srv.base}/video?t={srv.token}&p={urllib.request.quote(os.path.join(root, '2024', 'IMG_0001.JPG'))}"
    try:
        urllib.request.urlopen(bad)
        raise AssertionError("served a non-video")
    except urllib.error.HTTPError as e:
        assert e.code == 404
    try:
        urllib.request.urlopen(url.replace(srv.token, "wrong"))
        raise AssertionError("served without the token")
    except urllib.error.HTTPError as e:
        assert e.code == 403
    # codec from the header: OpenCV writes MPEG-4 Part 2, which the built-in player can't
    # show, so the viewer goes straight to a converted preview
    assert engine.mp4_video_codec(p) == "mp4v"
    assert engine.mp4_video_codec(os.path.join(root, "2024", "IMG_0001.JPG")) is None
    if engine.ffmpeg_exe():
        from photoshoebox.app import Api

        probe = Api().video_probe(p)
        assert probe["codec"] == "mp4v" and not probe["native"] and probe["convert"], probe
        # the converted preview is a playable H.264 MP4, also when started part-way in
        for ss in ("0", "6"):
            with urllib.request.urlopen(url + "&tx=1&ss=" + ss) as r:
                assert r.status == 200 and r.headers["Content-Type"] == "video/mp4"
                data = r.read()
            assert data[4:8] == b"ftyp", data[:16]
            out = os.path.join(tmp, f"preview{ss}.mp4")
            with open(out, "wb") as f:
                f.write(data)
            cap = cv2.VideoCapture(out)
            ok, frame = cap.read()
            n = 0
            while cap.read()[0]:
                n += 1
            cap.release()
            assert ok and frame.shape[:2] == (120, 160), (ok, None if frame is None else frame.shape)
            assert (n > 100) if ss == "0" else (30 < n < 80), (ss, n)  # 12 s at 10 fps; from 6 s about half
    lib.db.close()
    return s


def test_videos():
    with tempfile.TemporaryDirectory() as tmp:
        run(tmp)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        print("OK", run(tmp)["cats"])
