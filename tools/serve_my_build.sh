#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 AMOK / Europe Magic Wand
#
# Serve the USB updater page with the firmware you just built, so you can
# install your own build on a knob from Chrome or Edge:
#
#     idf.py build
#     tools/serve_my_build.sh
#
# Then open port 5173 in the browser (in GitHub Codespaces: the "Ports" tab,
# "Open in Browser") and press "Connect knob". The page offers to install the
# version in main/version.h, also when the knob already runs that version.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f build/flasher_args.json ]; then
  echo "No firmware build found. Run 'idf.py build' first." >&2
  exit 1
fi

python3 tools/make_release_manifest.py build updater/public/firmware

cd updater
[ -d node_modules ] || npm ci

# The dev server only answers hostnames it knows; a codespace is reached through
# a forwarded *.app.github.dev address.
export __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=".app.github.dev"
exec npm run dev -- --host 0.0.0.0 --port 5173 --strictPort
