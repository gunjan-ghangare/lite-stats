#!/usr/bin/env python3
"""Build an extensions.gnome.org zip without the zip binary."""

import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "lite-stats.zip"
# Runtime files only. README, tests, and packaging/dev config stay out of the zip.
FILES = [
    "metadata.json",
    "extension.js",
    "prefs.js",
    "parsers.js",
    "sampler.js",
    "stylesheet.css",
    "LICENSE",
    "schemas/org.gnome.shell.extensions.lite-stats.gschema.xml",
]

def main() -> None:
    if OUT.exists():
        OUT.unlink()
    with zipfile.ZipFile(OUT, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for rel in FILES:
            archive.write(ROOT / rel, rel)
    print(OUT)


if __name__ == "__main__":
    main()
