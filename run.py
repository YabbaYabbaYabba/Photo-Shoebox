"""Entry point (also used by PyInstaller)."""
import multiprocessing

if __name__ == "__main__":
    multiprocessing.freeze_support()
    from photoshoebox.app import main

    main()
