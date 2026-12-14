# Strong Vibes Knob — USB updater

The web page at <https://knob.emw4u.com>. It updates a knob's firmware over USB
from Chrome or Edge on a computer, using Web Serial and
[`esptool-js`](https://github.com/espressif/esptool-js). Nothing is installed.

What it does, in order:

1. Loads `firmware/manifest.json` — the latest release, published next to the page.
2. Asks the browser for the knob's USB port. The list offers both sides of the knob's
   USB-C socket: the main chip (Espressif USB serial/JTAG, `303A:1001`) and the WCH
   adapter the computer sees when the plug is turned the wrong way (`1A86:…`). If the
   wrong side is picked, the page says to turn the plug and touches nothing.
3. Restarts the knob into its bootloader and checks it is an ESP32-S3 with 16 MB flash.
4. Reads the installed firmware version from flash and compares it with the release.
5. On request: downloads the images, checks each against its SHA-256, writes them,
   and has the knob confirm each one with a checksum of its own flash.
6. Restarts the knob.

## Develop

```bash
# from the repository root: build the firmware and copy it next to the page
idf.py build
python tools/make_release_manifest.py build updater/public/firmware

cd updater
npm ci
npm test         # unit tests for the version / manifest / checksum logic
npm run dev      # http://localhost:5173 — Web Serial works on localhost
npm run build    # typecheck + production build into dist/
```

Add `?trace` to the address to log every serial byte to the browser console.

The look follows the Strong Vibes design system used by the other Strong Vibes
sites (warm taupe surfaces, brass accent, Inter + JetBrains Mono); the tokens are
at the top of `src/style.css`. The fonts are bundled with the page, so it loads
nothing from third parties.

`src/firmware.ts` and `src/md5.ts` are plain logic with tests; `src/knob.ts` is the
USB side; `src/main.ts` is the page. Deployment and the pitfalls we hit are described
in the repository's `AGENTS.md` ("Releases and the USB updater").
