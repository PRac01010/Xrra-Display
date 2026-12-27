// Shared by the probes: looks at monitors through Windows' own functions, not through what the app believes.
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  DRIVER,
  emptyDevMode,
  encodeId,
  monitorId,
  parsePaths,
  parseQuery,
  placement,
  QUERY_SIZE,
  sourceRect,
} from '../../src/displays/windows-layout.ts';
import { loadNative } from '../../src/displays/windows-native.ts';

const koffi = createRequire(import.meta.url)('koffi');
const user32 = koffi.load('user32.dll');
const gdi32 = koffi.load('gdi32.dll');
const shcore = koffi.load('shcore.dll');

/** Per-monitor v2, which is what Electron uses. Without it Windows reports scaled coordinates. */
export const beDpiAware = () => user32.func('int __stdcall SetProcessDpiAwarenessContext(intptr_t context)')(-4);

export const native = loadNative();
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const getInfo = user32.func('int32_t __stdcall DisplayConfigGetDeviceInfo(void *packet)');
const changeSettings = user32.func(
  'int32_t __stdcall ChangeDisplaySettingsExW(str16 name, void *mode, void *window, uint32_t flags, void *param)',
);
const monitorFromPoint = user32.func('intptr_t __stdcall MonitorFromPoint(int64_t point, uint32_t flags)');
const dpiOf = shcore.func('int32_t __stdcall GetDpiForMonitor(intptr_t monitor, int type, void *x, void *y)');
const createWindow = user32.func(
  'intptr_t __stdcall CreateWindowExW(uint32_t ex, str16 cls, str16 title, uint32_t style, int x, int y, int w, int h, intptr_t parent, intptr_t menu, intptr_t module, void *param)',
);
const destroyWindow = user32.func('int __stdcall DestroyWindow(intptr_t window)');
const updateWindow = user32.func('int __stdcall UpdateWindow(intptr_t window)');
const getDC = user32.func('intptr_t __stdcall GetDC(intptr_t window)');
const releaseDC = user32.func('int __stdcall ReleaseDC(intptr_t window, intptr_t dc)');
const getPixel = gdi32.func('uint32_t __stdcall GetPixel(intptr_t dc, int x, int y)');

const peek = user32.func(
  'int __stdcall PeekMessageW(void *msg, intptr_t window, uint32_t min, uint32_t max, uint32_t remove)',
);
const dispatch = user32.func('intptr_t __stdcall DispatchMessageW(void *msg)');
/** Windows stops drawing the windows of a program that has not asked for its messages for five seconds. */
export function pumpMessages() {
  for (const message = Buffer.alloc(48); peek(message, 0, 0, 0, 1); ) dispatch(message);
}

const packedPoint = (x, y) => (BigInt.asUintN(32, BigInt(y)) << 32n) | BigInt.asUintN(32, BigInt(x));
export const monitorAt = (x, y) => monitorFromPoint(BigInt.asIntN(64, packedPoint(x, y)), 0);

function describeTarget(target) {
  const packet = Buffer.alloc(420);
  packet.writeUInt32LE(2, 0);
  packet.writeUInt32LE(420, 4);
  packet.writeBigUInt64LE(target.adapter, 8);
  packet.writeUInt32LE(target.id, 16);
  if (getInfo(packet) !== 0) return null;
  const text = (from, to) => packet.toString('utf16le', from, to).split('\0')[0];
  return { maker: packet.readUInt16LE(28), name: text(36, 164), device: text(164, 420) };
}

const XRRA = 0x4162;
export const PARSEC = 0x6342;

