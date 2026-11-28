# PyInstaller spec:  pyinstaller PhotoShoebox.spec
from PyInstaller.utils.hooks import collect_all

datas = [("photoshoebox/ui", "ui")]
binaries, hidden = [], []
for pkg in ("webview", "pillow_heif", "imageio_ffmpeg"):  # imageio_ffmpeg: ffmpeg.exe for video previews
    d, b, h = collect_all(pkg)
    datas += d; binaries += b; hidden += h

a = Analysis(["run.py"], datas=datas, binaries=binaries, hiddenimports=hidden + ["clr"],
             excludes=["tkinter", "matplotlib", "pytest", "IPython"])
pyz = PYZ(a.pure)
exe = EXE(pyz, a.scripts, a.binaries, a.datas, name="PhotoShoebox", icon="assets/icon.ico",
          console=False, upx=False)
