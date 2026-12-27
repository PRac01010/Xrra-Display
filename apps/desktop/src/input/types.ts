export interface Contact {
  /** 0..9, stable while the finger is down. */
  id: number;
  x: number;
  y: number;
}

export interface PenSample {
  x: number;
  y: number;
  down: boolean;
  /** 0..1 */
  pressure: number;
  /** Degrees, -90..90. */
  tiltX: number;
  tiltY: number;
  eraser: boolean;
  barrel: boolean;
}

/** Bit values used by `button`. */
export const LEFT = 1;
export const RIGHT = 2;
export const MIDDLE = 4;
export const BACK = 8;
export const FORWARD = 16;

/**
 * Performs input on the real system. Deliberately dumb: `InputRouter` has already ordered, diffed,
 * mapped and validated everything. Coordinates are in the system's own global desktop space:
 * physical pixels on Windows and X11, points on macOS.
 */
export interface Injector {
  /** Accepts real fingers through `touch`. */
  readonly touchable: boolean;
  /** Accepts pressure and tilt through `pen`. */
  readonly pennable: boolean;
  /** Null when input will work; otherwise one plain sentence saying what the person must do. */
  problem(): string | null;
  /** Show the system's permission prompt, where there is one. */
  requestPermission?(): void;

  moveTo(x: number, y: number): void;
  moveBy(dx: number, dy: number): void;
  button(button: number, down: boolean): void;
  /** Pixels; positive is down/right. `zoom` asks for the system's zoom gesture (Ctrl or Cmd + wheel). */
  wheel(dx: number, dy: number, zoom: boolean): void;
  /** Native key number from `nativeKey()`. */
  key(native: number, down: boolean): void;
  text(text: string): void;
  /** Every finger currently down. Missing ones are lifted, or taken back without a click if `cancelled`. */
  touch(contacts: readonly Contact[], cancelled?: boolean): void;
  /** Null when the pen leaves. */
  pen(sample: PenSample | null): void;
  dispose(): void;
}
