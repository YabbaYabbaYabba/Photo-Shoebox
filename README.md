# Blur Finder

A small Windows app that finds the blurry photos in a big photo library (on your PC or a NAS), lets you review them side by side, and moves the ones you pick out of the way — safely and reversibly.

![Reviewing blurry photos](docs/review.jpg)

## Features

- **Scans whole libraries** — tens of thousands of JPG, PNG, WebP and iPhone HEIC photos, local or on a network share (`\\NAS\Photos`). Uses all CPU cores, shows progress and time left.
- **Pause and resume** — scores are saved as it goes; close the app and it carries on where it stopped. "Scan for new" only looks at photos added since.
- **Smart blur score** — each photo is split into a 4×4 grid and only the *sharpest* part counts, so portraits with a sharp face and a soft background aren't flagged.
- **One slider** — drag the blur cut-off and the grid and histogram update live, blurriest first. Filter by folder, sort by name or size.
- **Inspect before you decide** — double-click for a full-screen view, click to zoom to 100 % where you clicked. Keyboard: `←` `→` browse, `D` select, `K` keep, `Space` zoom, `Esc` close.
- **Nothing is deleted** — selected photos move to a `_ToDelete` folder inside the library, keeping their sub-folders. Every move can be undone from History. Delete the folder yourself when you're sure (or use the Recycle Bin option for local folders).
- **Keep** — mark photos you want to keep (e.g. a plain blue sky that only *looks* soft) and they won't show up again.
- **Private** — runs only on your PC. No account, no internet, no uploads.
- Light and dark mode.

![Inspecting a photo](docs/viewer.jpg)

## Download

Grab `BlurFinder.exe` from the [Releases](../../releases) page and run it — no install needed. Requires Windows 10 or 11 (uses the built-in Microsoft Edge WebView2 runtime).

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
BlurFinder.exe --scan "\\NAS\Photos"
```

Scans (or continues scanning) a folder without opening a window — handy as a scheduled task. Results show up next time you open the app.

Scores, thumbnails and settings are kept in `%LOCALAPPDATA%\BlurFinder`.

## Run from source

```powershell
pip install -r requirements.txt
python run.py
```

Tests (generate demo photos, scan, move, undo):

```powershell
python tests/test_engine.py
```

Build the single-file exe:

```powershell
pip install pyinstaller
pyinstaller BlurFinder.spec
```

`tools/dev_server.py` serves the UI in a normal browser for development, and `tools/make_demo.py` generates synthetic demo photos (used for the screenshots above).

## Built with

Python · OpenCV · Pillow + pillow-heif · pywebview (Edge WebView2) · plain HTML/CSS/JS

## License

MIT
