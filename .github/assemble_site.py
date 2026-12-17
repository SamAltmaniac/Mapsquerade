#!/usr/bin/env python3
"""Build the folder that GitHub Pages serves: the viewer plus the map data.

    assemble_site.py OUTPUT_FOLDER [REPOSITORY_FOLDER]

A Pages site is public, so your personal maps (data/overlay.geojson and any
file listed under "overlays" in data/sources.json) are left out unless the
environment variable PUBLISH_PERSONAL_MAPS is "true". Copies that are already
locked (FILE.enc) are always included: they cannot be read without the key.
Places saved in a phone's browser are not affected either way: they never
leave the phone.

To lock the whole site behind a key, run `node mapcrypt-cli.js site FOLDER`
on the result.
"""

import json
import os
import shutil
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent


def personal_files(data: Path) -> list[Path]:
    names = {"overlay.geojson"}
    try:
        listed = json.loads((data / "sources.json").read_text(encoding="utf-8")).get("overlays") or []
        names.update(name for name in listed if isinstance(name, str))
    except (OSError, ValueError, AttributeError):
        pass
    # Only files inside the data folder; a list entry cannot point anywhere else.
    return [p for p in (data / name for name in sorted(names)) if p.is_file() and data in p.resolve().parents]


def assemble(out: Path, include_personal: bool) -> list[str]:
    if out.exists() and any(out.iterdir()):
        # Only ever clear a folder this script built before.
        if not ((out / "index.html").is_file() and (out / "routing.js").is_file() and (out / "data").is_dir()):  # noqa: E501
            raise SystemExit(f"error: {out} already exists and is not a previous build; choose another folder")
        if (out / "viewer.html").exists() or (out / ".git").exists():
            raise SystemExit(f"error: {out} looks like the repository itself; choose another folder")
        shutil.rmtree(out)
    out.mkdir(parents=True, exist_ok=True)
    shutil.copy(REPO / "viewer.html", out / "index.html")
    for name in ("routing.js", "mapcrypt.js"):
        shutil.copy(REPO / name, out / name)
    data = out / "data"
    if (REPO / "data").is_dir():
        shutil.copytree(REPO / "data", data, ignore=shutil.ignore_patterns(".*", "*.tmp"))
    else:
        data.mkdir()
    left_out = []
    if not include_personal:
        for path in personal_files(data):
            left_out.append(path.name)
            path.unlink()
    return left_out


def main() -> int:
    global REPO
    if len(sys.argv) not in (2, 3):
        print(__doc__, file=sys.stderr)
        return 2
    if len(sys.argv) == 3:
        REPO = Path(sys.argv[2]).resolve()
    out = Path(sys.argv[1]).resolve()
    if out == REPO or out in REPO.parents:
        print("error: choose a folder for the site, such as _site", file=sys.stderr)
        return 2
    include = os.environ.get("PUBLISH_PERSONAL_MAPS", "").strip().lower() == "true"
    left_out = assemble(out, include)
    files = sorted(str(p.relative_to(out)) for p in out.rglob("*") if p.is_file())
    print(f"{out.name}: {len(files)} files: {', '.join(files)}")
    print("personal maps: " + ("included" if include else f"left out ({', '.join(left_out) or 'none found'})"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
