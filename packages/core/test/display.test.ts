import { describe, expect, it } from 'vitest';
import { fitRect, modeFor, type Scaling, type ScreenInfo, toUnit } from '../src/index.ts';

const DEVICES: Record<string, ScreenInfo> = {
  'iPad Pro 11': { w: 1194, h: 834, dpr: 2 },
  'iPad Pro 13 portrait': { w: 1032, h: 1376, dpr: 2 },
  'old iPad': { w: 1024, h: 768, dpr: 1 },
  'iPhone landscape': { w: 852, h: 393, dpr: 3 },
  'Android phone portrait': { w: 412, h: 915, dpr: 2.625 },
  'Fire tablet': { w: 1280, h: 800, dpr: 1.5 },
  '4K TV': { w: 3840, h: 2160, dpr: 1 },
  '5K laptop': { w: 2560, h: 1440, dpr: 2 },
};

describe('modeFor', () => {
  for (const [name, s] of Object.entries(DEVICES))
    for (const scaling of ['retina', 'percent', 'none'] as Scaling[])
      for (const size of ['larger', 'normal', 'more-space'] as const)
        it(`${name}, ${scaling}, ${size}: fills the screen, is encodable and usable`, () => {
          const m = modeFor(s, { size, fps: 60 }, scaling);
          expect(m.pxW % 2).toBe(0);
          expect(m.pxH % 2).toBe(0);
          expect(m.pxW * m.pxH).toBeLessThanOrEqual(36864 * 256);
          expect(Math.max(m.pxW, m.pxH)).toBeLessThanOrEqual(4096);
          expect(Math.abs(m.pxW / m.pxH / (s.w / s.h) - 1)).toBeLessThan(0.01);
          expect(Math.max(m.logicalW, m.logicalH)).toBeGreaterThanOrEqual(1000);
        });

  it('bigger size settings give a bigger working area', () => {
    const s = DEVICES['iPad Pro 11'] as ScreenInfo;
    const w = (size: 'larger' | 'normal' | 'more-space') => modeFor(s, { size, fps: 60 }, 'percent').logicalW;
    expect(w('larger')).toBeLessThan(w('normal'));
    expect(w('normal')).toBeLessThan(w('more-space'));
  });
  it('gives every pixel of a sharp tablet one of its own on Windows', () => {
    for (const s of [
      { w: 1194, h: 834, dpr: 2 },
      { w: 1376, h: 1032, dpr: 2 },
      { w: 744, h: 1133, dpr: 2 },
    ])
      for (const size of ['larger', 'normal', 'more-space'] as const)
        expect(modeFor(s, { size, fps: 60 }, 'percent')).toMatchObject({ pxW: s.w * 2, pxH: s.h * 2 });
  });
  it('uses retina pixels on a retina device', () => {
    expect(modeFor({ w: 1194, h: 834, dpr: 2 }, { size: 'larger', fps: 120 }, 'retina')).toMatchObject({
      logicalW: 1194,
      logicalH: 834,
      pxW: 2388,
      pxH: 1668,
      scale: 2,
      hz: 120,
    });
  });
  it('never asks a Mac for a sharp mode too small for it, and still fills the phone', () => {
    for (const s of [
      { w: 390, h: 844, dpr: 3 },
      { w: 844, h: 390, dpr: 3 },
      { w: 360, h: 640, dpr: 3 },
    ])
      for (const size of ['larger', 'normal', 'more-space'] as const) {
        const m = modeFor(s, { size, fps: 60 }, 'retina');
        expect(Math.min(m.logicalW, m.logicalH)).toBeGreaterThanOrEqual(560);
        expect(Math.abs(m.pxW / m.pxH / (s.w / s.h) - 1)).toBeLessThan(0.01);
      }
    expect(modeFor({ w: 390, h: 844, dpr: 3 }, { size: 'normal', fps: 60 }, 'retina').logicalW).toBe(600);
  });
});

describe('picture geometry', () => {
  it('letterboxes and maps touches, clamping outside the picture', () => {
    const r = fitRect(1000, 1000, 2000, 1000);
    expect(r).toEqual({ x: 0, y: 250, w: 1000, h: 500 });
    expect(toUnit(r, 500, 500)).toEqual({ x: 0.5, y: 0.5 });
    expect(toUnit(r, -5, 0)).toEqual({ x: 0, y: 0 });
    expect(toUnit(r, 2000, 2000)).toEqual({ x: 1, y: 1 });
    expect(fitRect(100, 50, 0, 0)).toEqual({ x: 0, y: 0, w: 100, h: 50 });
  });
});
