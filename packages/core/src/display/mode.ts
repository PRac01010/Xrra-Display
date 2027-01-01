import type { DevicePrefs, ScreenInfo } from '../protocol/messages.ts';

export interface DisplayMode {
  /** Pixels the monitor is made of. */
  pxW: number;
  pxH: number;
  /** Working area the computer lays windows out in. */
  logicalW: number;
  logicalH: number;
  /** pxW / logicalW. 1 where the system cannot scale one monitor separately. */
  scale: number;
  hz: number;
}

export type Scaling =
  /** macOS HiDPI: exactly 2 pixels per point, any size. */
  | 'retina'
  /** Windows: percentages from a fixed list. */
  | 'percent'
  /** X11: one scale for the whole desktop, so pixels are the working area. */
  | 'none';

const PERCENT = [1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 3, 3.5];
const SIZE = { larger: 1, normal: 1.25, 'more-space': 1.6 } as const;
/** A desktop is unusable below this; phones get zoomed out until it fits. */
const MIN_LONG = 1024;
const MIN_SHORT = 480;
/** On Apple silicon, macOS lists sharp modes that are smaller than this but never switches to them. */
const MIN_SHORT_RETINA = 560;
/** H.264 level 5.1/5.2 frame limit, 36864 macroblocks. Every hardware decoder we target stops here. */
const MAX_PIXELS = 36864 * 256;
const MAX_SIDE = 4096;

const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2);

/** Picks a monitor mode so the picture fills the device edge to edge at a comfortable size. */
export function modeFor(screen: ScreenInfo, prefs: Pick<DevicePrefs, 'size' | 'fps'>, scaling: Scaling): DisplayMode {
  const long = Math.max(screen.w, screen.h);
  const short = Math.min(screen.w, screen.h);
  const zoom = Math.max(
    SIZE[prefs.size] * Math.max(1, MIN_LONG / long, MIN_SHORT / short),
    scaling === 'retina' ? MIN_SHORT_RETINA / short : 0,
  );
  let logicalW = screen.w * zoom;
  let logicalH = screen.h * zoom;
  const native = (screen.w * screen.dpr) / logicalW;

  let scale = 1;
  if (scaling === 'retina') scale = native > 1.2 ? 2 : 1;
  else if (scaling === 'percent')
    scale = PERCENT.reduce((a, b) => (Math.abs(b - native) < Math.abs(a - native) ? b : a));
  if (scaling === 'percent' && scale > 1) {
    // The steps are coarse. Text is only sharp when every pixel gets one of its own, so the size gives way.
    const fit = screen.dpr / scale;
    if (long * fit >= MIN_LONG && short * fit >= MIN_SHORT) {
      logicalW = screen.w * fit;
      logicalH = screen.h * fit;
    }
  }

  const over = Math.max(
    (Math.max(logicalW, logicalH) * scale) / MAX_SIDE,
    Math.sqrt((logicalW * logicalH * scale * scale) / MAX_PIXELS),
    1,
  );
  logicalW /= over;
  logicalH /= over;
  const w = even(logicalW * scale);
  const h = even(logicalH * scale);
  // Rounding must not step back over the limit.
  const pxW = Math.min(MAX_SIDE, w * h > MAX_PIXELS ? w - 2 : w);
  const pxH = Math.min(MAX_SIDE, w * h > MAX_PIXELS ? h - 2 : h);
  return {
    pxW,
    pxH,
    logicalW: Math.round(pxW / scale),
    logicalH: Math.round(pxH / scale),
    scale,
    hz: prefs.fps > 60 ? 120 : 60,
  };
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where a picture of the given aspect lands inside a box when shown whole ("contain"). */
export function fitRect(boxW: number, boxH: number, picW: number, picH: number): Rect {
  if (picW <= 0 || picH <= 0 || boxW <= 0 || boxH <= 0) return { x: 0, y: 0, w: boxW, h: boxH };
  const k = Math.min(boxW / picW, boxH / picH);
  const w = picW * k;
  const h = picH * k;
  return { x: (boxW - w) / 2, y: (boxH - h) / 2, w, h };
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/** Page position to picture position, 0..1 on both axes, clamped at the edges. */
export function toUnit(rect: Rect, x: number, y: number): { x: number; y: number } {
  return { x: clamp01((x - rect.x) / rect.w), y: clamp01((y - rect.y) / rect.h) };
}
