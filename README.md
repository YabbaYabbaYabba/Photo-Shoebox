# Photo Shoebox

*Formerly Blur Finder.* A small Windows app that finds the **blurry** and **duplicate** photos – plus messenger pictures, screenshots, accidental video clips and other clutter – in a big photo library (on your PC or a NAS), lets you review them side by side, and moves the ones you pick out of the way — safely and reversibly.

![Reviewing blurry photos](docs/review.jpg)

## Features

- **Scans whole libraries** — tens of thousands of JPG, PNG, WebP and iPhone HEIC photos, local or on a network share (`\\NAS\Photos`). Uses all CPU cores.
- **Time left** — every scan shows an estimate, the clock time it should finish, time elapsed and current speed. It is worked out from the last minute or so, so it adapts when a folder of big files or a busy NAS slows things down.
- **Pause and resume** — scores are saved as it goes; close the app and it carries on where it stopped. "Scan for new" only looks at photos added since.
- **Smart blur score** — each photo is split into a 4×4 grid and only the *sharpest* part counts, so portraits with a sharp face and a soft background aren't flagged.
- **One slider** — drag the blur cut-off and the grid and histogram update live, blurriest first. Filter by folder, sort by name or size.
- **Inspect before you decide** — double-click for a full-screen view, click to zoom to 100 % where you clicked – the original at its real size – scroll to zoom further and drag to move around. Keyboard: `←` `→` browse, `D` select, `K` keep, `Space` zoom, `Esc` close.
- **Nothing is deleted** — selected photos move to a `_ToDelete` folder inside the library, keeping their sub-folders, with a progress bar and time left for big batches (Stop at any time; what was moved so far stays in History). Every move can be undone from History. When you're sure, **⋯ → Empty _ToDelete folder…** deletes it for good, also with a progress bar (or use the Recycle Bin option for local folders).
- **Nothing left behind** — a photo's Live Photo clip and its `.json`, `.xmp` or `.aae` files move and come back together with it.
- **Keeps your place** — after moving, keeping or undoing, the list stays where you were.
- **Keep** — mark photos you want to keep (e.g. a plain blue sky that only *looks* soft) and they won't show up again.
- **Private** — runs only on your PC. No account, no internet, no uploads.
- macOS-style look – translucent sidebar, segmented tabs, glass controls – in light and dark mode.

![Inspecting a photo](docs/viewer.jpg)

## Duplicates

The **Duplicates** tab finds copies of the same photo and suggests which one to keep.

![Reviewing duplicates](docs/duplicates.jpg)

| Type | What it is | Pre-selected? |
| --- | --- | --- |
| Identical | byte-for-byte copies (photos and videos) | yes – all but one |
| Lower quality copies | the same picture saved smaller, more compressed or re-saved by an app (messengers, downloads, edits) | yes – all but the best |
| Similar shots | near-identical photos taken moments apart – bursts, including several frames in the same second – and look-alike screenshots or documents | no – you pick; the sharpest is suggested |
| Name case clash | `IMG_1.JPG` and `IMG_1.jpg` in one folder on a NAS; Windows can only open one of them, so they're listed to sort out on the NAS itself | never |

- The suggested keeper (green) has the most pixels, then a capture date, then the larger file. Between identical copies it keeps the one in the bigger folder – your main library rather than a stray copy in an album.
- **Compare** (or double-click) shows two copies side by side; zoom and drag move both together, so you can check the same detail in each. The larger size is marked green. Keys: `←` `→` other copies and groups, `1` `2` select left or right, `S` swap, `Space` 100 %, `Esc` close.
- **Bursts** — if the photos were also checked for blur, the sharpest frame is suggested to keep, and **Select others** picks the rest of that group. Frames are only compared when they have about the same size and file type.
- **Select suggested**, review, then **Move to _ToDelete** – the same safe, undoable move as for blurry photos. The app refuses to move every copy of a photo.
- **Not duplicates** hides a group for good. **Export list…** saves everything as a CSV.
- Matching uses a perceptual hash (dHash) of each photo after EXIF rotation, plus the capture time to tell edited copies from burst shots. Each photo is read once; re-scans only read new or changed files.

## Clutter

The **Clutter** tab lists pictures that tend to pile up in a phone backup, using the data from the duplicate scan (nothing is read twice):