/** Every active monitor of our driver, or of Parsec's, as Windows sees it. */
export async function ourMonitors(maker = XRRA) {
  const topology = await native.topology('active');
  const paths = parsePaths(topology.paths);
  return paths.flatMap((path) => {
    const about = describeTarget(path.target);
    if (about?.maker !== maker) return [];
    const gdi = native.sourceName(path.source);
    const rect = sourceRect(topology, path);
    const dpi = Buffer.alloc(4);
    const monitor = rect && monitorAt(rect.x + (rect.w >> 1), rect.y + (rect.h >> 1));
    if (monitor) dpiOf(monitor, 0, dpi, Buffer.alloc(4));
    return {
      name: about.name,
      device: about.device,
      state: placement(paths, path.target),
      rotation: path.rotation,
      signalHz: path.hz,
      gdi,
      rect,
      settings: gdi && native.currentMode(gdi),
      dpi: dpi.readUInt32LE(),
      target: path.target,
    };
  });
}

/** Polls until `test` returns something truthy; returns the last answer either way. */
export async function until(test, ms = 8000) {
  const deadline = Date.now() + ms;
  for (;;) {
    pumpMessages();
    const answer = await test();
    if (answer || Date.now() >= deadline) return answer;
    await sleep(100);
  }
}

export async function queryDriver(key) {
  const device = native.open(DRIVER.INTERFACE);
  if (!device) return null;
  try {
    const { status, output } = await device.request(DRIVER.QUERY, encodeId(monitorId(key)), QUERY_SIZE);
    return status === 0 ? parseQuery(output) : { status: status.toString(16) };
  } finally {
    device.close();
  }
}

export function moveMonitor(gdi, x, y) {
  const mode = emptyDevMode();
  mode.writeUInt32LE(0x20, 72);
  mode.writeInt32LE(x, 76);
  mode.writeInt32LE(y, 80);
  const code = changeSettings(gdi, mode, null, 0x10000001, null);
  return code || changeSettings(null, null, null, 0, null);
}

/** Covers part of the screen in black or white. */
export function paint(rect, white) {
  const style = 0x90000000 | (white ? 6 : 4); // WS_POPUP | WS_VISIBLE | SS_WHITERECT or SS_BLACKRECT
  const window = createWindow(8, 'STATIC', '', style >>> 0, rect.x, rect.y, rect.w, rect.h, 0, 0, 0, null);
  updateWindow(window);
  return () => destroyWindow(window);
}

export function pixel(x, y) {
  const dc = getDC(0);
  const color = getPixel(dc, x, y);
  releaseDC(0, dc);
  return color.toString(16).padStart(6, '0');
}

export class Report {
  failed = 0;
  passed = 0;

  check(name, pass, detail) {
    if (pass) this.passed++;
    else this.failed++;
    const shown = detail === undefined ? '' : `  ${stringify(detail)}`;
    console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${shown}`);
    return !!pass;
  }

  note(name, detail) {
    console.log(`     ${name}  ${stringify(detail)}`);
  }

  finish() {
    console.log(`\n${this.passed} passed, ${this.failed} failed`);
    process.exit(this.failed || !this.passed ? 1 : 0);
  }
}

export const stringify = (value) =>
  JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? `0x${v.toString(16)}` : v));

/** A process of its own that holds monitors through the app's backend, so that it can be killed. */
export function startOwner() {
  const child = fork(new URL('./probe-owner.mjs', import.meta.url));
  const waiting = new Map();
  let last = 0;
  child.on('message', ({ id, result, error }) => {
    const { resolve, reject } = waiting.get(id);
    waiting.delete(id);
    if (error) reject(new Error(error));
    else resolve(result);
  });
  child.on('exit', () => {
    for (const { reject } of waiting.values()) reject(new Error('The owner process ended'));
  });
  const call = (method, ...args) =>
    new Promise((resolve, reject) => {
      waiting.set(++last, { resolve, reject });
      child.send({ id: last, method, args });
    });
  return { child, call };
}

export const request = (key, pxW, pxH, hz = 60, scale = 1) => ({
  key,
  name: key,
  mode: { pxW, pxH, logicalW: Math.round(pxW / scale), logicalH: Math.round(pxH / scale), scale, hz },
});
