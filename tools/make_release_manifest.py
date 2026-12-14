#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 AMOK / Europe Magic Wand
"""Package a firmware build for release and for the USB updater.

Copies the flashable images out of an ESP-IDF build directory and writes a
manifest.json next to them that says what goes where:

    python tools/make_release_manifest.py build out/firmware

The updater (updater/) downloads manifest.json, checks every file against its
SHA-256 and writes each one at its offset. The version in the manifest is read
from the app image itself, so it cannot disagree with what gets flashed; the
script fails if main/version.h says something else.

The top-level shape (name / version / builds[].chipFamily / parts[].path+offset)
follows the ESP Web Tools manifest, so other flashers can read it too.
"""

import hashlib
import json
import re
import shutil
import struct
import sys
from pathlib import Path

APP_DESC_OFFSET = 0x20          # esp_app_desc_t sits right after the image + segment headers
APP_DESC_MAGIC = 0xABCD5432
CHIP_FAMILY = "ESP32-S3"
DISPLAY_NAME = "Strong Vibes Knob Control"


def cstr(raw: bytes) -> str:
    return raw.split(b"\0", 1)[0].decode("ascii")


def read_app_desc(image: bytes) -> tuple[str, str]:
    """Return (version, project_name) from an app image."""
    desc = image[APP_DESC_OFFSET:APP_DESC_OFFSET + 256]
    (magic,) = struct.unpack_from("<I", desc, 0)
    if magic != APP_DESC_MAGIC:
        sys.exit(f"app image has no app descriptor (magic {magic:#x})")
    return cstr(desc[16:48]), cstr(desc[48:80])


def header_version(repo: Path) -> str:
    text = (repo / "main" / "version.h").read_text()
    m = re.search(r'#define\s+SV_KNOB_FW_VERSION\s+"([^"]+)"', text)
    if not m:
        sys.exit("SV_KNOB_FW_VERSION not found in main/version.h")
    return m.group(1)


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    build = Path(sys.argv[1])
    out = Path(sys.argv[2])
    repo = Path(__file__).resolve().parent.parent

    args = json.loads((build / "flasher_args.json").read_text())
    app_rel = args["app"]["file"]
    app_image = (build / app_rel).read_bytes()
    version, project = read_app_desc(app_image)
    expected = header_version(repo)
    if version != expected:
        sys.exit(f"app image says version {version!r} but main/version.h says "
                 f"{expected!r} — rebuild before packaging")

    out.mkdir(parents=True, exist_ok=True)
    parts = []
    for offset, rel in sorted(args["flash_files"].items(), key=lambda kv: int(kv[0], 16)):
        data = (build / rel).read_bytes()
        name = Path(rel).name
        shutil.copyfile(build / rel, out / name)
        parts.append({
            "path": name,
            "offset": int(offset, 16),
            "size": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
        })

    manifest = {
        "name": DISPLAY_NAME,
        "version": version,
        "project": project,
        "flash_size": args["flash_settings"]["flash_size"],
        "new_install_prompt_erase": False,
        "builds": [{"chipFamily": CHIP_FAMILY, "parts": parts}],
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"{project} {version}: {len(parts)} files -> {out}")
    for p in parts:
        print(f"  {p['offset']:#08x}  {p['size']:>8}  {p['path']}")


if __name__ == "__main__":
    main()