| Group | What it finds |
| --- | --- |
| Messenger | pictures and videos saved from WhatsApp (`IMG-20180115-WA0011.jpg`, WhatsApp folders), Viber, Telegram, Signal and Facebook / Messenger |
| Screenshots | `Screenshot_…`, `Screen Shot …` and anything in a *Screenshots* folder |
| Made by Google Photos | automatic animations, movies, collages and effects (`…-ANIMATION.gif`, `MOVIE(3).mp4`, `…-EFFECTS.jpg`) |
| No camera info | pictures with no camera name and no capture date – downloads, saved or edited pictures, but also some old exports of your own photos |

Nothing is pre-selected: a forwarded photo can be one you want to keep. Pick a group, sort by name or size, select what should go and **Move to _ToDelete**. **Keep** hides a picture from this tab for good.

## Videos

Videos usually take most of the space in a phone backup. The **Videos** tab lists every video with a thumbnail and its length, sorted largest first (or longest, shortest, by name):

| Group | What it finds |
| --- | --- |
| Short clips | under 3 seconds – usually recorded by accident |
| Live Photo clips | the 2–3 second movie an iPhone saves next to a Live Photo (`IMG_1234.MOV` beside `IMG_1234.HEIC`); the photo itself stays |
| Large | over 300 MB |

Double-click to **play** a video before deciding: `Space` plays and pauses, `M` mutes, drag the bar to jump. Videos the built-in player can't show – iPhone HEVC on a PC without the HEVC extension (where it used to play only the sound), and `.avi`, `.wmv`, `.mts` – are converted on the fly to a 1280 px H.264 preview with the bundled ffmpeg and marked *Preview converted for playback*. The original file isn't touched. If even that fails, there's an **Open in video player** button. Lengths are read from each video's header during the duplicate scan, so it's quick even on a NAS; libraries scanned with an older version show a **Read video lengths** button.

## _ToDelete

The **_ToDelete** tab shows everything you moved out of the way, last moved first. Look at photos or play videos, then **Put back** single ones where they came from, or **Delete permanently**. **Empty…** deletes everything in the folder. Files that belong to a photo go with it.

## Download

Grab `PhotoShoebox.exe` from the [Releases](../../releases) page and run it — no install needed. Requires Windows 10 or 11 (uses the built-in Microsoft Edge WebView2 runtime).

Windows SmartScreen may warn about an unsigned app the first time; choose **More info → Run anyway**.

## How the score works

The score is the variance of the Laplacian (a standard measure of edge sharpness) on the photo resized to 1024 px, taken from the sharpest of 16 tiles. Lower means blurrier. As a rough guide:

| Score | Usually |
| --- | --- |
| under 40 | clearly blurry or shaken |
| 40 – 100 | soft — worth a look |
| over 150 | sharp |

Very plain scenes (fog, sky, calm water, a white wall) also score low because they have few edges, so always review before removing.

## Command line

```powershell
PhotoShoebox.exe --scan "\\NAS\Photos"
```

Scans (or continues scanning) a folder for blur without opening a window — handy as a scheduled task. Use `--dupes` instead of `--scan` to look for duplicates. Results show up next time you open the app.

Scores, thumbnails and settings are kept in `%LOCALAPPDATA%\PhotoShoebox`.

> Photo Shoebox was called **Blur Finder** up to v1.0. On first start it copies your existing scores and settings from `%LOCALAPPDATA%\BlurFinder`; the old folder is left as it was and can be deleted.

## Run from source

```powershell
pip install -r requirements.txt
python run.py
```

Tests (generate demo photos, scan, move, undo):

```powershell
python tests/test_engine.py
python tests/test_dupes.py
python tests/test_videos.py
python tests/test_clutter.py
python tests/test_safety.py
```

Build the single-file exe:

```powershell
pip install pyinstaller
pyinstaller PhotoShoebox.spec
```

`tools/dev_server.py` serves the UI in a normal browser for development, and `tools/make_demo.py` generates synthetic demo photos (used for the screenshots above).

## Built with

Python · OpenCV · Pillow + pillow-heif · ffmpeg (imageio-ffmpeg) · pywebview (Edge WebView2) · plain HTML/CSS/JS

## License

MIT
