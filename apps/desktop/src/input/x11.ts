import { createRequire } from 'node:module';
import { KEY_CODES, nativeKey } from '@xrra/core';
import type * as Koffi from 'koffi';
import { BACK, type Contact, FORWARD, type Injector, LEFT, MIDDLE, type PenSample, RIGHT } from './types.ts';

/** `kWheelScrollAmount` in Chromium's ui/events/x/events_x_utils.cc: one X wheel click is 120 pixels. */
export const PIXELS_PER_CLICK = 120;

const BUTTONS: Record<number, number> = { [LEFT]: 1, [MIDDLE]: 2, [RIGHT]: 3, [BACK]: 8, [FORWARD]: 9 };
const CONTROL_L = 0xffe3;
const SHIFT_L = 0xffe1;
const CAPS_LOCK = 0xffe5;
const RETURN = 0xff0d;
const TAB = 0xff09;
const LOCK_MASK = 2;
const USE_CORE_KBD = 0x100;

/** How long a borrowed keycode keeps its character after being typed, so slow programs still read it right. */
const REUSE_MS = 150;
const SETTLE_MS = 40;
/** Idle time after which borrowed keycodes are emptied again. */
const RESTORE_MS = 2000;

export function keysymFor(codePoint: number): number | null {
  if (codePoint === 10) return RETURN;
  if (codePoint === 9) return TAB;
  if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0)) return null;
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return null;
  return codePoint < 0x100 ? codePoint : 0x01000000 + codePoint;
}

// biome-ignore lint/suspicious/noExplicitAny: koffi functions are untyped
type Fn = (...args: any[]) => any;

interface Xlib {
  koffi: typeof Koffi;
  f: Record<string, Fn>;
}

let xlib: Xlib | undefined;
/** Displays whose errors are ours to swallow, mapped to what to do when the connection dies. */
const ours = new Map<string, () => void>();

