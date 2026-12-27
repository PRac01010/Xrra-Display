/**
 * Input on Windows through SendInput and synthetic pointer devices.
 *
 * Coordinates are physical pixels only in a per-monitor DPI aware process. Electron already is;
 * anything else must call SetProcessDpiAwarenessContext before constructing this.
 */
import { createRequire } from 'node:module';
import { BACK, type Contact, FORWARD, type Injector, LEFT, MIDDLE, type PenSample, RIGHT } from './types.ts';
import {
  encodeKey,
  encodeMouse,
  encodePen,
  encodeText,
  encodeTouch,
  INPUT_SIZE,
  MOUSE,
  type PenFrame,
  type PenState,
  POINTER,
  type PointerContact,
  PT_PEN,
  PT_TOUCH,
  penFrames,
  penHold,
  type Screen,
  type TouchState,
  toAbsolute,
  touchFrame,
  WheelAccumulator,
} from './windows-structs.ts';

export type DeviceHandle = unknown;

export interface PointerApi {
  create(type: number, maxContacts: number): DeviceHandle | null;
  inject(device: DeviceHandle, info: Buffer, count: number): boolean;
  destroy(device: DeviceHandle): void;
}

export interface Win32 {
  systemMetrics(index: number): number;
  /** Returns how many inputs were accepted. */
  sendInput(count: number, inputs: Buffer): number;
  lastError(): number;
  /** Whether the window in front belongs to a program with more rights than ours. */
  foregroundElevated(): boolean;
  /** Null before Windows 10 1809. */
  pointer: PointerApi | null;
}

const ERROR_ACCESS_DENIED = 5;
const ERROR_NOT_READY = 21;
const SM_SWAPBUTTON = 23;
const SM_VIRTUALSCREEN = [76, 77, 78, 79] as const;
const CONTROL = 0x1d;
const KEEPALIVE_MS = 50;
const METRICS_MAX_AGE_MS = 1000;
const FOREGROUND_MAX_AGE_MS = 500;

const BUTTONS: Record<number, { down: number; up: number; data: number }> = {
  [LEFT]: { down: MOUSE.LEFTDOWN, up: MOUSE.LEFTUP, data: 0 },
  [RIGHT]: { down: MOUSE.RIGHTDOWN, up: MOUSE.RIGHTUP, data: 0 },
  [MIDDLE]: { down: MOUSE.MIDDLEDOWN, up: MOUSE.MIDDLEUP, data: 0 },
  [BACK]: { down: MOUSE.XDOWN, up: MOUSE.XUP, data: 1 },
  [FORWARD]: { down: MOUSE.XDOWN, up: MOUSE.XUP, data: 2 },
};

function loadWin32(): Win32 {
  // The packaged main process is CommonJS, tests and tools are ES modules.
  const load = typeof require === 'function' ? require : createRequire(import.meta.url);
  const koffi = load('koffi') as typeof import('koffi');
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  let pointer: PointerApi | null = null;
  try {
    const create = user32.func('void * __stdcall CreateSyntheticPointerDevice(uint32_t type, uint32_t n, int mode)');
    const inject = user32.func('int __stdcall InjectSyntheticPointerInput(void *d, const void *info, uint32_t n)');
    const destroy = user32.func('void __stdcall DestroySyntheticPointerDevice(void *d)');
    pointer = {
      create: (type, n) => create(type, n, 1 /* POINTER_FEEDBACK_DEFAULT */),
      inject: (device, info, n) => inject(device, info, n) !== 0,
      destroy: (device) => void destroy(device),
    };
  } catch {
    // The functions do not exist on this version of Windows.
  }
  const lastError = kernel32.func('uint32_t __stdcall GetLastError()');
  return {
    foregroundElevated: foregroundCheck(koffi),
    systemMetrics: user32.func('int __stdcall GetSystemMetrics(int index)'),
    sendInput: (() => {
      const send = user32.func('uint32_t __stdcall SendInput(uint32_t n, const void *inputs, int size)');
      return (count: number, inputs: Buffer) => send(count, inputs, INPUT_SIZE);
    })(),
    lastError,
    pointer,
  };
}

/**
 * Windows drops input for programs with more rights without telling SendInput's caller, so this looks at
 * who would receive it. A program we may not even look at counts as having more rights.
 */
