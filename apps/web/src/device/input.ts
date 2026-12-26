import {
  type DevicePrefs,
  type Finger,
  Gestures,
  type HostCaps,
  type InputEvent,
  type Rect,
  toUnit,
  translateKey,
} from '@xrra/core';
import { isApple } from './env.ts';
import { codeForChar, diffText } from './typing.ts';

export interface InputOptions {
  /** Transparent layer above the picture. */
  surface: HTMLElement;
  /** Off-screen field that summons the on-screen keyboard. */
  field: HTMLTextAreaElement;
  /** Where the picture is, in page pixels. */
  picture(): Rect;
  send(events: InputEvent[], fast: boolean): void;
  /** Press-and-hold was recognised here. */
  hold(x: number, y: number): void;
  menu(): void;
  /** Any touch: browsers only allow sound and full screen in response to one. */
  tapped(): void;
  modifiers(held: ReadonlySet<string>): void;
}

type Config = Pick<DevicePrefs, 'touch' | 'drag' | 'keyboard'> & {
  caps: HostCaps;
  hostOs: 'mac' | 'windows' | 'linux' | 'browser';
};

const MODIFIERS = new Set([
  'ControlLeft',
  'ControlRight',
  'ShiftLeft',
  'ShiftRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
]);
/** Zero-width characters, so Backspace always has something to delete and tells us about it. */
const PAD = '\u200b'.repeat(8);
const PALM_MS = 500;
/** How long moves stay on the slower, reliable way after a button changed, so that none can overtake the change. */
const SETTLE_MS = 500;
const LINE_PX = 33;

/** Turns touches, pens, mice and keyboards into messages for the computer. */
export class DeviceInput {
  private n = 0;
  private config: Config = {
    touch: 'direct',
    drag: 'scroll',
    keyboard: true,
    caps: { extend: false, input: false, touch: false, pen: false, audio: false },
    hostOs: 'browser',
  };
  private readonly gestures: Gestures;
  private readonly fingers = new Map<number, Finger>();
  private raw = false;
  private penDown = false;
  private penAt = Number.NEGATIVE_INFINITY;
  private penNear = false;
  private buttons = 0;
  private changedAt = Number.NEGATIVE_INFINITY;
  /** Last pointer position sent the fast way, which may not have arrived. */
  private unsure: { x: number; y: number; b: number } | null = null;
  private readonly keys = new Set<string>();
  private caps: boolean | undefined;
  private readonly sticky = new Set<string>();
  private ticking = false;
  private typed = PAD;
  private composing = false;
  private paused = true;
  private readonly undo: Array<() => void> = [];

  constructor(private readonly o: InputOptions) {
    this.gestures = new Gestures(
      {
        mouse: (x, y, b) => this.moved(x, y, b),
        relative: (dx, dy, b) => {
          const changed = b !== this.buttons;
          this.buttons = b;
          // Relative steps add up, so none may go missing.
          if (changed || dx || dy) o.send([{ k: 'r', n: this.next(), dx, dy, b }], false);
        },
        wheel: (dx, dy, z) => this.scrolled(dx, dy, z ?? false),
        hold: (x, y) => o.hold(x, y),
        menu: () => o.menu(),
      },
      { mode: 'direct', drag: 'scroll' },
    );
    this.listen();
  }

  private next(): number {
    return ++this.n;
  }

  configure(c: Config): void {
    this.config = c;
    this.gestures.config = { mode: c.touch === 'trackpad' ? 'trackpad' : 'direct', drag: c.drag };
    // Windows understands fingers better than we can imitate, unless dragging was asked for.
    this.raw = c.caps.touch && c.touch === 'direct' && c.drag === 'scroll';
  }

