"""Generate macOS .icns icon for Klear from assets/Klear.png using iconutil."""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path


def build_icns(assets_dir: Path) -> Path:
    png_1024 = assets_dir / "Klear.png"
    if not png_1024.is_file():
        raise FileNotFoundError(f"Missing canonical Klear icon source: {png_1024}")
    iconset_dir = assets_dir / "Klear.iconset"
    icns_path = assets_dir / "Klear.icns"

    if iconset_dir.exists():
        shutil.rmtree(iconset_dir)
    iconset_dir.mkdir(parents=True, exist_ok=True)

    specs = [
        (16, "icon_16x16.png"),
        (32, "icon_16x16@2x.png"),
        (32, "icon_32x32.png"),
        (64, "icon_32x32@2x.png"),
        (128, "icon_128x128.png"),
        (256, "icon_128x128@2x.png"),
        (256, "icon_256x256.png"),
        (512, "icon_256x256@2x.png"),
        (512, "icon_512x512.png"),
        (1024, "icon_512x512@2x.png"),
    ]
    try:
        for px, fname in specs:
            subprocess.run(
                ["sips", "-z", str(px), str(px), str(png_1024), "--out", str(iconset_dir / fname)],
                check=True,
                capture_output=True,
            )

        subprocess.run(
            ["iconutil", "-c", "icns", str(iconset_dir), "-o", str(icns_path)],
            check=True,
            capture_output=True,
        )
    finally:
        shutil.rmtree(iconset_dir, ignore_errors=True)
    return icns_path


if __name__ == "__main__":
    root = Path(__file__).resolve().parent.parent
    out = build_icns(root / "assets")
    print(f"Generated macOS app icon: {out}")
