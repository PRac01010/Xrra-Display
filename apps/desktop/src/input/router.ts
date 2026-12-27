import { type InputEvent, nativeKey } from '@xrra/core';
import { type Contact, type Injector, LEFT, RIGHT } from './types.ts';

/** Where a device's picture is on the desktop, in the injector's own coordinates. */
export interface Target {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Injector units per CSS-sized pixel, so trackpad movement feels the same at every scale. */
  scale: number;
}

interface Device {
  /** Newest message seen that says where pointers are. Older ones may arrive late and are dropped. */
  pointer: number;
  buttons: number;
  readonly keys: Set<number>;
  /** By the device's own number. The number inside is the system's, which all devices share. */
  fingers: ReadonlyMap<number, Contact>;
  pen: boolean;
}

const BUTTONS = [1, 2, 4, 8, 16];
const MAX_FINGERS = 10;

/** Turns what devices report into what the system should be told: ordered, diffed, mapped, and always undone. */
export class InputRouter {
  private readonly devices = new Map<string, Device>();

  constructor(
    private readonly injector: Injector,
    private readonly os: 'mac' | 'windows' | 'linux',
    private readonly target: (key: string) => Target | null,
  ) {}

  private device(key: string): Device {
    let d = this.devices.get(key);
    if (!d) {
      d = { pointer: -1, buttons: 0, keys: new Set(), fingers: new Map(), pen: false };
      this.devices.set(key, d);
    }
    return d;
  }

  handle(key: string, events: readonly InputEvent[]): void {
    const d = this.device(key);
    const at = this.target(key);
    if (!at) {
      // The monitor is being replaced. Nothing can be aimed now, but letting go must never get lost.
      for (const e of events) {
        if (e.k === 'u') this.letGo(d);
        else if (e.k === 'k' && !e.d) this.type(d, e.c, false);
        else if ((e.k === 'm' || e.k === 'r') && !e.b) this.press(d, 0);
        else if (e.k === 'o' || (e.k === 'p' && !e.d)) this.liftPen(d);
        else if (e.k === 't' && !e.p.length) this.touch(d, [], e.c ?? false);
      }
      return;
    }
    // The last column of pixels still belongs to this monitor; one further is its neighbour.
    const px = (x: number): number => at.x + Math.min(at.w - 1, x * at.w);
    const py = (y: number): number => at.y + Math.min(at.h - 1, y * at.h);
    const newer = (n: number): boolean => {
      if (n <= d.pointer) return false;
      d.pointer = n;
      return true;
    };

    for (const e of events) {
      switch (e.k) {
        case 'm':
          if (!newer(e.n)) break;
          this.injector.moveTo(px(e.x), py(e.y));
          this.press(d, e.b);
          break;
        case 'r':
          // Steps add up, so even a late one counts.
          if (e.dx || e.dy) this.injector.moveBy(e.dx * at.scale, e.dy * at.scale);
          if (newer(e.n)) this.press(d, e.b);
          break;
        case 'w':
          this.injector.wheel(e.dx, e.dy, e.z ?? false);
          break;
        case 't':
          if (!newer(e.n) || !this.injector.touchable) break;
          this.touch(
            d,
            e.p.map((c) => ({ id: c.i, x: px(c.x), y: py(c.y) })),
            e.c ?? false,
          );
          break;
        case 'p':
          if (!newer(e.n)) break;
          if (this.injector.pennable) {
            d.pen = true;
            this.injector.pen({
              x: px(e.x),
              y: py(e.y),
              down: e.d,
              pressure: e.q,
              tiltX: e.tx,
              tiltY: e.ty,
              eraser: e.e ?? false,
              barrel: e.b ?? false,
            });
          } else {
            this.injector.moveTo(px(e.x), py(e.y));
            this.press(d, e.d ? (e.b ? RIGHT : LEFT) : 0);
          }
          break;
        case 'o':
          if (newer(e.n)) this.liftPen(d);
          break;
        case 'k':
          this.type(d, e.c, e.d);
          break;
        case 'x':
          this.injector.text(e.s);
          break;
        case 'u':
          newer(e.n);
          this.letGo(d);
          break;
      }
    }
  }

  private press(d: Device, buttons: number): void {
    for (const b of BUTTONS) if ((buttons ^ d.buttons) & b) this.injector.button(b, (buttons & b) !== 0);
    d.buttons = buttons;
  }

  private type(d: Device, code: string, down: boolean): void {
    const native = nativeKey(code, this.os);
    if (native === null) return;
    if (down) {
      // X repeats held keys by itself. Windows and macOS expect the repeats from us.
      if (d.keys.has(native) && this.os === 'linux') return;
      d.keys.add(native);
      this.injector.key(native, true);
    } else if (d.keys.delete(native)) this.injector.key(native, false);
  }

  private liftPen(d: Device): void {
    if (d.pen) this.injector.pen(null);
    else this.press(d, 0);
    d.pen = false;
  }

  /** The system knows one set of fingers, so every report has to name those on the other devices as well. */
  private touch(d: Device, now: readonly Contact[], cancelled: boolean): void {
    if (!now.length && !d.fingers.size) return;
    const others = [...this.devices.values()].filter((o) => o !== d).flatMap((o) => [...o.fingers.values()]);
    // A number that was in use a moment ago would look like the same finger having jumped.
    const used = new Set([...others, ...d.fingers.values()].map((c) => c.id));
    const fingers = new Map<number, Contact>();
    for (const c of now) {
      let id = d.fingers.get(c.id)?.id ?? 0;
      if (!d.fingers.has(c.id)) while (used.has(id)) id++;
      if (id >= MAX_FINGERS) continue;
      used.add(id);
      fingers.set(c.id, { ...c, id });
    }
    d.fingers = fingers;
    this.injector.touch([...others, ...fingers.values()], cancelled);
  }

  private letGo(d: Device): void {
    this.press(d, 0);
    if (d.pen) this.injector.pen(null);
    // Losing the connection is not a tap.
    this.touch(d, [], true);
    for (const k of d.keys) this.injector.key(k, false);
    d.keys.clear();
    d.pen = false;
  }

  /** The device is gone or its page was hidden. A page that comes back starts counting from zero. */
  release(key: string): void {
    const d = this.devices.get(key);
    if (!d) return;
    this.devices.delete(key);
    this.letGo(d);
  }

  releaseAll(): void {
    for (const key of [...this.devices.keys()]) this.release(key);
  }
}
