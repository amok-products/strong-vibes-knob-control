// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 AMOK / Europe Magic Wand
//
// Talking to a knob over USB: find the port, enter the bootloader, check it is
// really the knob's main chip, read the installed version, write new firmware.

import { ESPLoader, Transport } from 'esptool-js';
import {
  APP_DESC_OFFSET,
  APP_DESC_SIZE,
  APP_SLOT_OFFSETS,
  KNOB_USB,
  OTADATA_OFFSET,
  OTADATA_SIZE,
  REQUIRED_CHIP,
  WRONG_SIDE_USB,
  activeAppSlot,
  parseAppDescriptor,
  usbRole,
  type InstalledFirmware,
} from './firmware.ts';
import { md5Hex } from './md5.ts';

export type KnobErrorCode =
  | 'no-port' // the user closed the port list without picking a knob
  | 'wrong-way' // the USB-C plug is turned so the computer sees the knob's second chip
  | 'port-busy' // another tab or program holds the port
  | 'no-answer' // the chip did not enter the bootloader
  | 'wrong-chip' // not an ESP32-S3
  | 'wrong-flash' // flash size differs from the knob's
  | 'interrupted'; // connection failed while writing

export class KnobError extends Error {
  readonly code: KnobErrorCode;
  /** Extra fact for the message, e.g. the chip that was found. */
  readonly detail: string;

  constructor(code: KnobErrorCode, detail = '', cause?: unknown) {
    super(detail ? `${code}: ${detail}` : code, { cause });
    this.name = 'KnobError';
    this.code = code;
    this.detail = detail;
  }
}

export type Log = (line: string) => void;

export interface FlashImage {
  data: Uint8Array;
  address: number;
}

export function serialSupported(): boolean {
  return typeof navigator !== 'undefined' && 'serial' in navigator;
}

/** A connected knob (right way round) the user has already allowed this page to use, if any. */
export async function rememberedPort(): Promise<SerialPort | null> {
  const ports = await navigator.serial.getPorts();
  return ports.find((port) => usbRole(port.getInfo()) === 'knob') ?? null;
}

/**
 * Show the browser's port list and return the knob's port. Needs a click.
 *
 * The list offers both sides of the knob's socket. Only one is ever present,
 * and listing the wrong side too lets the page say "turn the plug" instead of
 * leaving the user with an empty list.
 */
export async function choosePort(): Promise<SerialPort> {
  let port: SerialPort;
  try {
    port = await navigator.serial.requestPort({ filters: [KNOB_USB, WRONG_SIDE_USB] });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'NotFoundError') {
      throw new KnobError('no-port', '', err);
    }
    throw err;
  }
  if (usbRole(port.getInfo()) !== 'knob') throw new KnobError('wrong-way');
  return port;
}

/**
 * Call `onUnplugged` when a wrong-way-round knob the user picked earlier is
 * unplugged, so the page can prompt for the next step. Returns a function that
 * stops listening.
 */
export function watchWrongSideUnplug(onUnplugged: () => void): () => void {
  const listener = (event: Event) => {
    const port = event.target as Partial<SerialPort> | null;
    if (typeof port?.getInfo === 'function' && usbRole(port.getInfo()) === 'wrong-side') {
      onUnplugged();
    }
  };
  navigator.serial.addEventListener('disconnect', listener);
  return () => navigator.serial.removeEventListener('disconnect', listener);
}

/** Size of one otadata entry; all the slot selection needs. */
const OTA_ENTRY_SIZE = 32;
const SERIAL_BUFFER_SIZE = 64 * 1024;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/** An open bootloader session with a knob. Always finish with close(). */
export class KnobLink {
  private readonly loader: ESPLoader;
  private readonly transport: Transport;
  private readonly log: Log;

  private constructor(loader: ESPLoader, transport: Transport, log: Log) {
    this.loader = loader;
    this.transport = transport;
    this.log = log;
  }

