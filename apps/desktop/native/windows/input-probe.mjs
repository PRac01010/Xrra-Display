// Exercises WindowsInjector on a real Windows desktop: node input-probe.mjs
// It moves the pointer, clicks, scrolls and types into a window of its own: use a throwaway session.
// With our driver installed it also adds a monitor left of the main one and repeats what depends on place.
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DRIVER } from '../../src/displays/windows-layout.ts';
import { WindowsInjector } from '../../src/input/windows.ts';
import {
  beDpiAware,
  monitorAt,
  moveMonitor,
  native,
  ourMonitors,
  Report,
  request,
  sleep,
  startOwner,
  until,
} from './probe-lib.mjs';

const report = new Report();
const check = (name, pass, detail) => report.check(name, pass, detail);
const koffi = createRequire(import.meta.url)('koffi');

/** Runs in a process without administrator rights, with a window of an administrator in front. */
async function standardUser(answerFile) {
  const injector = new WindowsInjector();
  injector.moveBy(1, 0);
  const problem = injector.problem();
  injector.dispose();
  let driver = 'absent';
  try {
    const device = native.open(DRIVER.INTERFACE);
    if (device) driver = 'opened';
    device?.close();
  } catch (error) {
    driver = `refused (${error.code})`;
  }
  writeFileSync(`${answerFile}.part`, JSON.stringify({ problem, driver }));
  renameSync(`${answerFile}.part`, answerFile);
}

/** `start` gets a program and its arguments, and runs them with fewer rights than this process has. */
async function askWithFewerRights(start) {
  const file = join(tmpdir(), `xrra-standard-user-${process.pid}.json`);
  start([fileURLToPath(import.meta.url), file]);
  if (!(await until(() => existsSync(file), 30_000))) return null;
  const answer = JSON.parse(readFileSync(file, 'utf8'));
  rmSync(file);
  return answer;
}

/** Without the administrators group. Where User Account Control is off, it keeps the high integrity level. */
function withoutAdministrators(args) {
  const command = [process.execPath, ...args].map((part) => `\\"${part}\\"`).join(' ');
  spawn('runas.exe', ['/trustlevel:0x20000', `"${command}"`], { windowsVerbatimArguments: true, stdio: 'inherit' });
}

/** A program file marked with a lower integrity level runs at that level, like every program a person starts. */
function atMediumIntegrity(args) {
  const copy = join(tmpdir(), 'xrra-medium-integrity.exe');
  copyFileSync(process.execPath, copy);
  execFileSync('icacls.exe', [copy, '/setintegritylevel', 'M']);
  spawn(copy, args, { stdio: 'inherit' });
}

/** Puts a tall monitor at a negative position, so that nothing can rely on the desktop starting at 0,0. */
async function addMonitor() {
  const owner = startOwner();
  if ((await owner.call('status')).state !== 'ready') {
    owner.child.kill();
    return null;
  }
  await owner.call('create', request('Input', 1668, 2388, 60, 1.5));
  const find = async () => (await ourMonitors()).find((m) => m.name === 'Input');
  moveMonitor((await find()).gdi, -1668, -300);
  const placed = await until(async () => {
    const monitor = await find();
    return monitor?.rect?.x === -1668 && monitor.rect.y === -300 && monitor;
  });
  check('a monitor at a negative position', placed, placed?.rect ?? (await find()));
  return { rect: (await find()).rect, remove: () => owner.child.kill() };
}