function loadXlib(): Xlib {
  if (xlib) return xlib;
  // The packaged app is bundled as CommonJS, where import.meta.url is not available.
  const load = typeof require === 'function' ? require : createRequire(import.meta.url);
  const koffi = load('koffi') as typeof Koffi;
  const x11 = koffi.load('libX11.so.6');
  const xtst = koffi.load('libXtst.so.6');
  const f: Record<string, Fn> = {};
  const declare = (lib: typeof x11, ...prototypes: string[]): void => {
    for (const prototype of prototypes) {
      const name = /(\w+)\(/.exec(prototype)?.[1] as string;
      f[name] = lib.func(prototype) as Fn;
    }
  };
  const errorProto = koffi.proto('int XrraErrorHandler(void *display, void *event)');
  const ioProto = koffi.proto('int XrraIOErrorHandler(void *display)');
  const exitProto = koffi.proto('void XrraIOExitHandler(void *display, void *data)');
  declare(
    x11,
    'void *XOpenDisplay(str name)',
    'int XCloseDisplay(void *d)',
    'int XFlush(void *d)',
    'int XSync(void *d, int discard)',
    'int XFree(void *p)',
    'int XDisplayKeycodes(void *d, _Out_ int *min, _Out_ int *max)',
    'void *XGetKeyboardMapping(void *d, uint8_t first, int count, _Out_ int *per)',
    'int XChangeKeyboardMapping(void *d, int first, int per, const unsigned long *keysyms, int count)',
    'uint8_t XKeysymToKeycode(void *d, unsigned long keysym)',
    'int XkbGetState(void *d, unsigned int device, _Out_ uint8_t *state)',
  );
  declare(
    xtst,
    'int XTestQueryExtension(void *d, _Out_ int *event, _Out_ int *error, _Out_ int *major, _Out_ int *minor)',
    'int XTestFakeMotionEvent(void *d, int screen, int x, int y, unsigned long delay)',
    'int XTestFakeRelativeMotionEvent(void *d, int x, int y, unsigned long delay)',
    'int XTestFakeButtonEvent(void *d, unsigned int button, int press, unsigned long delay)',
    'int XTestFakeKeyEvent(void *d, unsigned int keycode, int press, unsigned long delay)',
  );

  const key = (display: unknown): string => String(koffi.address(display as never));
  const chain = (previous: unknown, proto: Koffi.TypeObject, ...args: unknown[]): number =>
    previous ? (koffi.call(previous as never, proto, ...args) as number) : 0;

  const setError = x11.func('void *XSetErrorHandler(XrraErrorHandler *handler)') as Fn;
  const setIOError = x11.func('void *XSetIOErrorHandler(XrraIOErrorHandler *handler)') as Fn;
  // Without this (libX11 1.7+) Xlib exits the process once the IO error handler returns.
  const setExit = x11.func('void XSetIOErrorExitHandler(void *d, XrraIOExitHandler *handler, void *data)') as Fn;

  let previousError: unknown = null;
  let previousIO: unknown = null;
  const onError = koffi.register(
    (display: unknown, event: unknown) =>
      ours.has(key(display)) ? 0 : chain(previousError, errorProto, display, event),
    koffi.pointer(errorProto),
  );
  const onIO = koffi.register(
    (display: unknown) => (ours.has(key(display)) ? 0 : chain(previousIO, ioProto, display)),
    koffi.pointer(ioProto),
  );
  const onExit = koffi.register((display: unknown) => ours.get(key(display))?.(), koffi.pointer(exitProto));
  previousError = setError(onError);
  previousIO = setIOError(onIO);
  f.watch = (display: unknown, lost: () => void) => {
    ours.set(key(display), lost);
    setExit(display, onExit, null);
  };
  f.forget = (display: unknown) => ours.delete(key(display));

  xlib = { koffi, f };
  return xlib;
}

interface Borrowed {
  keycode: number;
  keysym: number;
  usedAt: number;
}

interface Connection {
  f: Record<string, Fn>;
  koffi: typeof Koffi;
  display: unknown;
  spares: Borrowed[];
  /** keysym -> where the current layout already has it (first group, plain or shifted). */
  layout: Map<number, { keycode: number; shift: boolean }>;
}

export interface X11InjectorOptions {
  env?: NodeJS.ProcessEnv;
}

export class X11Injector implements Injector {
  readonly touchable = false;
  readonly pennable = false;
  private readonly env: NodeJS.ProcessEnv;
  private connection: Connection | null = null;
  private failure: string | null = null;
  private disposed = false;
  private wheelX = 0;
  private wheelY = 0;
  private moveX = 0;
  private moveY = 0;
  private readonly held = new Set<number>();
  /** Work waiting behind a paused `text()`, so that later input cannot overtake it. */
  private readonly pending: (() => number | undefined)[] = [];
  private timer: NodeJS.Timeout | undefined;
  private restoreTimer: NodeJS.Timeout | undefined;
  private drained: (() => void)[] = [];

  constructor(options: X11InjectorOptions = {}) {
    this.env = options.env ?? process.env;
  }

  problem(): string | null {
    this.connect();
    return this.failure;
  }

  moveTo(x: number, y: number): void {
    this.act(({ f, display }) => f.XTestFakeMotionEvent?.(display, -1, Math.round(x), Math.round(y), 0));
  }

  moveBy(dx: number, dy: number): void {
    this.moveX += dx;
    this.moveY += dy;
    const x = Math.trunc(this.moveX);
    const y = Math.trunc(this.moveY);
    this.moveX -= x;
    this.moveY -= y;
    if (x || y) this.act(({ f, display }) => f.XTestFakeRelativeMotionEvent?.(display, x, y, 0));
  }

  button(button: number, down: boolean): void {
    const number = BUTTONS[button];
    if (number) this.act(({ f, display }) => f.XTestFakeButtonEvent?.(display, number, Number(down), 0));
  }

  wheel(dx: number, dy: number, zoom: boolean): void {
    if (dx * this.wheelX < 0) this.wheelX = 0;
    if (dy * this.wheelY < 0) this.wheelY = 0;
    this.wheelX += dx;
    this.wheelY += dy;
    const x = Math.trunc(this.wheelX / PIXELS_PER_CLICK);
    const y = Math.trunc(this.wheelY / PIXELS_PER_CLICK);
    this.wheelX -= x * PIXELS_PER_CLICK;
    this.wheelY -= y * PIXELS_PER_CLICK;
    if (!x && !y) return;
    this.act((c) => {
      const control = zoom ? c.f.XKeysymToKeycode?.(c.display, CONTROL_L) : 0;
      const press = control && !this.held.has(control);
      if (press) this.fakeKey(c, control, true);
      const click = (button: number, times: number): void => {
        for (let i = 0; i < Math.min(times, 50); i++) {
          c.f.XTestFakeButtonEvent?.(c.display, button, 1, 0);
          c.f.XTestFakeButtonEvent?.(c.display, button, 0, 0);
        }
      };
      click(y > 0 ? 5 : 4, Math.abs(y));
      click(x > 0 ? 7 : 6, Math.abs(x));
      if (press) this.fakeKey(c, control, false);
    });
  }

  key(native: number, down: boolean): void {
    if (!Number.isInteger(native) || native < 8 || native > 255) return;
    this.act((c) => {
      if (down) this.held.add(native);
      else this.held.delete(native);
      this.fakeKey(c, native, down);
    });
  }

  text(text: string): void {
    const keysyms: number[] = [];
    for (const char of text.replace(/\r\n?/g, '\n')) {
      const keysym = keysymFor(char.codePointAt(0) as number);
      if (keysym !== null) keysyms.push(keysym);
    }
    if (!keysyms.length) return;
    let index = 0;
    let capsWasOn: boolean | undefined;
    this.enqueue(() => {
      const c = this.connection;
      if (!c) return;
      clearTimeout(this.restoreTimer);
      const state = Buffer.alloc(32);
      c.f.XkbGetState?.(c.display, USE_CORE_KBD, state);
      const otherGroup = state[0] !== 0;
      const caps = c.f.XKeysymToKeycode?.(c.display, CAPS_LOCK) as number;
      if (capsWasOn === undefined) {
        capsWasOn = caps !== 0 && ((state[6] as number) & LOCK_MASK) !== 0;
        if (capsWasOn) this.tap(c, caps);
        this.readLayout(c);
      }
      for (; index < keysyms.length; index++) {
        const keysym = keysyms[index] as number;
        const known = otherGroup ? undefined : c.layout.get(keysym);
        if (known) {
          const shift = c.f.XKeysymToKeycode?.(c.display, SHIFT_L) as number;
          const press = known.shift && !this.held.has(shift);
          if (press) this.fakeKey(c, shift, true);
          this.tap(c, known.keycode);
          if (press) this.fakeKey(c, shift, false);
          continue;
        }
        const spare = c.spares.find((s) => s.keysym === keysym);
        if (!spare) {
          if (!c.spares.length) continue;
          const missing = keysyms.slice(index).filter((k) => otherGroup || !c.layout.has(k));
          return this.borrow(c, missing);
        }
        spare.usedAt = Date.now();
        this.tap(c, spare.keycode);
      }
      if (capsWasOn) this.tap(c, caps);
      c.f.XFlush?.(c.display);
      this.restoreTimer = setTimeout(() => this.restore(), RESTORE_MS);
      this.restoreTimer.unref();
      return undefined;
    });
  }

  touch(_contacts: readonly Contact[]): void {}

  pen(_sample: PenSample | null): void {}

  /** Resolves when everything asked for so far has been sent to the X server. */
  idle(): Promise<void> {
    return this.pending.length ? new Promise((resolve) => this.drained.push(resolve)) : Promise.resolve();
  }

  dispose(): void {
    clearTimeout(this.timer);
    clearTimeout(this.restoreTimer);
    this.pending.length = 0;
    for (const resolve of this.drained.splice(0)) resolve();
    this.restore();
    this.disposed = true;
    const c = this.connection;
    this.connection = null;
    if (!c) return;
    c.f.XCloseDisplay?.(c.display);
    c.f.forget?.(c.display);
  }

  private connect(): Connection | null {
    if (this.connection || this.failure || this.disposed) return this.connection;
    if (this.env.XDG_SESSION_TYPE === 'wayland' || this.env.WAYLAND_DISPLAY) {
      this.failure = 'Wayland does not let apps control the mouse and keyboard; log in with "Xorg" to use input.';
      return null;
    }
    if (!this.env.DISPLAY) {
      this.failure = 'There is no X11 desktop to send input to.';
      return null;
    }
    let lib: Xlib;
    try {
      lib = loadXlib();
    } catch {
      this.failure = 'Input needs the X11 test library; install the package libxtst6 and restart.';
      return null;
    }
    const { f, koffi } = lib;
    const display = f.XOpenDisplay?.(this.env.DISPLAY);
    if (!display) {
      this.failure = 'The X server refused the connection, so input cannot be sent.';
      return null;
    }
    f.watch?.(display, () => {
      this.connection = null;
      this.failure = 'The connection to the X server was lost; restart the app.';
    });
    if (!f.XTestQueryExtension?.(display, [0], [0], [0], [0])) {
      f.XCloseDisplay?.(display);
      f.forget?.(display);
      this.failure = 'This X server has the XTEST extension switched off, so input cannot be sent.';
      return null;
    }
    this.connection = { f, koffi, display, spares: [], layout: new Map() };
    this.findSpares(this.connection);
    return this.connection;
  }

  private act(job: (c: Connection) => void): void {
    this.enqueue(() => {
      const c = this.connection;
      if (!c) return;
      job(c);
      c.f.XFlush?.(c.display);
      return undefined;
    });
  }

  private enqueue(job: () => number | undefined): void {
    if (!this.connect()) return;
    this.pending.push(job);
    if (this.pending.length === 1) this.drain();
  }

  private drain(): void {
    while (this.pending.length) {
      const wait = this.pending[0]?.();
      if (wait !== undefined) {
        this.timer = setTimeout(() => this.drain(), wait);
        return;
      }
      this.pending.shift();
    }
    for (const resolve of this.drained.splice(0)) resolve();
  }

  private fakeKey(c: Connection, keycode: number, down: boolean): void {
    c.f.XTestFakeKeyEvent?.(c.display, keycode, Number(down), 0);
  }

  private tap(c: Connection, keycode: number): void {
    this.fakeKey(c, keycode, true);
    this.fakeKey(c, keycode, false);
  }

  private keyboard(c: Connection): { min: number; per: number; keysyms: number[] } {
    const min = [0];
    const max = [0];
    const per = [0];
    c.f.XDisplayKeycodes?.(c.display, min, max);
    const count = (max[0] as number) - (min[0] as number) + 1;
    const data = c.f.XGetKeyboardMapping?.(c.display, min[0], count, per);
    if (!data) return { min: 8, per: 1, keysyms: [] };
    // C longs, 64-bit on every Linux Electron supports. koffi may hand back a BigUint64Array, whose map() stays BigInt.
    const longs = c.koffi.decode(data, 'unsigned long', count * (per[0] as number)) as ArrayLike<number | bigint>;
    const keysyms = Array.from(longs, Number);
    c.f.XFree?.(data);
    return { min: min[0] as number, per: per[0] as number, keysyms };
  }

  private findSpares(c: Connection): void {
    const { min, per, keysyms } = this.keyboard(c);
    const reserved = new Set(KEY_CODES.map((code) => nativeKey(code, 'linux')));
    for (let i = 0; i * per < keysyms.length; i++) {
      const keycode = min + i;
      if (reserved.has(keycode) || keysyms.slice(i * per, (i + 1) * per).some((k) => k !== 0)) continue;
      c.spares.push({ keycode, keysym: 0, usedAt: 0 });
    }
  }

  private readLayout(c: Connection): void {
    const { min, per, keysyms } = this.keyboard(c);
    const borrowed = new Set(c.spares.map((s) => s.keycode));
    c.layout.clear();
    for (const level of [0, 1]) {
      if (level >= per) break;
      for (let i = 0; i * per < keysyms.length; i++) {
        const keysym = keysyms[i * per + level] as number;
        if (keysym && !borrowed.has(min + i) && !c.layout.has(keysym))
          c.layout.set(keysym, { keycode: min + i, shift: level === 1 });
      }
    }
  }

  /** Puts characters the layout lacks on unused keys. Returns how long to wait before pressing them. */
  private borrow(c: Connection, missing: readonly number[]): number {
    const now = Date.now();
    let mapped = false;
    let oldest = 0;
    for (const keysym of new Set(missing)) {
      if (c.spares.some((s) => s.keysym === keysym)) continue;
      const spare = c.spares.reduce((a, b) => (b.usedAt < a.usedAt ? b : a));
      oldest = spare.usedAt;
      if (oldest + REUSE_MS > now) break;
      this.map(c, spare, keysym);
      spare.usedAt = now;
      mapped = true;
    }
    c.f.XFlush?.(c.display);
    // Programs read the new layout in their own time. Keys pressed before that would mean nothing to them.
    return mapped ? SETTLE_MS : Math.max(1, oldest + REUSE_MS - now);
  }

  private map(c: Connection, spare: Borrowed, keysym: number): void {
    // Both shift levels, or the server would treat a lone letter as a lower/upper case pair.
    const pair = new BigUint64Array([BigInt(keysym), BigInt(keysym)]);
    c.f.XChangeKeyboardMapping?.(c.display, spare.keycode, 2, pair, 1);
    c.f.XSync?.(c.display, 0);
    spare.keysym = keysym;
  }

  private restore(): void {
    const c = this.connection;
    if (!c) return;
    for (const spare of c.spares) if (spare.keysym) this.map(c, spare, 0);
  }
}
