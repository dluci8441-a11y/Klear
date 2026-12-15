"""Render GitHub Release notes for Klear from CHANGELOG.md."""

from __future__ import annotations

import argparse
import re
from pathlib import Path


WEBSITE_URL = "https://dluci8441-a11y.github.io/Klear/"
REPO_URL = "https://github.com/dluci8441-a11y/Klear"


def extract_changelog_section(changelog_text: str, version: str) -> str:
    """Extract the body under `## [X.Y.Z]` from CHANGELOG.md."""
    clean_ver = version.strip().lstrip("v")
    lines = changelog_text.splitlines()
    start_idx: int | None = None
    heading_re = re.compile(rf"^##\s+\[{re.escape(clean_ver)}\](?:\s*-.*)?$")
    for idx, line in enumerate(lines):
        if heading_re.match(line.strip()):
            start_idx = idx + 1
            break
    if start_idx is None:
        return ""

    end_idx = len(lines)
    for idx in range(start_idx, len(lines)):
        if lines[idx].strip().startswith("## ["):
            end_idx = idx
            break

    section_lines = lines[start_idx:end_idx]
    while section_lines and section_lines[0].strip() in ("", "---"):
        section_lines.pop(0)
    while section_lines and section_lines[-1].strip() in ("", "---"):
        section_lines.pop()
    return "\n".join(section_lines).strip()


def render_release_notes(version: str, changelog_path: Path) -> str:
    """Render formatted Markdown Release Notes for a Klear release tag."""
    clean_ver = version.strip().lstrip("v")
    tag = f"v{clean_ver}"
    changelog_text = changelog_path.read_text(encoding="utf-8") if changelog_path.is_file() else ""
    highlights = extract_changelog_section(changelog_text, clean_ver)
    if not highlights:
        highlights = f"See [`CHANGELOG.md`]({REPO_URL}/blob/main/CHANGELOG.md) for full details of Klear `{tag}`."

    parts = [
        f"## Klear {tag} (macOS Apple Silicon & Intel)",
        "",
        f"> Zero permanent deletes (macOS Trash + 1-click receipt restore), zero `sudo`, zero background daemons, zero telemetry. · **[Official Website]({WEBSITE_URL})**",
        "",
        "### What's New",
        "",
        highlights,
        "",
        "### Install via Homebrew Cask",
        "",
        "```bash",
        f"brew tap dluci8441-a11y/klear {REPO_URL}",
        "brew install --cask klear",
        "```",
        "",
        "### First-Launch Notes (Gatekeeper & Full Disk Access)",
        "- Community open-source builds use an ad-hoc signature (`-`). If macOS Gatekeeper warns on first launch, run:",
        "  ```bash",
        "  xattr -dr com.apple.quarantine /Applications/Klear.app",
        "  ```",
        "  Or open **System Settings → Privacy & Security → Open Anyway**.",
        "- To read Trash footprint, restore trashed items, and inspect sandboxed chat containers accurately, grant **Full Disk Access** to `Klear.app` in **System Settings → Privacy & Security**.",
        "",
    ]
    return "\n".join(parts)


def main() -> None:
    parser = argparse.ArgumentParser(description="Render Klear GitHub Release notes from CHANGELOG.md")
    parser.add_argument("--version", required=True, help="Release version or tag (e.g. v1.5.0)")
    parser.add_argument("--changelog", default="CHANGELOG.md", help="Path to CHANGELOG.md")
    parser.add_argument("--out", default="", help="Optional output markdown path")
    args = parser.parse_args()

    notes = render_release_notes(args.version, Path(args.changelog))
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(notes, encoding="utf-8")
    else:
        print(notes)


if __name__ == "__main__":
    main()
