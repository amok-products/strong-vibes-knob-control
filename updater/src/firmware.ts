// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 AMOK / Europe Magic Wand
//
// Pure helpers: the release manifest, version comparison, and reading what a
// knob has installed from raw flash bytes. No browser or serial APIs in here,
// so all of it runs under `npm test`.

/** Chip the firmware is built for; any other chip is refused. */
export const REQUIRED_CHIP = 'ESP32-S3';
/** Project name stamped into every Strong Vibes Knob Control image. */
export const PROJECT_NAME = 'strong-vibes-knob-control';

/**
 * The knob's USB-C socket is shared by two chips; the way the plug is turned
 * selects one. The main chip (ESP32-S3, the one that takes the firmware) shows
 * up as Espressif's built-in USB serial/JTAG unit. Turned the other way, the
 * computer sees the second (audio) chip behind a WCH USB serial adapter
 * (CH340 `1A86:7523` on the unit measured; other board batches use a CH343,
 * same vendor) — so the vendor alone is matched.
 */
export const KNOB_USB = { usbVendorId: 0x303a, usbProductId: 0x1001 } as const;
export const WRONG_SIDE_USB = { usbVendorId: 0x1a86 } as const;

export type UsbRole = 'knob' | 'wrong-side' | 'other';

/** Which side of the knob's socket a USB serial port belongs to, by its USB IDs. */
export function usbRole(info: { usbVendorId?: number; usbProductId?: number }): UsbRole {
  if (info.usbVendorId === KNOB_USB.usbVendorId && info.usbProductId === KNOB_USB.usbProductId) {
    return 'knob';
  }
  return info.usbVendorId === WRONG_SIDE_USB.usbVendorId ? 'wrong-side' : 'other';
}

/** Flash layout the firmware uses (see partitions.csv). */
export const OTADATA_OFFSET = 0xe000;
export const OTADATA_SIZE = 0x2000;
export const APP_SLOT_OFFSETS = [0x10000, 0x310000] as const;
/** The app descriptor sits behind the image header and first segment header. */
export const APP_DESC_OFFSET = 0x20;
/** Version and project name sit in the first 80 bytes; read a little more, not a block. */
export const APP_DESC_SIZE = 0x80;
const APP_DESC_MAGIC = 0xabcd5432;

export interface ManifestPart {
  path: string;
  offset: number;
  size: number;
  sha256: string;
}

export interface Manifest {
  name: string;
  version: string;
  project: string;
  flashSize: string;
  parts: ManifestPart[];
}

export interface InstalledFirmware {
  /** True when the image is a Strong Vibes Knob Control build. */
  recognised: boolean;
  /** Version string from the image; builds before 1.4.3 carry a git hash here. */
  version: string | null;
  project: string | null;
}

export type Verdict =
  | { kind: 'current' } // same version as the latest release
  | { kind: 'update' } // an older release
  | { kind: 'newer' } // newer than the latest release (a development build)
  | { kind: 'unversioned' } // our firmware, from before it carried a version
  | { kind: 'foreign' }; // something else (factory firmware, empty flash, …)

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validate a downloaded manifest.json; throws with a readable reason. */
export function parseManifest(json: unknown): Manifest {
  if (!isRecord(json)) throw new Error('manifest is not an object');
  const { name, version, project, flash_size: flashSize, builds } = json;
  if (typeof version !== 'string' || parseVersion(version) === null) {
    throw new Error('manifest has no valid version');
  }
  if (project !== PROJECT_NAME) throw new Error('manifest is for a different project');
  if (!Array.isArray(builds)) throw new Error('manifest has no builds');
  const build = builds.find((b) => isRecord(b) && b.chipFamily === REQUIRED_CHIP);
  if (!isRecord(build) || !Array.isArray(build.parts) || build.parts.length === 0) {
    throw new Error(`manifest has no ${REQUIRED_CHIP} build`);
  }
  const parts = build.parts.map((p: unknown): ManifestPart => {
    if (!isRecord(p)) throw new Error('manifest part is not an object');
    const { path, offset, size, sha256 } = p;
    // Plain file names only: parts are fetched next to the manifest.
    if (typeof path !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(path)) {
      throw new Error('manifest part has an invalid path');
    }
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
      throw new Error(`${path}: invalid offset`);
    }
    if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) {
      throw new Error(`${path}: invalid size`);
    }
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new Error(`${path}: invalid sha256`);
    }
    return { path, offset, size, sha256 };
  });
  parts.sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < parts.length; i++) {
    if (parts[i - 1].offset + parts[i - 1].size > parts[i].offset) {
      throw new Error(`${parts[i - 1].path} overlaps ${parts[i].path}`);
    }
  }
  return {
    name: typeof name === 'string' ? name : PROJECT_NAME,
    version,
    project,
    flashSize: typeof flashSize === 'string' ? flashSize : '16MB',
    parts,
  };
}

/** "1.4.3" → [1, 4, 3]; anything that is not MAJOR.MINOR.PATCH → null. */
export function parseVersion(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Negative when a < b, 0 when equal, positive when a > b; null if either is not a version. */
export function compareVersions(a: string, b: string): number | null {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function cString(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  const raw = end < 0 ? bytes : bytes.subarray(0, end);
  return Array.from(raw, (c) => String.fromCharCode(c)).join('');
}

/**
 * Read version and project name from the first bytes of an app image
 * (APP_DESC_SIZE bytes starting APP_DESC_OFFSET into the app slot).
 */
export function parseAppDescriptor(desc: Uint8Array): InstalledFirmware {
  const none: InstalledFirmware = { recognised: false, version: null, project: null };
  if (desc.length < 80) return none;
  const view = new DataView(desc.buffer, desc.byteOffset, desc.byteLength);
  if (view.getUint32(0, true) !== APP_DESC_MAGIC) return none;
  const version = cString(desc.subarray(16, 48));
  const project = cString(desc.subarray(48, 80));
  return { recognised: project === PROJECT_NAME, version, project };
}

/** CRC-32 as the ESP32 ROM computes it for otadata: crc32_le(0xFFFFFFFF, data). */
function otaCrc(data: Uint8Array): number {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return ~crc >>> 0;
}

/**
 * Which app slot (0 or 1) the bootloader will start, from the otadata
 * partition contents. Empty or corrupt otadata means slot 0.
 */
export function activeAppSlot(otadata: Uint8Array): 0 | 1 {
  const view = new DataView(otadata.buffer, otadata.byteOffset, otadata.byteLength);
  let best = 0;
  for (const base of [0, 0x1000]) {
    if (otadata.length < base + 32) continue;
    const seq = view.getUint32(base, true);
    const state = view.getUint32(base + 24, true);
    const crc = view.getUint32(base + 28, true);
    const invalidState = state === 3 || state === 4; // ESP_OTA_IMG_INVALID / ABORTED
    if (seq === 0xffffffff || invalidState) continue;
    if (crc !== otaCrc(otadata.subarray(base, base + 4))) continue;
    if (seq > best) best = seq;
  }
  return best === 0 ? 0 : (((best - 1) % 2) as 0 | 1);
}

/** Decide what to offer, given what is installed and the latest release. */
export function judge(installed: InstalledFirmware, latest: string): Verdict {
  if (!installed.recognised) return { kind: 'foreign' };
  const cmp = installed.version === null ? null : compareVersions(installed.version, latest);
  if (cmp === null) return { kind: 'unversioned' };
  if (cmp === 0) return { kind: 'current' };
  return cmp < 0 ? { kind: 'update' } : { kind: 'newer' };
}

/** Lower-case hex SHA-256 of a buffer. */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
