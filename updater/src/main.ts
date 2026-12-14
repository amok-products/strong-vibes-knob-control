// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 AMOK / Europe Magic Wand
//
// The page: load the latest release, connect to a knob, say what it has
// installed, and update it when the user asks.

import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-500.css';
import '@fontsource/inter/latin-600.css';
import '@fontsource/inter/latin-700.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import './style.css';
import { judge, parseManifest, sha256Hex, type Manifest, type Verdict } from './firmware.ts';
import {
  KnobError,
  KnobLink,
  choosePort,
  rememberedPort,
  serialSupported,
  watchWrongSideUnplug,
  type FlashImage,
} from './knob.ts';

const MANIFEST_URL = new URL('firmware/manifest.json', document.baseURI);

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing #${id}`);
  return node as T;
}

const latestEl = el<HTMLSpanElement>('latest');
const statusEl = el<HTMLDivElement>('status');
const progressEl = el<HTMLProgressElement>('progress');
const primaryBtn = el<HTMLButtonElement>('primary');
const secondaryBtn = el<HTMLButtonElement>('secondary');
const cableHelp = el<HTMLDetailsElement>('cable-help');
const listHelp = el<HTMLDetailsElement>('list-help');
const logEl = el<HTMLPreElement>('log');

let manifest: Manifest | null = null;
let busy = false;
/** True from the first byte written until the new firmware is confirmed. */
let writeStarted = false;
/** True while the "plug is the wrong way round" message is on screen. */
let awaitingFlip = false;

