"""Generate a folder of synthetic demo photos (some sharp, some blurred) for
testing and README screenshots. No real photos involved.

    python tools/make_demo.py <out_folder>"""
import os
import random
import sys

import cv2
import numpy as np

out = sys.argv[1]
rng = random.Random(7)
np.random.seed(7)
PALETTES = [
    [(235, 206, 160), (96, 160, 230), (70, 120, 60), (40, 70, 40)],     # sky, grass
    [(170, 120, 255), (90, 60, 200), (40, 30, 90), (250, 220, 200)],    # sunset
    [(220, 220, 225), (60, 90, 120), (150, 170, 180), (30, 40, 50)],    # winter
    [(200, 230, 250), (180, 140, 90), (60, 100, 140), (20, 50, 80)],    # beach
]


def scene(w=1600, h=1200):
    pal = rng.choice(PALETTES)
    img = np.zeros((h, w, 3), np.float32)
    horizon = rng.randint(h // 3, h * 2 // 3)
    for y in range(h):
        t = y / h
        c = np.array(pal[0]) * (1 - t) + np.array(pal[1]) * t if y < horizon else np.array(pal[2])
        img[y] = c
    for _ in range(rng.randint(3, 7)):  # hills / buildings
        pts = np.array([[0, h]] + [[x, horizon - rng.randint(0, h // 4)] for x in range(0, w + 200, 200)] + [[w, h]], np.int32)
        cv2.fillPoly(img, [pts], [c * rng.uniform(.6, 1.1) for c in pal[3]])
    for _ in range(rng.randint(8, 20)):  # objects with crisp edges
        x, y, r = rng.randint(0, w), rng.randint(horizon - 100, h), rng.randint(20, 120)
        col = [rng.randint(30, 255) for _ in range(3)]
        if rng.random() < .5:
            cv2.circle(img, (x, y), r, col, -1, cv2.LINE_AA)
        else:
            cv2.rectangle(img, (x, y), (x + r, y + r * 2), col, -1)
            for k in range(y + 10, y + r * 2, 18):
                cv2.line(img, (x + 4, k), (x + r - 4, k), [c * .6 for c in col], 3)
    for _ in range(4000):  # fine texture
        x, y = rng.randint(0, w - 1), rng.randint(horizon, h - 1)
        cv2.line(img, (x, y), (x + rng.randint(-3, 3), y - rng.randint(3, 12)), [c * .7 for c in pal[2]], 1)
    img += np.random.normal(0, 4, img.shape)
    return np.clip(img, 0, 255).astype(np.uint8)


def motion(img, k):
    ker = np.zeros((k, k), np.float32)
    ker[k // 2, :] = 1 / k
    M = cv2.getRotationMatrix2D((k / 2, k / 2), rng.uniform(0, 180), 1)
    ker = cv2.warpAffine(ker, M, (k, k))
    return cv2.filter2D(img, -1, ker / max(ker.sum(), 1e-6))


for year in (2019, 2020, 2021, 2022, 2023):
    d = os.path.join(out, f"Photos from {year}")
    os.makedirs(d, exist_ok=True)
    for i in range(14):
        img = scene()
        kind = rng.random()
        if kind < .2:
            img = cv2.GaussianBlur(img, (0, 0), rng.uniform(6, 14))
        elif kind < .35:
            img = motion(img, rng.randint(25, 60))
        elif kind < .5:
            img = cv2.GaussianBlur(img, (0, 0), rng.uniform(2, 4))
        name = f"IMG_{year}{rng.randint(1, 12):02d}{rng.randint(1, 28):02d}_{1000 + i}.jpg"
        cv2.imwrite(os.path.join(d, name), img, [cv2.IMWRITE_JPEG_QUALITY, 88])

if "--dupes" in sys.argv:
    # duplicates for the duplicate finder: exact copies, smaller re-saved copies, a burst
    import shutil

    from PIL import Image

    src = os.path.join(out, "Photos from 2021")
    picks = sorted(os.listdir(src))[:6]
    albums = os.path.join(out, "Albums", "Summer")
    shared = os.path.join(out, "Albums", "Shared with me")
    os.makedirs(albums, exist_ok=True)
    os.makedirs(shared, exist_ok=True)
    for n in picks[:3]:                                   # exact copies
        shutil.copy2(os.path.join(src, n), os.path.join(albums, n))
    for k, n in enumerate(picks[3:6]):                     # resized + recompressed
        im = Image.open(os.path.join(src, n))
        im.thumbnail((800, 800))
        im.save(os.path.join(shared, f"IMG-2021070{k}-WA000{k}.jpg"), quality=60)
    burst = scene()
    for k in range(2):                                     # burst: near-identical, 1 s apart
        im = Image.fromarray(cv2.cvtColor(np.clip(burst.astype(int) + k * 2, 0, 255).astype(np.uint8), cv2.COLOR_BGR2RGB))
        ex = Image.Exif()
        ex.get_ifd(0x8769)[36867] = f"2023:08:14 18:22:0{k}"
        im.save(os.path.join(out, "Photos from 2023", f"IMG_20230814_18220{k}.jpg"), quality=90, exif=ex)
print("done", out)
