/**
 * Byte layouts of INPUT (40 bytes) and POINTER_TYPE_INFO (152 bytes) on 64-bit Windows, and the
 * pointer flag sequences. Pure, so it can be tested anywhere.
 */
import type { Contact, PenSample } from './types.ts';

export const INPUT_SIZE = 40;
export const POINTER_TYPE_INFO_SIZE = 152;
export const PT_TOUCH = 2;
export const PT_PEN = 3;

export const MOUSE = {
  MOVE: 0x1,
  LEFTDOWN: 0x2,
  LEFTUP: 0x4,
  RIGHTDOWN: 0x8,
  RIGHTUP: 0x10,
  MIDDLEDOWN: 0x20,
  MIDDLEUP: 0x40,
  XDOWN: 0x80,
  XUP: 0x100,
  WHEEL: 0x800,
  HWHEEL: 0x1000,
  VIRTUALDESK: 0x4000,
  ABSOLUTE: 0x8000,
} as const;

export const KEY = { EXTENDED: 0x1, UP: 0x2, UNICODE: 0x4, SCANCODE: 0x8 } as const;

export const POINTER = {
  INRANGE: 0x2,
  INCONTACT: 0x4,
  CANCELED: 0x8000,
  DOWN: 0x10000,
  UPDATE: 0x20000,
  UP: 0x40000,
} as const;

export const PEN = { BARREL: 0x1, INVERTED: 0x2, ERASER: 0x4 } as const;
/** PRESSURE | TILT_X | TILT_Y */
const PEN_MASK = 0x1 | 0x4 | 0x8;

export interface MouseInput {
  flags: number;
  dx?: number;
  dy?: number;
  data?: number;
}

export function encodeMouse({ flags, dx = 0, dy = 0, data = 0 }: MouseInput): Buffer {
  const b = Buffer.alloc(INPUT_SIZE);
  b.writeInt32LE(dx, 8);
  b.writeInt32LE(dy, 12);
  b.writeInt32LE(data, 16);
  b.writeUInt32LE(flags, 20);
  return b;
}

function keyboard(scan: number, flags: number): Buffer {
  const b = Buffer.alloc(INPUT_SIZE);
  b.writeUInt32LE(1, 0);
  b.writeUInt16LE(scan, 10);
  b.writeUInt32LE(flags, 12);
  return b;
}

/** `native` is a set-1 scan code with 0x100 marking the extended keys. */
export function encodeKey(native: number, down: boolean): Buffer {
  const extended = native & 0x100 ? KEY.EXTENDED : 0;
  return keyboard(native & 0xff, KEY.SCANCODE | extended | (down ? 0 : KEY.UP));
}

/** A down and up INPUT for every UTF-16 unit; newlines and tabs become the real keys. */
export function encodeText(text: string): Buffer {
  const inputs: Buffer[] = [];
  const normal = text.replace(/\r\n?/g, '\n');
  for (let i = 0; i < normal.length; i++) {
    const unit = normal.charCodeAt(i);
    const scan = unit === 0x0a ? 0x1c : unit === 0x09 ? 0x0f : 0;
    if (scan) inputs.push(encodeKey(scan, true), encodeKey(scan, false));
    else inputs.push(keyboard(unit, KEY.UNICODE), keyboard(unit, KEY.UNICODE | KEY.UP));
  }
  return Buffer.concat(inputs);
}

/** Positions below are relative to the top-left of the virtual screen. */
export interface PointerContact {
  id: number;
  x: number;
  y: number;
  flags: number;
}

export interface PenFrame {
  x: number;
  y: number;
  flags: number;
  penFlags: number;
  /** 0..1024 */
  pressure: number;
  tiltX: number;
  tiltY: number;
}

function writePointer(b: Buffer, at: number, type: number, p: PointerContact): void {
  b.writeUInt32LE(type, at);
  b.writeUInt32LE(type, at + 8);
  b.writeUInt32LE(p.id, at + 12);
  b.writeUInt32LE(p.flags, at + 20);
  b.writeInt32LE(p.x, at + 40);
  b.writeInt32LE(p.y, at + 44);
}

export function encodeTouch(contacts: readonly PointerContact[]): Buffer {
  const b = Buffer.alloc(POINTER_TYPE_INFO_SIZE * contacts.length);
  contacts.forEach((contact, i) => {
    writePointer(b, i * POINTER_TYPE_INFO_SIZE, PT_TOUCH, contact);
  });
  return b;
}

export function encodePen(frame: PenFrame): Buffer {
  const b = Buffer.alloc(POINTER_TYPE_INFO_SIZE);
  writePointer(b, 0, PT_PEN, { id: 0, x: frame.x, y: frame.y, flags: frame.flags });
  b.writeUInt32LE(frame.penFlags, 104);
  b.writeUInt32LE(PEN_MASK, 108);
  b.writeUInt32LE(frame.pressure, 112);
  b.writeInt32LE(frame.tiltX, 120);
  b.writeInt32LE(frame.tiltY, 124);
  return b;
}