function log(line: string): void {
  const stamp = new Date().toISOString().slice(11, 19);
  logEl.textContent += `${stamp} ${line}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

type Tone = 'info' | 'ok' | 'warn' | 'error';

function say(tone: Tone, ...paragraphs: string[]): void {
  awaitingFlip = false;
  statusEl.className = `status ${tone}`;
  statusEl.replaceChildren(
    ...paragraphs.map((text) => {
      const p = document.createElement('p');
      p.textContent = text;
      return p;
    }),
  );
}

interface Action {
  label: string;
  run: () => Promise<void>;
}

function offer(primary: Action | null, secondary: Action | null = null): void {
  const wire = (button: HTMLButtonElement, action: Action | null) => {
    button.hidden = action === null;
    button.textContent = action?.label ?? '';
    button.onclick = action ? () => void guarded(action.run) : null;
  };
  wire(primaryBtn, primary);
  wire(secondaryBtn, secondary);
}

function setBusy(state: boolean): void {
  busy = state;
  primaryBtn.disabled = state;
  secondaryBtn.disabled = state;
}

/** Run one user action at a time and turn failures into a readable message. */
async function guarded(run: () => Promise<void>): Promise<void> {
  if (busy) return;
  setBusy(true);
  try {
    await run();
  } catch (err) {
    showError(err);
  } finally {
    progressEl.hidden = true;
    setBusy(false);
  }
}

const connectAction: Action = { label: 'Connect knob', run: checkKnob };

function showError(raw: unknown): void {
  log(`error — ${raw instanceof Error ? `${raw.name}: ${raw.message}` : String(raw)}`);
  // Whatever fails once writing has begun leaves the knob half-updated.
  const err = writeStarted ? new KnobError('interrupted', '', raw) : raw;
  if (!(err instanceof KnobError)) {
    say('error', err instanceof Error ? err.message : 'Something went wrong.', 'Nothing was changed on the knob.');
    offer(connectAction);
    return;
  }
  switch (err.code) {
    case 'no-port':
      listHelp.open = true;
      say(
        'warn',
        'No knob was selected.',
        'If the list was empty, the computer does not see the knob at all — usually the cable. See “Knob not in the list?” below.',
      );
      break;
    case 'wrong-way':
      cableHelp.open = true;
      say(
        'error',
        'The USB-C plug is the wrong way round.',
        'The computer sees the knob’s second chip, not the one that takes the firmware. Nothing was changed.',
        'Unplug the cable at the knob, turn the plug over (half a turn), plug it in again and press Connect knob.',
      );
      awaitingFlip = true;
      break;
    case 'port-busy':
      say(
        'error',
        'The knob’s USB port is in use by another program or browser tab.',
        'Close it, then press Connect knob again.',
      );
      break;
    case 'no-answer':
      say(
        'error',
        'The knob did not answer.',
        'Unplug the cable, plug it in again and press Connect knob.',
        'If it still does not answer: hold the BOOT button, press RST, release BOOT, then press Connect knob.',
      );
      break;
    case 'wrong-chip':
      cableHelp.open = true;
      say(
        'error',
        `This is not the knob’s main chip (found ${err.detail}). Nothing was changed.`,
        'If this is a knob: unplug the cable at the knob, turn the plug over, plug it in again and press Connect knob.',
      );
      break;
    case 'wrong-flash':
      say(
        'error',
        `This device has ${err.detail} of storage; the knob has ${manifest?.flashSize ?? '16MB'}.`,
        'It does not look like a Europe Magic Wand Knob, so nothing was changed.',
      );
      break;
    case 'interrupted':
      say(
        'error',
        'The update was interrupted before it finished.',
        'The knob may not start until the update has completed. Keep it plugged in (or plug it in again) and run the update once more.',
      );
      offer(manifest ? { label: `Install ${manifest.version} again`, run: updateKnob } : connectAction);
      return;
  }
  offer(connectAction);
}

async function loadManifest(): Promise<Manifest> {
  const response = await fetch(MANIFEST_URL, { cache: 'no-store' });
  if (!response.ok) throw new Error(`manifest: HTTP ${response.status}`);
  return parseManifest(await response.json());
}

/** Download every image of the release and check it against the manifest. */
async function downloadImages(release: Manifest): Promise<FlashImage[]> {
  const images: FlashImage[] = [];
  for (const part of release.parts) {
    const url = new URL(part.path, MANIFEST_URL);
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error(`Could not download the firmware (${part.path}: HTTP ${response.status}).`);
    const data = new Uint8Array(await response.arrayBuffer());
    const digest = await sha256Hex(data);
    if (data.length !== part.size || digest !== part.sha256) {
      log(`${part.path}: expected ${part.size} bytes ${part.sha256}, got ${data.length} bytes ${digest}`);
      throw new Error('The downloaded firmware is damaged (checksum mismatch). Try again in a few minutes.');
    }
    log(`${part.path}: ${data.length} bytes, checksum ok`);
    images.push({ data, address: part.offset });
  }
  return images;
}

async function connect(release: Manifest): Promise<KnobLink> {
  const port = (await rememberedPort()) ?? (await choosePort());
  say('info', 'Connecting to the knob… its screen goes dark for a moment.');
  return KnobLink.open(port, release.flashSize, log);
}

function describeVerdict(verdict: Verdict, installed: string | null, release: Manifest): void {
  const latest = release.version;
  const update: Action = { label: `Update to ${latest}`, run: updateKnob };
  switch (verdict.kind) {
    case 'current':
      say('ok', `This knob already has the latest firmware (${latest}).`, 'Nothing to update.');
      offer(null, { label: 'Install it again anyway', run: updateKnob });
      break;
    case 'update':
      say('info', `This knob has firmware ${installed}.`, `Version ${latest} is available.`);
      offer(update);
      break;
    case 'newer':
      say(
        'ok',
        `This knob has firmware ${installed}, which is newer than the latest release (${latest}).`,
        'Nothing to update.',
      );
      offer(null, { label: `Go back to ${latest}`, run: updateKnob });
      break;
    case 'unversioned':
      say(
        'info',
        'This knob has an earlier Strong Vibes firmware that does not report its version.',
        `Version ${latest} is available.`,
      );
      offer(update);
      break;
    case 'foreign':
      say(
        'warn',
        'This knob does not have the Strong Vibes firmware on it — for example a new knob with its original firmware.',
        `Installing ${latest} replaces what is on it. Only continue if this is a Europe Magic Wand Knob.`,
      );
      offer({ label: `Install ${latest}`, run: updateKnob });
      break;
  }
}

async function checkKnob(): Promise<void> {
  writeStarted = false;
  const release = manifest ?? (manifest = await loadManifest());
  const link = await connect(release);
  let installed;
  try {
    installed = await link.readInstalled();
  } finally {
    await link.close();
  }
  describeVerdict(judge(installed, release.version), installed.version, release);
}

async function updateKnob(): Promise<void> {
  writeStarted = false;
  const release = manifest ?? (manifest = await loadManifest());
  // Download first, so the knob is only held in its bootloader while writing.
  say('info', `Downloading firmware ${release.version}…`);
  const images = await downloadImages(release);

  const link = await connect(release);
  let confirmed;
  try {
    say('info', `Installing firmware ${release.version}…`, 'Keep the cable connected and this tab open.');
    progressEl.value = 0;
    progressEl.hidden = false;
    writeStarted = true;
    await link.flash(images, (fraction) => {
      progressEl.value = fraction;
    });
    confirmed = await link.readInstalled();
    writeStarted = false;
  } finally {
    await link.close();
  }

  if (confirmed.recognised && confirmed.version === release.version) {
    say('ok', `Done. The knob now has firmware ${release.version} and is restarting.`, 'You can unplug it.');
    offer(null, { label: 'Check another knob', run: checkKnob });
  } else {
    say(
      'error',
      'The firmware was written, but the knob does not report the new version.',
      'Run the update once more. If this keeps happening, send us the technical details below.',
    );
    offer({ label: `Install ${release.version} again`, run: updateKnob });
  }
}

window.addEventListener('beforeunload', (event) => {
  if (busy && !progressEl.hidden) event.preventDefault();
});

async function start(): Promise<void> {
  // Browsers only offer USB access on secure pages; a plain-http visit would
  // otherwise look like an unsupported browser.
  if (!window.isSecureContext && location.protocol === 'http:') {
    location.replace(`https://${location.host}${location.pathname}${location.search}`);
    return;
  }
  if (!serialSupported()) {
    say(
      'error',
      'This browser cannot talk to USB devices.',
      'Open this page in Chrome or Edge on a computer (Windows, Mac or Linux). It does not work on iPhone or iPad.',
    );
    offer(null);
    return;
  }
  offer(connectAction);
  watchWrongSideUnplug(() => {
    if (!awaitingFlip || busy) return;
    say(
      'info',
      'Cable unplugged.',
      'Now turn the plug over, plug it in again at the knob and press Connect knob.',
    );
  });
  try {
    manifest = await loadManifest();
    latestEl.textContent = `latest v${manifest.version}`;
    log(`latest release ${manifest.version} (${manifest.parts.length} files)`);
  } catch (err) {
    log(`manifest — ${err instanceof Error ? err.message : String(err)}`);
    latestEl.textContent = 'release not available';
    say('error', 'Could not load the latest firmware information.', 'Check your internet connection and reload the page.');
    offer(null);
  }
}

void start();