  /**
   * Reset the knob into its bootloader and check it is the right device.
   * Nothing is written here. On any failure the knob is restarted and the
   * port released before the error is thrown.
   */
  static async open(port: SerialPort, expectedFlashSize: string, log: Log): Promise<KnobLink> {
    // `?trace` in the page address logs every byte to the browser console.
    const tracing = new URLSearchParams(globalThis.location?.search ?? '').has('trace');
    const transport = new Transport(port, tracing);
    let pending = '';
    const loader = new ESPLoader({
      transport,
      baudrate: 115200,
      romBaudrate: 115200,
      // Chrome's default read buffer is 255 bytes; give replies room.
      serialOptions: { bufferSize: SERIAL_BUFFER_SIZE },
      terminal: {
        clean: () => undefined,
        writeLine: (line) => {
          log(pending + line);
          pending = '';
        },
        write: (text) => {
          pending += text;
        },
      },
    });
    const link = new KnobLink(loader, transport, log);

    try {
      await loader.main();
    } catch (err) {
      log(`connect failed — ${describe(err)}`);
      const busy = /failed to open|already open|busy/i.test(describe(err));
      await link.release();
      throw new KnobError(busy ? 'port-busy' : 'no-answer', '', err);
    }

    try {
      const chip = loader.chip.CHIP_NAME;
      if (chip !== REQUIRED_CHIP) throw new KnobError('wrong-chip', chip);
      const flashSize = (await loader.detectFlashSize()) ?? 'unknown';
      if (flashSize !== expectedFlashSize) throw new KnobError('wrong-flash', flashSize);
    } catch (err) {
      await link.close();
      throw err;
    }
    return link;
  }

  /**
   * Which firmware the knob will start, read from the app image in flash.
   *
   * Only a few hundred bytes are read, in small pieces: a large read (the
   * library asks for 4 KiB blocks) stalls in Chrome, where most of the block
   * never arrives and the reply is never complete.
   */
  async readInstalled(): Promise<InstalledFirmware> {
    const otadata = new Uint8Array(OTADATA_SIZE).fill(0xff);
    let slot: 0 | 1;
    let descriptor: Uint8Array;
    try {
      for (const sector of [0, OTADATA_SIZE / 2]) {
        otadata.set(await this.loader.readFlash(OTADATA_OFFSET + sector, OTA_ENTRY_SIZE), sector);
      }
      slot = activeAppSlot(otadata);
      descriptor = await this.loader.readFlash(
        APP_SLOT_OFFSETS[slot] + APP_DESC_OFFSET,
        APP_DESC_SIZE,
      );
    } catch (err) {
      this.log(`read failed — ${describe(err)}`);
      throw new KnobError('no-answer', '', err);
    }
    const installed = parseAppDescriptor(descriptor);
    this.log(
      `installed (slot ${slot}): project=${installed.project ?? '—'} version=${installed.version ?? '—'}`,
    );
    return installed;
  }

  /**
   * Write the images and verify each one against the checksum the knob
   * computes over its own flash. `onProgress` gets 0…1 across all images.
   */
  async flash(images: FlashImage[], onProgress: (fraction: number) => void): Promise<void> {
    const sizes = images.map((image) => image.data.length);
    const total = sizes.reduce((sum, size) => sum + size, 0);
    try {
      await this.loader.writeFlash({
        fileArray: images,
        // The images are built for this board; leave their flash settings alone.
        flashMode: 'keep',
        flashFreq: 'keep',
        flashSize: 'keep',
        eraseAll: false,
        compress: true,
        calculateMD5Hash: md5Hex,
        reportProgress: (index, written, fileTotal) => {
          const before = sizes.slice(0, index).reduce((sum, size) => sum + size, 0);
          const share = fileTotal > 0 ? written / fileTotal : 1;
          onProgress((before + sizes[index] * share) / total);
        },
      });
    } catch (err) {
      this.log(`write failed — ${describe(err)}`);
      throw new KnobError('interrupted', '', err);
    }
    onProgress(1);
  }

  /** Restart the knob into its firmware and release the USB port. */
  async close(): Promise<void> {
    try {
      // Reset line pulsed with the boot-select line released = normal start.
      // (Done by hand: the library's own hard reset never asserts the line.)
      await this.transport.setDTR(false);
      await this.transport.setRTS(true);
      await sleep(100);
      await this.transport.setRTS(false);
      await sleep(50);
    } catch (err) {
      this.log(`restart signal failed — ${describe(err)}`);
    }
    await this.release();
  }

  private async release(): Promise<void> {
    try {
      await this.transport.disconnect();
    } catch (err) {
      // The port can vanish while the chip restarts; nothing left to release then.
      this.log(`port release — ${describe(err)}`);
    }
  }
}
