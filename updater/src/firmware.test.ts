// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 AMOK / Europe Magic Wand
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  activeAppSlot,
  compareVersions,
  judge,
  parseAppDescriptor,
  parseManifest,
  sha256Hex,
  usbRole,
} from './firmware.ts';
import { md5Hex } from './md5.ts';

const hex = (s: string) => new Uint8Array((s.match(/../g) ?? []).map((b) => parseInt(b, 16)));

// First 80 bytes of the app descriptor read from a knob running 1.4.3
// (esptool read-flash 0x10020).
const DESC_1_4_3 = hex('3254cdab000000000000000000000000312e342e330000000000000000000000000000000000000000000000000000007374726f6e672d76696265732d6b6e6f622d636f6e74726f6c00000000000000');

// otadata entry as the bootloader leaves it for slot 0 (sequence 1), read from a knob.
const OTA_SEQ1 = hex('01000000ffffffffffffffffffffffffffffffffffffffff020000009a984347');

function otadata(first?: Uint8Array, second?: Uint8Array): Uint8Array {
  const buf = new Uint8Array(0x2000).fill(0xff);
  if (first) buf.set(first, 0);
  if (second) buf.set(second, 0x1000);
  return buf;
}

function part(path: string, offset: number, size: number) {
  return { path, offset, size, sha256: 'a'.repeat(64) };
}

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Strong Vibes Knob Control',
    version: '1.4.3',
    project: 'strong-vibes-knob-control',
    flash_size: '16MB',
    builds: [
      {
        chipFamily: 'ESP32-S3',
        parts: [part('app.bin', 0x10000, 100), part('bootloader.bin', 0, 100)],
      },
    ],
    ...overrides,
  };
}

test('app descriptor from a real knob', () => {
  assert.deepEqual(parseAppDescriptor(DESC_1_4_3), {
    recognised: true,
    version: '1.4.3',
    project: 'strong-vibes-knob-control',
  });
});

test('app descriptor: erased flash and other firmware are not recognised', () => {
  assert.equal(parseAppDescriptor(new Uint8Array(256).fill(0xff)).recognised, false);
  const other = DESC_1_4_3.slice();
  other.set(new TextEncoder().encode('arduino-lib-builder\0'), 48);
  const parsed = parseAppDescriptor(other);
  assert.equal(parsed.recognised, false);
  assert.equal(parsed.project, 'arduino-lib-builder');
});

test('usbRole tells the two sides of the knob socket apart', () => {
  // Right way round: Espressif USB serial/JTAG (read from a knob).
  assert.equal(usbRole({ usbVendorId: 0x303a, usbProductId: 0x1001 }), 'knob');
  // Wrong way round: WCH CH340, as a flipped knob enumerates (1A86:7523).
  assert.equal(usbRole({ usbVendorId: 0x1a86, usbProductId: 0x7523 }), 'wrong-side');
  // Other board batches use a CH343 from the same vendor.
  assert.equal(usbRole({ usbVendorId: 0x1a86, usbProductId: 0x55d3 }), 'wrong-side');
  // Another Espressif product, an FTDI adapter, a Bluetooth port without USB IDs.
  assert.equal(usbRole({ usbVendorId: 0x303a, usbProductId: 0x0002 }), 'other');
  assert.equal(usbRole({ usbVendorId: 0x0403, usbProductId: 0x6001 }), 'other');
  assert.equal(usbRole({}), 'other');
});

test('compareVersions', () => {
  assert.equal(compareVersions('1.4.3', '1.4.3'), 0);
  assert.ok(compareVersions('1.4.2', '1.4.3')! < 0);
  assert.ok(compareVersions('1.10.0', '1.9.9')! > 0);
  assert.ok(compareVersions('2.0.0', '1.99.99')! > 0);
  assert.equal(compareVersions('e40f7b9', '1.4.3'), null);
  assert.equal(compareVersions('1.4', '1.4.3'), null);
});