  /** While a panel is open the page keeps its own keyboard and touches. */
  pause(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) this.releaseAll();
  }

  private on<E extends Event>(target: EventTarget, types: string, fn: (e: E) => void): void {
    for (const type of types.split(' ')) {
      const listener = fn as (e: Event) => void;
      target.addEventListener(type, listener, { passive: false });
      this.undo.push(() => target.removeEventListener(type, listener));
    }
  }

  private listen(): void {
    const { surface, field } = this.o;
    const stop = (e: Event): void => e.preventDefault();
    // Safari ignores the page's wish not to be zoomed, and there would be no way back on top of the picture.
    this.on(document, 'gesturestart gesturechange', stop);
    // Safari lets a page play sound when a finger lifts, not when it lands.
    this.on(surface, 'pointerup touchend', () => {
      if (!this.paused) this.o.tapped();
    });
    this.on(surface, 'contextmenu selectstart dragstart dblclick', stop);
    this.on<WheelEvent>(surface, 'wheel', (e) => this.wheel(e));
    if (window.PointerEvent) {
      this.on(surface, 'touchstart touchmove touchend', stop);
      this.on<PointerEvent>(surface, 'pointerdown pointermove pointerup pointercancel pointerleave', (e) =>
        this.pointer(e),
      );
    } else {
      this.on<TouchEvent>(surface, 'touchstart touchmove touchend touchcancel', (e) => this.touchEvent(e));
      this.on<MouseEvent>(surface, 'mousedown mousemove mouseup', (e) => {
        e.preventDefault();
        this.mouse(e.clientX, e.clientY, e.buttons);
      });
    }
    this.on<KeyboardEvent>(window, 'keydown', (e) => this.keydown(e));
    this.on<KeyboardEvent>(window, 'keyup', (e) => this.keyup(e));
    this.on(window, 'blur pagehide', () => this.releaseAll());
    // Not left to the focus event, which waits while another window is active. An empty field would read as deletions.
    field.value = PAD;
    this.on(field, 'focus', () => this.resetField());
    this.on(field, 'compositionstart', () => {
      this.composing = true;
    });
    this.on(field, 'compositionend', () => {
      this.composing = false;
      this.readField();
      this.resetField();
    });
    this.on(field, 'input', () => {
      this.readField();
      if (!this.composing) this.resetField();
    });
  }

  // Pointers

  private pointer(e: PointerEvent): void {
    e.preventDefault();
    if (this.paused) return;
    if (e.type === 'pointerdown') {
      this.o.tapped();
      try {
        this.o.surface.setPointerCapture(e.pointerId);
      } catch {}
    }
    if (e.pointerType === 'pen') return this.pen(e);
    if (e.pointerType === 'mouse') {
      if (e.type === 'pointerleave') return;
      return this.mouse(e.clientX, e.clientY, e.type === 'pointercancel' ? 0 : e.buttons);
    }
    if (e.type === 'pointerleave') return;
    if (e.type === 'pointercancel') return this.cancelTouches();
    if (e.type === 'pointerup') this.fingers.delete(e.pointerId);
    else if (e.type === 'pointerdown' || this.fingers.has(e.pointerId))
      this.fingers.set(e.pointerId, { id: e.pointerId, x: e.clientX, y: e.clientY });
    this.touches(e.type !== 'pointermove');
  }

  /** iOS 12 has no pointer events. */
  private touchEvent(e: TouchEvent): void {
    e.preventDefault();
    if (this.paused) return;
    if (e.type === 'touchstart') this.o.tapped();
    if (e.type === 'touchcancel') return this.cancelTouches();
    this.fingers.clear();
    for (const t of Array.from(e.touches))
      this.fingers.set(t.identifier, { id: t.identifier, x: t.clientX, y: t.clientY });
    this.touches(e.type !== 'touchmove');
  }

  private readonly slots = new Map<number, number>();
  private slot(id: number): number {
    let s = this.slots.get(id);
    if (s === undefined) {
      const used = new Set(this.slots.values());
      s = 0;
      while (used.has(s)) s++;
      this.slots.set(id, s);
    }
    return s;
  }

  private touches(changed: boolean): void {
    if (this.config.touch === 'off') return;
    // A resting palm arrives as fingers while the pen writes.
    if (this.penDown || performance.now() - this.penAt < PALM_MS) return this.cancelTouches();
    const all = [...this.fingers.values()].slice(0, 10);
    if (this.raw) {
      for (const id of [...this.slots.keys()]) if (!this.fingers.has(id)) this.slots.delete(id);
      const rect = this.o.picture();
      const p = all.map((f) => ({ i: this.slot(f.id), ...toUnit(rect, f.x, f.y) }));
      this.o.send([{ k: 't', n: this.next(), p }], !changed);
      return;
    }
    this.gestures.update(all, performance.now());
    this.tick();
  }

  private cancelTouches(): void {
    const had = this.fingers.size > 0;
    this.fingers.clear();
    this.slots.clear();
    this.gestures.cancel();
    if (had && this.raw) this.o.send([{ k: 't', n: this.next(), p: [], c: true }], false);
  }

  private tick(): void {
    if (this.ticking || !this.gestures.active) return;
    this.ticking = true;
    requestAnimationFrame(() => {
      this.ticking = false;
      this.gestures.tick(performance.now());
      this.tick();
    });
  }

  private mouse(x: number, y: number, buttons: number): void {
    this.moved(x, y, buttons & 31);
  }

  private moved(x: number, y: number, b: number): void {
    const p = toUnit(this.o.picture(), x, y);
    const now = performance.now();
    if (b !== this.buttons) this.changedAt = now;
    const fast = now - this.changedAt > SETTLE_MS;
    this.buttons = b;
    this.unsure = fast ? { x: p.x, y: p.y, b } : null;
    this.o.send([{ k: 'm', n: this.next(), x: p.x, y: p.y, b }], fast);
  }

  private scrolled(dx: number, dy: number, z: boolean): void {
    const events: InputEvent[] = [{ k: 'w', n: this.next(), dx, dy, ...(z && { z }) }];
    // Scrolling acts on whatever is under the pointer, so a lost move would scroll the wrong window.
    if (this.unsure) events.unshift({ k: 'm', n: this.next(), ...this.unsure });
    this.unsure = null;
    this.o.send(events, false);
  }

  private pen(e: PointerEvent): void {
    if (this.config.touch === 'off') return;
    if (e.type === 'pointerleave' || e.type === 'pointercancel') {
      if (!this.penNear) return;
      this.penNear = this.penDown = false;
      this.o.send([{ k: 'o', n: this.next() }], false);
      return;
    }
    const rect = this.o.picture();
    // With its side button held, a pen on Windows reports only that button even while it touches.
    const touching = (e.buttons & 0b100001) !== 0 || ((e.buttons & 2) !== 0 && e.pressure > 0);
    const down = e.type !== 'pointerup' && touching;
    if (down && !this.penDown) this.cancelTouches();
    const changed = down !== this.penDown || e.type !== 'pointermove';
    this.penDown = down;
    this.penNear = true;
    if (down || e.type === 'pointerup') this.penAt = performance.now();
    const samples = e.type === 'pointermove' ? (e.getCoalescedEvents?.() ?? []) : [];
    const events = (samples.length ? samples.slice(-32) : [e]).map((s): InputEvent => {
      const p = toUnit(rect, s.clientX, s.clientY);
      return {
        k: 'p',
        n: this.next(),
        x: p.x,
        y: p.y,
        d: down,
        q: down ? s.pressure || 0.5 : 0,
        tx: s.tiltX || 0,
        ty: s.tiltY || 0,
        ...(e.buttons & 32 && { e: true }),
        ...(e.buttons & 2 && { b: true }),
      };
    });
    // Every point of a stroke matters, so strokes go the reliable way.
    this.o.send(events, !down && !changed);
  }

  private wheel(e: WheelEvent): void {
    e.preventDefault();
    if (this.paused) return;
    const unit = e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? window.innerHeight : 1;
    const z = e.ctrlKey && !this.keys.has('ControlLeft') && !this.keys.has('ControlRight');
    this.scrolled(e.deltaX * unit, e.deltaY * unit, z);
  }

  // Keyboard

  private key(code: string, down: boolean): void {
    this.o.send([{ k: 'k', n: this.next(), c: code, d: down }], false);
  }
  /** Keys of a real keyboard follow this device's habits. Those on our own bar are named after the computer's. */
  private physical(code: string, down: boolean): void {
    const { hostOs } = this.config;
    this.key(hostOs === 'browser' ? code : translateKey(code, isApple, hostOs), down);
  }

  /** Apple browsers report Caps Lock as a state: only down when it goes on, only up when it goes off. */
  private capsLock(e: KeyboardEvent): boolean {
    if (!isApple || e.code !== 'CapsLock') return false;
    e.preventDefault();
    const on = e.getModifierState('CapsLock');
    if (on !== this.caps) {
      this.key('CapsLock', true);
      this.key('CapsLock', false);
    }
    this.caps = on;
    return true;
  }

  private get typing(): boolean {
    return !this.paused && this.config.keyboard && this.config.caps.input;
  }

  private keydown(e: KeyboardEvent): void {
    if (!this.typing || e.isComposing || e.keyCode === 229 || !e.code) return;
    if (e.code === 'Unidentified' || e.key === 'Unidentified') return;
    // iOS invents a key for every character on its on-screen keyboard: "!" claims to be the 1 key, without Shift.
    // What lands in the field is the truth.
    const character = Array.from(e.key).length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
    if (character && document.activeElement === this.o.field) return;
    if (this.capsLock(e)) return;
    e.preventDefault();
    this.keys.add(e.code);
    this.physical(e.code, true);
    // Apple browsers never report the release of a key while Cmd is down.
    if (isApple && e.metaKey) this.releaseLetters();
    if (!MODIFIERS.has(e.code)) this.releaseSticky();
  }
  private keyup(e: KeyboardEvent): void {
    if (this.typing && this.capsLock(e)) return;
    if (!this.keys.delete(e.code)) return;
    e.preventDefault();
    this.physical(e.code, false);
  }
  private releaseLetters(): void {
    for (const code of [...this.keys]) {
      if (MODIFIERS.has(code)) continue;
      this.keys.delete(code);
      this.physical(code, false);
    }
  }

  /** A key on the on-screen bar. */
  tap(code: string): void {
    if (MODIFIERS.has(code)) {
      const on = !this.sticky.has(code);
      if (on) this.sticky.add(code);
      else this.sticky.delete(code);
      this.key(code, on);
      this.o.modifiers(new Set(this.sticky));
      return;
    }
    this.key(code, true);
    this.key(code, false);
    this.releaseSticky();
  }
  private releaseSticky(): void {
    if (!this.sticky.size) return;
    for (const c of this.sticky) this.key(c, false);
    this.sticky.clear();
    this.o.modifiers(new Set());
  }

  private resetField(): void {
    const { field } = this.o;
    field.value = this.typed = PAD;
    field.setSelectionRange(PAD.length, PAD.length);
  }

  private readField(): void {
    const now = this.o.field.value;
    const { deleted, inserted } = diffText(this.typed, now);
    this.typed = now;
    if (!this.typing) return;
    for (let i = 0; i < deleted; i++) this.tap('Backspace');
    if (!inserted) return;
    const code = this.sticky.size && Array.from(inserted).length === 1 ? codeForChar(inserted) : null;
    if (code) return this.tap(code);
    this.releaseSticky();
    this.o.send([{ k: 'x', n: this.next(), s: inserted.slice(0, 4000) }], false);
  }

  releaseAll(): void {
    const held = this.keys.size || this.sticky.size || this.fingers.size || this.buttons || this.penNear;
    this.keys.clear();
    this.sticky.clear();
    this.fingers.clear();
    this.slots.clear();
    this.gestures.cancel();
    this.buttons = 0;
    this.penDown = this.penNear = false;
    this.o.modifiers(new Set());
    if (held) this.o.send([{ k: 'u', n: this.next() }], false);
  }

  dispose(): void {
    this.releaseAll();
    for (const f of this.undo.splice(0)) f();
  }
}
