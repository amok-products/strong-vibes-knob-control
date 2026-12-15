#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 AMOK / Europe Magic Wand
# Runs once when the codespace is created.
set -euo pipefail

# Every new terminal gets idf.py on its PATH (the image only does this in its entrypoint).
line='. "${IDF_PATH:-/opt/esp/idf}/export.sh" >/dev/null 2>&1'
grep -qxF "$line" ~/.bashrc 2>/dev/null || echo "$line" >> ~/.bashrc

# The workspace is mounted from the host, so git needs to be told it is safe.
git config --global --add safe.directory "$(pwd)"

# Packages for the USB updater page, so "tools/serve_my_build.sh" starts at once.
(cd updater && npm ci)

echo "Ready. Build with: idf.py build   Install on the knob with: tools/serve_my_build.sh"