test('judge', () => {
  const fw = (version: string | null, recognised = true) => ({
    recognised,
    version,
    project: 'strong-vibes-knob-control',
  });
  assert.equal(judge(fw('1.4.3'), '1.4.3').kind, 'current');
  assert.equal(judge(fw('1.4.2'), '1.4.3').kind, 'update');
  assert.equal(judge(fw('1.5.0'), '1.4.3').kind, 'newer');
  assert.equal(judge(fw('e40f7b9'), '1.4.3').kind, 'unversioned');
  assert.equal(judge(fw('1.4.3', false), '1.4.3').kind, 'foreign');
});

test('activeAppSlot', () => {
  assert.equal(activeAppSlot(otadata()), 0, 'erased otadata starts slot 0');
  assert.equal(activeAppSlot(otadata(OTA_SEQ1)), 0, 'sequence 1 is slot 0');
  const corrupt = OTA_SEQ1.slice();
  corrupt[0] = 2; // sequence 2 with the CRC of sequence 1
  assert.equal(activeAppSlot(otadata(corrupt)), 0, 'bad CRC is ignored');
  assert.equal(activeAppSlot(otadata(OTA_SEQ1, corrupt)), 0);
});

test('activeAppSlot follows a valid higher sequence into slot 1', () => {
  // CRC-32 of the little-endian sequence number 2, as the ROM computes it.
  const seq2 = OTA_SEQ1.slice();
  seq2.set(hex('02000000'), 0);
  seq2.set(hex('7437f655'), 28);
  assert.equal(activeAppSlot(otadata(OTA_SEQ1, seq2)), 1);
  const aborted = seq2.slice();
  aborted.set(hex('04000000'), 24);
  assert.equal(activeAppSlot(otadata(OTA_SEQ1, aborted)), 0, 'aborted image is skipped');
});

test('parseManifest accepts a release manifest and sorts parts by offset', () => {
  const m = parseManifest(manifest());
  assert.equal(m.version, '1.4.3');
  assert.deepEqual(
    m.parts.map((p) => p.path),
    ['bootloader.bin', 'app.bin'],
  );
});

test('parseManifest rejects bad input', () => {
  assert.throws(() => parseManifest(manifest({ project: 'something-else' })), /different project/);
  assert.throws(() => parseManifest(manifest({ version: 'latest' })), /valid version/);
  assert.throws(
    () => parseManifest(manifest({ builds: [{ chipFamily: 'ESP32', parts: [part('a.bin', 0, 1)] }] })),
    /no ESP32-S3 build/,
  );
  const withParts = (parts: unknown[]) => manifest({ builds: [{ chipFamily: 'ESP32-S3', parts }] });
  assert.throws(() => parseManifest(withParts([part('../evil.bin', 0, 1)])), /invalid path/);
  assert.throws(() => parseManifest(withParts([part('https://x/a.bin', 0, 1)])), /invalid path/);
  assert.throws(() => parseManifest(withParts([part('a.bin', -1, 1)])), /invalid offset/);
  assert.throws(
    () => parseManifest(withParts([part('a.bin', 0, 0x9000), part('b.bin', 0x8000, 16)])),
    /overlaps/,
  );
  assert.throws(
    () => parseManifest(withParts([{ ...part('a.bin', 0, 1), sha256: 'xyz' }])),
    /invalid sha256/,
  );
});

test('md5Hex matches the RFC 1321 test suite', () => {
  const t = (s: string) => md5Hex(new TextEncoder().encode(s));
  assert.equal(t(''), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(t('abc'), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(t('message digest'), 'f96b697d7cb7938d525a2f31aaf161d0');
  assert.equal(
    t('12345678901234567890123456789012345678901234567890123456789012345678901234567890'),
    '57edf4a22be3c955ac49da2e2107b67a',
  );
  // Padding boundaries: 55, 56 and 64 bytes.
  assert.equal(md5Hex(new Uint8Array(55).fill(0x61)), 'ef1772b6dff9a122358552954ad0df65');
  assert.equal(md5Hex(new Uint8Array(56).fill(0x61)), '3b0c8ac703f828b04c6c197006d17218');
  assert.equal(md5Hex(new Uint8Array(64).fill(0x61)), '014842d480b571495a4a0363793f7367');
});

test('sha256Hex', async () => {
  assert.equal(
    await sha256Hex(new TextEncoder().encode('abc')),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});
