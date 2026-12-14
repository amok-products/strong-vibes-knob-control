#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 AMOK / Europe Magic Wand
"""Record the knob's serial log to a file, with a wall-clock time on every line.

Meant for the BLE trace build (CONFIG_SV_KNOB_BLE_TRACE), but works with any
build. The port disappears whenever the knob resets, so this keeps reopening it
instead of exiting. Needs pyserial, which ships in the ESP-IDF Python env.

    python tools/ble_trace_capture.py <PORT> <OUTFILE> [SECONDS]

Do not run esptool on the same port while this is running.
"""
import sys
import time

import serial


def main() -> int:
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    port, out = sys.argv[1], sys.argv[2]
    duration = float(sys.argv[3]) if len(sys.argv) > 3 else 3600.0
    end = time.time() + duration
    ser = None
    buf = b""
    with open(out, "a", buffering=1) as f:
        while time.time() < end:
            try:
                if ser is None:
                    ser = serial.Serial(port, 115200, timeout=0.1)
                    f.write(time.strftime("%H:%M:%S") + " --- port open\n")
                buf += ser.read(4096)
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    text = line.decode(errors="replace").rstrip()
                    f.write(time.strftime("%H:%M:%S ") + text + "\n")
            except (serial.SerialException, OSError):
                if ser is not None:
                    try:
                        ser.close()
                    except (serial.SerialException, OSError):
                        pass
                ser = None
                time.sleep(0.1)
    return 0


if __name__ == "__main__":
    sys.exit(main())