export interface Screen {
  x: number;
  y: number;
  width: number;
  height: number;
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** Desktop pixel to a position relative to the virtual screen, kept inside it. */
export function toScreen(x: number, y: number, screen: Screen): { x: number; y: number } {
  return {
    x: clamp(Math.round(x) - screen.x, 0, screen.width - 1),
    y: clamp(Math.round(y) - screen.y, 0, screen.height - 1),
  };
}

/**
 * Desktop pixel to MOUSEEVENTF_ABSOLUTE|VIRTUALDESK units. Aiming at the pixel's centre makes
 * Windows' truncating conversion back, floor(n * size / 65536), land on the same pixel.
 */
export function toAbsolute(x: number, y: number, screen: Screen): { dx: number; dy: number } {
  const p = toScreen(x, y, screen);
  return {
    dx: Math.floor(((p.x + 0.5) * 65536) / screen.width),
    dy: Math.floor(((p.y + 0.5) * 65536) / screen.height),
  };
}

export type TouchState = ReadonlyMap<number, { x: number; y: number }>;

/** The frame that takes Windows from `previous` to `contacts`. A lift must repeat its last position. */
export function touchFrame(
  previous: TouchState,
  contacts: readonly Contact[],
  screen: Screen,
  cancelled = false,
): { frame: PointerContact[]; next: TouchState } {
  const next = new Map<number, { x: number; y: number }>();
  const frame: PointerContact[] = [];
  for (const contact of contacts) {
    const at = toScreen(contact.x, contact.y, screen);
    next.set(contact.id, at);
    const phase = previous.has(contact.id) ? POINTER.UPDATE : POINTER.DOWN;
    frame.push({ id: contact.id, ...at, flags: POINTER.INRANGE | POINTER.INCONTACT | phase });
  }
  const up = POINTER.UP | (cancelled ? POINTER.CANCELED : 0);
  for (const [id, at] of previous) if (!next.has(id)) frame.push({ id, ...at, flags: up });
  return { frame, next };
}

/** The last frame injected for a pen that is still in range. */
export type PenState = PenFrame | null;

/** Re-sent while nothing changes, or Windows cancels the pointer. */
export function penHold(state: PenFrame): PenFrame {
  const contact = state.flags & POINTER.INCONTACT;
  return { ...state, flags: POINTER.INRANGE | contact | POINTER.UPDATE };
}

export function penFrames(
  previous: PenState,
  sample: PenSample | null,
  screen: Screen,
): { frames: PenFrame[]; next: PenState } {
  const frames: PenFrame[] = [];
  let state = previous;
  const inverted = (f: PenFrame) => (f.penFlags & PEN.INVERTED) !== 0;
  const touching = (f: PenFrame) => (f.flags & POINTER.INCONTACT) !== 0;

  // Turning the pen over, like taking it away, has to leave range first.
  if (state && (!sample || sample.eraser !== inverted(state))) {
    frames.push({ ...state, pressure: 0, flags: touching(state) ? POINTER.UP : POINTER.UPDATE });
    state = null;
  }
  if (!sample) return { frames, next: null };

  if (state && touching(state) && !sample.down) {
    frames.push({ ...state, pressure: 0, flags: POINTER.INRANGE | POINTER.UP });
  }
  const phase = sample.down && !(state && touching(state)) ? POINTER.DOWN : POINTER.UPDATE;
  const eraser = sample.eraser ? PEN.INVERTED | (sample.down ? PEN.ERASER : 0) : 0;
  const next: PenFrame = {
    ...toScreen(sample.x, sample.y, screen),
    flags: POINTER.INRANGE | (sample.down ? POINTER.INCONTACT : 0) | phase,
    penFlags: eraser | (sample.barrel ? PEN.BARREL : 0),
    pressure: sample.down ? Math.round(clamp(sample.pressure, 0, 1) * 1024) : 0,
    tiltX: Math.round(clamp(sample.tiltX, -90, 90)),
    tiltY: Math.round(clamp(sample.tiltY, -90, 90)),
  };
  // Windows takes an eraser that comes down without hovering first for the tip.
  if (sample.eraser && sample.down && !state) {
    frames.push({ ...next, flags: POINTER.INRANGE | POINTER.UPDATE, penFlags: PEN.INVERTED, pressure: 0 });
  }
  frames.push(next);
  return { frames, next };
}

/**
 * One wheel notch is WHEEL_DELTA (120), and Chromium scrolls it 100 px at Windows' default of
 * three lines per notch, so 1.2 units per pixel makes a finger and the page move together there.
 */
export const WHEEL_UNITS_PER_PIXEL = 120 / 100;

/** Carries the fraction of a unit that has not been sent yet. */
export class WheelAccumulator {
  private rest = 0;

  take(pixels: number): number {
    this.rest += pixels * WHEEL_UNITS_PER_PIXEL;
    const whole = Math.trunc(this.rest);
    this.rest -= whole;
    return whole;
  }
}