function foregroundCheck(koffi: typeof import('koffi')): () => boolean {
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  const advapi32 = koffi.load('advapi32.dll');
  const foreground = user32.func('intptr_t __stdcall GetForegroundWindow()');
  const processOf = user32.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t window, void *process)');
  const openProcess = kernel32.func('intptr_t __stdcall OpenProcess(uint32_t access, int inherit, uint32_t process)');
  const closeHandle = kernel32.func('int __stdcall CloseHandle(intptr_t handle)');
  const openToken = advapi32.func('int __stdcall OpenProcessToken(intptr_t process, uint32_t access, void *token)');
  const tokenInfo = advapi32.func(
    'int __stdcall GetTokenInformation(intptr_t token, int kind, void *out, uint32_t size, void *needed)',
  );

  const integrity = (pid: number): number | null => {
    const program = openProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, 0, pid);
    if (!program) return null;
    const token = Buffer.alloc(8);
    const opened = openToken(program, 8 /* TOKEN_QUERY */, token);
    closeHandle(program);
    if (!opened) return null;
    const label = Buffer.alloc(64);
    const size = Buffer.alloc(4);
    const read = tokenInfo(token.readBigInt64LE(), 25 /* TokenIntegrityLevel */, label, label.length, size);
    closeHandle(token.readBigInt64LE());
    // The level is the last number of the SID at the end of the answer.
    return read ? label.readUInt32LE(size.readUInt32LE() - 4) : null;
  };
  const ours = integrity(process.pid) ?? 0;

  return () => {
    const window = foreground();
    if (!window) return false;
    const pid = Buffer.alloc(4);
    processOf(window, pid);
    const theirs = integrity(pid.readUInt32LE());
    return theirs === null || theirs > ours;
  };
}

interface Device {
  type: number;
  contacts: number;
  handle: DeviceHandle | null;
}

export class WindowsInjector implements Injector {
  readonly touchable: boolean;
  readonly pennable: boolean;
  /** Failed calls into Windows, for diagnostics. */
  failures = 0;

  private readonly win32: Win32;
  private readonly touchDevice: Device = { type: PT_TOUCH, contacts: 10, handle: null };
  private readonly penDevice: Device = { type: PT_PEN, contacts: 1, handle: null };
  private screen: Screen = { x: 0, y: 0, width: 1, height: 1 };
  private screenReadAt = 0;
  private swapped = false;
  private denied = 0;
  private elevated = false;
  private foregroundReadAt = 0;
  private disposed = false;
  private touches: TouchState = new Map();
  private stylus: PenState = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly wheelX = new WheelAccumulator();
  private readonly wheelY = new WheelAccumulator();
  private restX = 0;
  private restY = 0;
  private readonly keys = new Set<number>();
  private readonly buttons = new Set<number>();

  constructor(win32: Win32 = loadWin32()) {
    this.win32 = win32;
    this.refreshMetrics();
    this.touchable = this.open(this.touchDevice);
    this.pennable = this.open(this.penDevice);
  }

  /** Call when displays change; positions also re-read them once they are a second old. */
  refreshMetrics(): void {
    const [x, y, width, height] = SM_VIRTUALSCREEN.map((i) => this.win32.systemMetrics(i)) as [
      number,
      number,
      number,
      number,
    ];
    this.swapped = this.win32.systemMetrics(SM_SWAPBUTTON) !== 0;
    const old = this.screen;
    const first = this.screenReadAt === 0;
    this.screenReadAt = Date.now();
    this.screen = { x, y, width: Math.max(1, width), height: Math.max(1, height) };
    // A topology change cancels injected contacts, and their relative positions are stale.
    if (!first && (old.x !== x || old.y !== y || old.width !== width || old.height !== height)) {
      this.resetTouch();
      this.resetPen();
    }
  }

  problem(): string | null {
    if (this.denied < 3 && !this.elevated) return null;
    return 'Windows is blocking input because an administrator window or the sign-in screen is in front: close or minimise it, or unlock the computer.';
  }

  moveTo(x: number, y: number): void {
    this.freshMetrics();
    const flags = MOUSE.MOVE | MOUSE.ABSOLUTE | MOUSE.VIRTUALDESK;
    const move = encodeMouse({ flags, ...toAbsolute(x, y, this.screen) });
    // On its way to another monitor Windows often stops the pointer at the border. The second move gets it there.
    this.send(Buffer.concat([move, move]));
  }

  /** Windows applies the person's pointer speed and acceleration to these, as to a real mouse. */
  moveBy(dx: number, dy: number): void {
    this.restX += dx;
    this.restY += dy;
    const x = Math.trunc(this.restX);
    const y = Math.trunc(this.restY);
    if (!x && !y) return;
    this.restX -= x;
    this.restY -= y;
    this.send(encodeMouse({ flags: MOUSE.MOVE, dx: x, dy: y }));
  }

  button(button: number, down: boolean): void {
    // "Left" from a device means the primary button, even for a left-handed setup.
    const physical = this.swapped && (button === LEFT || button === RIGHT) ? button ^ (LEFT | RIGHT) : button;
    const spec = BUTTONS[physical];
    if (!spec) return;
    if (down) this.buttons.add(button);
    else this.buttons.delete(button);
    this.send(encodeMouse({ flags: down ? spec.down : spec.up, data: spec.data }));
  }

