# Photo Shoebox

*Formerly Blur Finder.* A small Windows app that finds the **blurry** and **duplicate** photos in a big photo library (on your PC or a NAS), lets you review them side by side, and moves the ones you pick out of the way — safely and reversibly.

![Reviewing blurry photos](docs/review.jpg)

## Features

- **Scans whole libraries** — tens of thousands of JPG, PNG, WebP and iPhone HEIC photos, local or on a network share (`\\NAS\Photos`). Uses all CPU cores.
- **Time left** — every scan shows an estimate, the clock time it should finish, time elapsed and current speed. It is worked out from the last minute or so, so it adapts when a folder of big files or a busy NAS slows things down.
- **Pause and resume** — scores are saved as it goes; close the app and it carries on where it stopped. "Scan for new" only looks at photos added since.
- **Smart blur score** — each photo is split into a 4×4 grid and only the *sharpest* part counts, so portraits with a sharp face and a soft background aren't flagged.
- **One slider** — drag the blur cut-off and the grid and histogram update live, blurriest first. Filter by folder, sort by name or size.
- **Inspect before you decide** — double-click for a full-screen view, click to zoom to 100 % where you clicked. Keyboard: `←` `→` browse, `D` select, `K` keep, `Space` zoom, `Esc` close.
- **Nothing is deleted** — selected photos move to a `_ToDelete` folder inside the library, keeping their sub-folders, with a progress bar and time left for big batches (Stop at any time; what was moved so far stays in History). Every move can be undone from History. When you're sure, **⋯ → Empty _ToDelete folder…** deletes it for good, also with a progress bar (or use the Recycle Bin option for local folders).
- **Keep** — mark photos you want to keep (e.g. a plain blue sky that only *looks* soft) and they won't show up again.
- **Private** — runs only on your PC. No account, no internet, no uploads.
- Light and dark mode.

![Inspecting a photo](docs/viewer.jpg)

## Duplicates

The **Duplicates** tab finds copies of the same photo and suggests which one to keep.

![Reviewing duplicates](docs/duplicates.jpg)

| Type | What it is | Pre-selected? |
| --- | --- | --- |
| Identical | byte-for-byte copies (photos and videos) | yes – all but one |
| Lower quality copies | the same picture saved smaller, more compressed or re-saved by an app (messengers, downloads, edits) | yes – all but the best |
| Similar shots | near-identical photos taken moments apart – bursts, including several frames in the same second – and look-alike screenshots or documents | no – you pick |
| Name case clash | `IMG_1.JPG` and `IMG_1.jpg` in one folder on a NAS; Windows can only open one of them, so they're listed to sort out on the NAS itself | never |

- The suggested keeper (green) has the most pixels, then a capture date, then the larger file. Between identical copies it keeps the one in the bigger folder – your main library rather than a stray copy in an album.
- **Select suggested**, review, then **Move to _ToDelete** – the same safe, undoable move as for blurry photos. The app refuses to move every copy of a photo.
- **Not duplicates** hides a group for good. **Export list…** saves everything as a CSV.
- Matching uses a perceptual hash (dHash) of each photo after EXIF rotation, plus the capture time to tell edited copies from burst shots. Each photo is read once; re-scans only read new or changed files.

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
```

Build the single-file exe:

```powershell
pip install pyinstaller
pyinstaller PhotoShoebox.spec
```

`tools/dev_server.py` serves the UI in a normal browser for development, and `tools/make_demo.py` generates synthetic demo photos (used for the screenshots above).

## Built with

Python · OpenCV · Pillow + pillow-heif · pywebview (Edge WebView2) · plain HTML/CSS/JS

## License

MIT
