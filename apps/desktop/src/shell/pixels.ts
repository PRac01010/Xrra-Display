import type { Rect } from '@xrra/core';
import type { Display } from 'electron';

/** A display in real pixels, everywhere but on Windows. */
export function pixelsOf(d: Pick<Display, 'bounds' | 'scaleFactor' | 'nativeOrigin'>, x11: boolean): Rect {
  const px = (n: number): number => Math.round(n * d.scaleFactor);
  // Only X11 knows places in pixels. On Wayland, Electron says 0,0 for every display.
  const at = x11 ? d.nativeOrigin : undefined;
  return { x: at?.x ?? px(d.bounds.x), y: at?.y ?? px(d.bounds.y), w: px(d.bounds.width), h: px(d.bounds.height) };
}
