#!/usr/bin/env python3
"""Render a Homebrew Cask formula for Klear from release version & SHA-256 digests."""
from __future__ import annotations

import argparse
from pathlib import Path


def render_cask_text(version: str, arm64_sha: str, x86_64_sha: str) -> str:
    clean_ver = str(version or "").strip().lstrip("vV")
    if not clean_ver:
        raise ValueError("version must not be empty")
    arm_sha = str(arm64_sha or "").strip().lower()
    x86_sha = str(x86_64_sha or "").strip().lower()
    if len(arm_sha) != 64 or len(x86_sha) != 64:
        raise ValueError("arm64 and x86_64 SHA-256 digests must each be 64 hex chars")

    return (
        f'cask "klear" do\n'
        f'  arch arm: "arm64", intel: "x86_64"\n'
        f"\n"
        f'  version "{clean_ver}"\n'
        f'  sha256 arm:   "{arm_sha}",\n'
        f'         intel: "{x86_sha}"\n'
        f"\n"
        f'  url "https://github.com/dluci8441-a11y/Klear/releases/download/v#{{version}}/Klear-v#{{version}}-#{{arch}}.dmg"\n'
        f'  name "Klear"\n'
        f'  desc "Safe, reversible macOS cleaner and space organizer with zero permanent deletes"\n'
        f'  homepage "https://github.com/dluci8441-a11y/Klear"\n'
        f"\n"
        f'  depends_on macos: ">= :monterey"\n'
        f"\n"
        f'  app "Klear.app"\n'
        f"\n"
        f"  zap trash: [\n"
        f'    "~/Library/Application Support/Klear",\n'
        f'    "~/Library/Logs/Klear",\n'
        f'    "~/Library/Caches/com.klear.app",\n'
        f'    "~/Library/WebKit/com.klear.app",\n'
        f'    "~/Library/Preferences/com.klear.app.plist",\n'
        f'    "~/Library/Saved Application State/com.klear.app.savedState",\n'
        f"  ]\n"
        f"\n"
        f"  caveats <<~EOS\n"
        f"    Klear community builds are ad-hoc signed rather than notarized with a paid Apple Developer ID.\n"
        f"    If macOS Gatekeeper blocks launch, remove the quarantine attribute once:\n"
        f"      xattr -dr com.apple.quarantine /Applications/Klear.app\n"
        f"  EOS\n"
        f"end\n"
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="Generate Homebrew Cask formula for Klear")
    parser.add_argument("--version", required=True, help="Release version, e.g. 1.2.0 or v1.2.0")
    parser.add_argument("--arm64-sha", required=True, help="SHA-256 hex digest for arm64 DMG")
    parser.add_argument("--x86_64-sha", required=True, help="SHA-256 hex digest for x86_64 DMG")
    parser.add_argument("--out", default="", help="Output file path (prints to stdout if omitted)")
    args = parser.parse_args()

    cask_src = render_cask_text(args.version, args.arm64_sha, args.x86_64_sha)
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(cask_src, encoding="utf-8")
    else:
        print(cask_src, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