async function main() {
  beDpiAware();
  const extra = await addMonitor();
  const area = extra?.rect ?? { x: 0, y: 0, w: 800, h: 600 };

  const user32 = koffi.load('user32.dll');
  const POINT = koffi.struct('POINT', { x: 'int32_t', y: 'int32_t' });
  koffi.struct('MSG', {
    hwnd: 'void *',
    message: 'uint32_t',
    wParam: 'uintptr_t',
    lParam: 'intptr_t',
    time: 'uint32_t',
    pt: POINT,
  });
  const MOUSEHOOK = koffi.struct('MOUSEHOOK', {
    pt: POINT,
    mouseData: 'int32_t',
    flags: 'uint32_t',
    time: 'uint32_t',
    extra: 'uintptr_t',
  });
  const KEYHOOK = koffi.struct('KEYHOOK', {
    vkCode: 'uint32_t',
    scanCode: 'uint32_t',
    flags: 'uint32_t',
    time: 'uint32_t',
    extra: 'uintptr_t',
  });
  const HookProc = koffi.proto('intptr_t __stdcall HookProc(int code, uintptr_t wParam, void *lParam)');
  const Metrics = user32.func('int __stdcall GetSystemMetrics(int index)');
  const GetCursorPos = user32.func('int __stdcall GetCursorPos(_Out_ POINT *point)');
  const SetHook = user32.func(
    'void * __stdcall SetWindowsHookExW(int id, HookProc *proc, void *module, uint32_t thread)',
  );
  const Unhook = user32.func('int __stdcall UnhookWindowsHookEx(void *hook)');
  const NextHook = user32.func(
    'intptr_t __stdcall CallNextHookEx(void *hook, int code, uintptr_t wParam, void *lParam)',
  );
  const WndProc = koffi.proto(
    'intptr_t __stdcall WndProc(intptr_t window, uint32_t message, uintptr_t wParam, intptr_t lParam)',
  );
  const WNDCLASS = koffi.struct('WNDCLASS', {
    size: 'uint32_t',
    style: 'uint32_t',
    proc: 'void *',
    classExtra: 'int',
    windowExtra: 'int',
    module: 'intptr_t',
    icon: 'intptr_t',
    cursor: 'intptr_t',
    background: 'intptr_t',
    menu: 'str16',
    name: 'str16',
    smallIcon: 'intptr_t',
  });
  const RegisterClass = user32.func('__stdcall', 'RegisterClassExW', 'uint16_t', [koffi.pointer(WNDCLASS)]);
  const CreateWindow = user32.func(
    'intptr_t __stdcall CreateWindowExW(uint32_t ex, str16 cls, str16 title, uint32_t style, int x, int y, int w, int h, intptr_t parent, intptr_t menu, intptr_t module, void *param)',
  );
  const DefWindowProc = user32.func(
    'intptr_t __stdcall DefWindowProcW(intptr_t window, uint32_t message, uintptr_t wParam, intptr_t lParam)',
  );
  const Dispatch = user32.func('intptr_t __stdcall DispatchMessageW(const MSG *msg)');
  const Foreground = user32.func('intptr_t __stdcall GetForegroundWindow()');
  const PointerType = user32.func('int __stdcall GetPointerType(uint32_t id, void *type)');
  const TouchInfo = user32.func('int __stdcall GetPointerTouchInfo(uint32_t id, void *info)');
  const PenInfo = user32.func('int __stdcall GetPointerPenInfo(uint32_t id, void *info)');
  const Peek = user32.func(
    'int __stdcall PeekMessageW(_Out_ MSG *msg, void *hwnd, uint32_t min, uint32_t max, uint32_t remove)',
  );

  // Low-level hooks see injected input; they run only while this thread is pumping messages.
  const pointers = [];
  const wndProc = koffi.register((window, message, wParam, lParam) => {
    if (message >= 0x245 && message <= 0x247) pointers.push(readPointer(message, wParam));
    return DefWindowProc(window, message, wParam, lParam);
  }, koffi.pointer(WndProc));
  const readPointer = (message, wParam) => {
    const id = Number(BigInt(wParam) & 0xffffn);
    const type = Buffer.alloc(4);
    PointerType(id, type);
    const info = Buffer.alloc(144);
    const kind = type.readUInt32LE();
    const read = kind === 2 ? TouchInfo(id, info) : PenInfo(id, info);
    const at = { x: info.readInt32LE(32), y: info.readInt32LE(36) };
    const event = { event: { 581: 'move', 582: 'down', 583: 'up' }[message], id, ...at };
    if (!read) return { ...event, unread: kind };
    if (kind === 2) return { kind: 'touch', ...event };
    const [flags, , pressure, , tiltX, tiltY] = Array.from({ length: 6 }, (_, i) => info.readInt32LE(96 + i * 4));
    return { kind: 'pen', ...event, flags, pressure, tiltX, tiltY };
  };
  RegisterClass({ size: 80, proc: wndProc, background: 6, name: 'XrraProbe' });
  const window = CreateWindow(8, 'XrraProbe', '', 0x90000000, area.x, area.y, area.w, area.h, 0, 0, 0, null);

  const seen = [];
  const hook = (id, type) => {
    const proc = koffi.register((code, wParam, lParam) => {
      if (code === 0) seen.push({ message: Number(wParam), ...koffi.decode(lParam, type) });
      return NextHook(null, code, wParam, lParam);
    }, koffi.pointer(HookProc));
    return { proc, handle: SetHook(id, proc, null, 0) };
  };
  const hooks = [hook(13, KEYHOOK), hook(14, MOUSEHOOK)];
  const pump = async () => {
    for (let i = 0; i < 5; i++) {
      for (let message = {}; Peek(message, null, 0, 0, 1); message = {}) Dispatch(message);
      await sleep(10);
    }
  };
  const capture = async (action) => {
    await pump();
    seen.length = 0;
    action();
    await pump();
    return [...seen];
  };
  const cursor = () => {
    const point = {};
    GetCursorPos(point);
    return point;
  };

  const injector = new WindowsInjector();
  const screen = { x: Metrics(76), y: Metrics(77), width: Metrics(78), height: Metrics(79) };
  check(
    'hooks',
    hooks.every((h) => h.handle),
    screen,
  );

  const right = screen.x + screen.width - 1;
  const bottom = screen.y + screen.height - 1;
  const cx = screen.x + Math.floor(screen.width / 2);
  const cy = screen.y + Math.floor(screen.height / 2);
  const points = [
    [screen.x, screen.y],
    [right, screen.y],
    [screen.x, bottom],
    [right, bottom],
    [cx, cy],
    [0, 0],
    [1, 1],
    [-1, 0],
    [area.x, area.y],
    [area.x + area.w - 1, area.y + area.h - 1],
    [area.x + 834, area.y + 1194],
  ];
  // A run of neighbouring pixels catches rounding that is off by one only now and then.
  for (let i = 0; i < 64; i++) points.push([cx + i, cy + i], [right - i, bottom - i]);
  const wrong = [];
  let tried = 0;
  for (const [x, y] of points) {
    // Corners of the bounding box need not be on any monitor when the monitors differ in size.
    if (!monitorAt(x, y)) continue;
    tried++;
    injector.moveTo(x, y);
    await pump();
    const got = cursor();
    if (got.x !== x || got.y !== y) wrong.push({ want: [x, y], got: [got.x, got.y] });
  }
  check('moveTo', tried > 0 && wrong.length === 0, { tried, wrong: wrong.slice(0, 10) });

  const missed = [];
  for (const [x, y] of points.slice(-20)) {
    injector.moveTo(screen.x < 0 ? 10 : right, 10);
    await pump();
    injector.moveTo(area.x + 5, area.y + 5 + (Math.abs(x + y) % (area.h - 10)));
    await pump();
    if (cursor().x !== area.x + 5) missed.push(cursor());
  }
  check('jumps to another monitor in one go', missed.length === 0, missed);

  // From here on everything lands in the probe's own window.
  const tx = area.x + (area.w >> 1);
  const ty = area.y + (area.h >> 1);
  injector.moveTo(tx, ty);
  // The first click and touch make Windows load a lot in this very thread. On a slow computer that takes so long
  // that Windows skips the hook and gives up the finger.
  injector.button(1, true);
  injector.button(1, false);
  if (injector.touchable) {
    injector.touch([{ id: 0, x: tx, y: ty }]);
    injector.touch([]);
  }
  const loading = Date.now();
  await pump();
  report.note('the first click and touch took', `${Date.now() - loading} ms`);
  await pump();
  const before = cursor();
  injector.moveBy(40, 25);
  await pump();
  const after = cursor();
  check('moveBy', after.x > before.x && after.y > before.y, { before, after });

  for (const [name, button, down, up] of [
    ['left', 1, 0x201, 0x202],
    ['right', 2, 0x204, 0x205],
    ['middle', 4, 0x207, 0x208],
  ]) {
    const events = await capture(() => {
      injector.button(button, true);
      injector.button(button, false);
    });
    const messages = events.map((e) => e.message);
    // The hook reports the physical button, so a swapped mouse shows the other one.
    const swapped = Metrics(23) && button !== 4;
    const want = swapped ? (button === 1 ? [0x204, 0x205] : [0x201, 0x202]) : [down, up];
    check(
      `button ${name}`,
      want.every((m) => messages.includes(m)),
      messages,
    );
    await capture(() => injector.key(0x01, true)); // Escape closes the menu a right click opens
    await capture(() => injector.key(0x01, false));
  }

  const wheel = async (name, args, message, delta) => {
    const events = await capture(() => injector.wheel(...args));
    const got = events.filter((e) => e.message === message).map((e) => e.mouseData >> 16);
    check(name, got.length === 1 && got[0] === delta, got);
    return events;
  };
  await wheel('wheel down', [0, 100, false], 0x20a, -120);
  await wheel('wheel up', [0, -50, false], 0x20a, 60);
  await wheel('wheel right', [100, 0, false], 0x20e, 120);
  const zoom = await wheel('zoom', [0, -100, true], 0x20a, 120);
  const control = zoom.filter((e) => e.vkCode === 0xa2).map((e) => e.message);
  check('zoom holds Ctrl', control.includes(0x100) && control.includes(0x101), control);

  for (const [name, scan, vk] of [
    ['shift', 0x2a, 0xa0],
    ['right ctrl (extended)', 0x11d, 0xa3],
    ['arrow up (extended)', 0x148, 0x26],
    ['numpad 8', 0x48, undefined],
  ]) {
    const events = await capture(() => {
      injector.key(scan, true);
      injector.key(scan, false);
    });
    const got = events.filter((e) => e.scanCode === (scan & 0xff)).map((e) => e.vkCode);
    const extended = events.every((e) => !!(e.flags & 1) === !!(scan & 0x100) || e.scanCode !== (scan & 0xff));
    check(`key ${name}`, got.length === 2 && (vk === undefined || got[0] === vk) && extended, got);
  }

  const text = 'aé€😀\n\t';
  const typed = await capture(() => injector.text(text));
  const units = typed
    .filter((e) => e.message === 0x100)
    .map((e) => (e.vkCode === 0xe7 ? e.scanCode : e.vkCode === 0x0d ? 10 : e.vkCode === 0x09 ? 9 : -e.vkCode));
  const want = [...Array(text.length)].map((_, i) => text.charCodeAt(i));
  check('text', JSON.stringify(units) === JSON.stringify(want), units);

  const near = (event, x, y) => Math.abs(event.x - x) <= 1 && Math.abs(event.y - y) <= 1;
  if (injector.touchable) {
    const failures = injector.failures;
    pointers.length = 0;
    injector.touch([{ id: 0, x: tx, y: ty }]);
    // Longer than Windows keeps a contact without news.
    for (let i = 0; i < 15; i++) await pump();
    injector.touch([
      { id: 0, x: tx + 20, y: ty },
      { id: 1, x: tx - 60, y: ty + 5 },
    ]);
    await pump();
    injector.touch([{ id: 1, x: tx - 80, y: ty + 5 }]);
    await pump();
    injector.touch([]);
    await pump();
    const touches = pointers.filter((e) => e.kind === 'touch');
    const downs = touches.filter((e) => e.event === 'down');
    const ups = touches.filter((e) => e.event === 'up');
    check('touch is accepted', injector.failures === failures, injector.failures - failures);
    check(
      'two fingers arrive where they were put',
      downs.length === 2 && near(downs[0], tx, ty) && near(downs[1], tx - 60, ty + 5) && ups.length === 2,
      { want: [tx, ty], downs, ups, others: pointers.length - touches.length },
    );
    check(
      'a finger moves',
      touches.some((e) => e.event === 'move' && near(e, tx + 20, ty)),
      touches.length,
    );
  } else check('touch', false, 'synthetic touch is not available');

  if (injector.pennable) {
    const failures = injector.failures;
    pointers.length = 0;
    const pen = { x: tx, y: ty, down: false, pressure: 0.5, tiltX: 30, tiltY: -30, eraser: false, barrel: false };
    injector.pen(pen);
    for (let i = 0; i < 15; i++) await pump();
    injector.pen({ ...pen, down: true });
    await pump();
    injector.pen({ ...pen, down: true, x: tx + 20, pressure: 1 });
    await pump();
    injector.pen({ ...pen, x: tx + 30 });
    await pump();
    injector.pen({ ...pen, eraser: true, down: true });
    await pump();
    injector.pen({ ...pen, eraser: true });
    injector.pen(null);
    await pump();
    injector.pen({ ...pen, down: true, barrel: true });
    await pump();
    injector.pen(null);
    await pump();
    const strokes = pointers.filter((e) => e.kind === 'pen');
    const downs = strokes.filter((e) => e.event === 'down');
    check('pen is accepted', injector.failures === failures, injector.failures - failures);
    check(
      'pen hovers, then writes with pressure and tilt',
      strokes[0]?.event === 'move' &&
        downs[0]?.pressure === 512 &&
        downs[0].tiltX === 30 &&
        downs[0].tiltY === -30 &&
        near(downs[0], tx, ty),
      { first: strokes[0], down: downs[0], others: pointers.length - strokes.length },
    );
    check(
      'full pressure',
      strokes.some((e) => e.pressure === 1024 && near(e, tx + 20, ty)),
    );
    // PEN_FLAG_BARREL 1, PEN_FLAG_INVERTED 2, PEN_FLAG_ERASER 4
    check('eraser and barrel button', (downs[1]?.flags & 4) === 4 && (downs[2]?.flags & 1) === 1, downs.slice(1));
  } else check('pen', false, 'synthetic pen is not available');

  injector.moveTo(tx, ty);
  injector.button(1, true);
  injector.button(1, false);
  await pump();
  check('a click brings the window to the front', Foreground() === window);
  check('problem', injector.problem() === null, injector.problem());
  const medium = await askWithFewerRights(atMediumIntegrity);
  check('an administrator window in front is noticed', /administrator window/.test(medium?.problem), medium);
  const standard = extra && (await askWithFewerRights(withoutAdministrators));
  if (extra) check('a standard user may use the driver', standard?.driver === 'opened', standard);
  injector.dispose();
  for (const h of hooks) {
    Unhook(h.handle);
    koffi.unregister(h.proc);
  }
  extra?.remove();
}

if (process.argv[2]) {
  await standardUser(process.argv[2]);
  process.exit();
}
try {
  await main();
} catch (error) {
  check('probe', false, String(error?.stack ?? error));
}
report.finish();