  wheel(dx: number, dy: number, zoom: boolean): void {
    const inputs: Buffer[] = [];
    // Windows counts a positive vertical wheel as scrolling up, the opposite of our contract.
    const vertical = this.wheelY.take(-dy);
    const horizontal = zoom ? 0 : this.wheelX.take(dx);
    if (vertical) inputs.push(encodeMouse({ flags: MOUSE.WHEEL, data: vertical }));
    if (horizontal) inputs.push(encodeMouse({ flags: MOUSE.HWHEEL, data: horizontal }));
    if (!inputs.length) return;
    if (zoom && !this.keys.has(CONTROL) && !this.keys.has(CONTROL | 0x100)) {
      inputs.unshift(encodeKey(CONTROL, true));
      inputs.push(encodeKey(CONTROL, false));
    }
    this.send(Buffer.concat(inputs));
  }

  key(native: number, down: boolean): void {
    if (down) this.keys.add(native);
    else this.keys.delete(native);
    this.send(encodeKey(native, down));
  }

  text(text: string): void {
    const inputs = encodeText(text);
    const chunk = 256 * INPUT_SIZE;
    for (let at = 0; at < inputs.length; at += chunk) this.send(inputs.subarray(at, at + chunk));
  }

  touch(contacts: readonly Contact[], cancelled = false): void {
    if (this.disposed || !this.touchable) return;
    this.freshMetrics();
    const { frame, next } = touchFrame(this.touches, contacts, this.screen, cancelled);
    if (!frame.length) return;
    this.touches = next;
    if (!this.inject(this.touchDevice, encodeTouch(frame), frame.length)) this.resetTouch();
    this.keepAlive();
  }

  pen(sample: PenSample | null): void {
    if (this.disposed || !this.pennable) return;
    this.freshMetrics();
    const { frames, next } = penFrames(this.stylus, sample, this.screen);
    this.stylus = next;
    this.injectPen(frames);
    this.keepAlive();
  }

  dispose(): void {
    if (this.disposed) return;
    if (this.touches.size) this.touch([], true);
    if (this.stylus) this.pen(null);
    for (const native of this.keys) this.key(native, false);
    for (const button of this.buttons) this.button(button, false);
    this.disposed = true;
    this.touches = new Map();
    this.stylus = null;
    this.keepAlive();
    this.close(this.touchDevice);
    this.close(this.penDevice);
  }

  private freshMetrics(): void {
    if (Date.now() - this.screenReadAt >= METRICS_MAX_AGE_MS) this.refreshMetrics();
  }

  private checkForeground(): void {
    if (Date.now() - this.foregroundReadAt < FOREGROUND_MAX_AGE_MS) return;
    this.foregroundReadAt = Date.now();
    this.elevated = this.win32.foregroundElevated();
  }

  private send(inputs: Buffer): void {
    if (this.disposed) return;
    this.checkForeground();
    const count = inputs.length / INPUT_SIZE;
    if (this.win32.sendInput(count, inputs) === count) {
      this.denied = 0;
      return;
    }
    this.failures++;
    if (this.win32.lastError() === ERROR_ACCESS_DENIED) this.denied++;
  }

  private open(device: Device): boolean {
    device.handle ??= this.win32.pointer?.create(device.type, device.contacts) || null;
    return device.handle !== null;
  }

  private close(device: Device): void {
    if (device.handle !== null) this.win32.pointer?.destroy(device.handle);
    device.handle = null;
  }

  private inject(device: Device, info: Buffer, count: number): boolean {
    const api = this.win32.pointer;
    if (!api || !this.open(device)) return false;
    this.checkForeground();
    for (let attempt = 0; attempt < 5; attempt++) {
      if (api.inject(device.handle, info, count)) return true;
      if (this.win32.lastError() !== ERROR_NOT_READY) break;
      // Two frames closer than 0.1 ms are refused.
      const until = performance.now() + 0.2;
      while (performance.now() < until);
    }
    this.failures++;
    return false;
  }

  private injectPen(frames: readonly PenFrame[]): void {
    for (const frame of frames) {
      if (this.inject(this.penDevice, encodePen(frame), 1)) continue;
      this.resetPen();
      return;
    }
  }

  /** Destroying the device is the one sure way to leave no contact stuck down. */
  private resetTouch(): void {
    this.touches = new Map();
    this.close(this.touchDevice);
    if (this.touchable) this.open(this.touchDevice);
    this.keepAlive();
  }

  private resetPen(): void {
    this.stylus = null;
    this.close(this.penDevice);
    if (this.pennable) this.open(this.penDevice);
    this.keepAlive();
  }

  private keepAlive(): void {
    const needed = this.touches.size > 0 || this.stylus !== null;
    if (needed && !this.timer) {
      this.timer = setInterval(() => this.hold(), KEEPALIVE_MS);
      this.timer.unref?.();
    } else if (!needed && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private hold(): void {
    if (this.touches.size) {
      const flags = POINTER.INRANGE | POINTER.INCONTACT | POINTER.UPDATE;
      const frame: PointerContact[] = [...this.touches].map(([id, at]) => ({ id, ...at, flags }));
      if (!this.inject(this.touchDevice, encodeTouch(frame), frame.length)) this.resetTouch();
    }
    if (this.stylus) this.injectPen([penHold(this.stylus)]);
  }
}
