import { describe, expect, it } from 'vitest';
import { evenLimit, type Load, Pace, Relief } from '../src/host/pace.ts';

/**
 * A computer that encodes for as many devices as `costs`, each picture taking that many ms. Other programs leave it
 * `cores` cores. `meter` counts the processor time, as the desktop app can.
 */
function run(pace: Pace, costs: number[], cores: number, seconds: number, from = 0, meter?: { s: number }): number[] {
  const want = 60;
  let fps: number[] = [];
  for (let s = 1; s <= seconds; s++) {
    const limited = costs.map(() => Math.min(want, pace.limit));
    const work = costs.reduce((sum, c, i) => sum + (c * (limited[i] ?? 0)) / 1000, 0);
    // Too much work makes every picture take longer, and then nobody reaches the limit.
    const crowd = Math.max(1, work / cores);
    fps = limited.map((f) => f / crowd);
    if (meter) meter.s += Math.min(work, cores);
    const loads = costs.map((c, i): Load => ({ want, fps: fps[i] ?? 0, encodeMs: c * crowd }));
    pace.update(loads, meter?.s, from + s * 1000);
  }
  return fps;
}

it('lets everyone have what they want while it fits', () => {
  expect(evenLimit([{ want: 60, fps: 60, encodeMs: 10 }], 2)).toBe(Number.POSITIVE_INFINITY);
  expect(evenLimit([], 2)).toBe(Number.POSITIVE_INFINITY);
});
it('gives everyone the same, and what one does not need to the others', () => {
  const load = (want: number, encodeMs: number): Load => ({ want, fps: want, encodeMs });
  expect(evenLimit([load(60, 20), load(60, 30)], 1)).toBe(20);
  // One needs 10 pictures of 20 ms: 800 ms are left for the other.
  expect(evenLimit([load(60, 20), load(10, 20)], 1)).toBe(40);
});
it('slows many devices down evenly and leaves half of the processor alone', () => {
  const fps = run(new Pace(4), [15, 20, 10, 15, 20, 20], 4, 20);
  expect(Math.max(...fps) - Math.min(...fps)).toBeLessThan(0.01);
  expect(fps[0]).toBeGreaterThan(14);
  expect((fps[0] ?? 0) * 0.1).toBeLessThan(2.4);
});
it('does not take waiting for other programs for work', () => {
  // Four cores, of which the others leave one. There is no speed to be won by going slower.
  const total = (fps: number[]) => fps.reduce((a, b) => a + b);
  const pace = new Pace(4);
  expect(total(run(pace, [24, 24, 24, 24], 1, 30, 0, { s: 5 }))).toBeCloseTo(1000 / 24);
  expect(pace.limit).toBeGreaterThan(20);
  expect(pace.choppy).toBe(true);
  // Alone on the computer it still leaves half of it free.
  const alone = new Pace(4);
  const work = (total(run(alone, [24, 24, 24, 24], 4, 30, 0, { s: 5 })) * 24) / 1000;
  expect(work).toBeGreaterThan(1.6);
  expect(work).toBeLessThan(2.4);
});
it('is back at full speed seconds after the others went quiet', () => {
  const pace = new Pace(4);
  run(pace, [15, 20, 20, 20], 4, 30);
  expect(pace.limit).toBeLessThan(40);
  expect(run(pace, [15], 4, 6, 30_000)).toEqual([60]);
});
it('leaves a single device alone, also after a hiccup', () => {
  const pace = new Pace(2);
  pace.update([{ want: 60, fps: 4, encodeMs: 250 }], undefined, 1000);
  expect(pace.limit).toBe(Number.POSITIVE_INFINITY);
});
it('does not go below what can still be followed', () => {
  const pace = new Pace(2);
  run(pace, [100, 100, 100], 2, 20);
  expect(pace.limit).toBe(10);
});
it('says so only when it lasts, and does not take it back at once', () => {
  const pace = new Pace(2);
  run(pace, [100, 100, 100], 2, 3);
  expect(pace.choppy).toBe(false);
  run(pace, [100, 100, 100], 2, 5, 3000);
  expect(pace.choppy).toBe(true);
  run(pace, [5], 2, 20, 8000);
  expect(pace.choppy).toBe(true);
  run(pace, [5], 2, 20, 28_000);
  expect(pace.choppy).toBe(false);
});

describe('Relief', () => {
  const scrolling = { fps: 2, encodeMs: 480 };
  const smaller = { fps: 40, encodeMs: 20 };
  const still = { fps: 1, encodeMs: 60 };

  it('gives up sharpness only while the processor cannot follow', () => {
    const relief = new Relief();
    // One big change, such as a new window, and pictures that are merely slow.
    expect(relief.update({ fps: 1, encodeMs: 480 }, 1000)).toBe(false);
    expect(relief.update({ fps: 6, encodeMs: 160 }, 2000)).toBe(false);
    expect(relief.update({ fps: 0, encodeMs: 1400 }, 2500)).toBe(false);
    expect(relief.update(scrolling, 3000)).toBe(true);
    expect(relief.on).toBe(true);
    expect(relief.update({ fps: 0, encodeMs: 480 }, 4000)).toBe(false);
    expect(relief.update(smaller, 5000)).toBe(false);
    expect(relief.update(still, 6000)).toBe(true);
    expect(relief.on).toBe(false);
  });
  it('helps when a single picture takes longer than a second', () => {
    const relief = new Relief();
    expect(relief.update({ fps: 0.3, encodeMs: 1400 }, 1000)).toBe(true);
    expect(relief.on).toBe(true);
  });
  it('tries full size again, less and less often while that does not work', () => {
    const relief = new Relief();
    const back: number[] = [];
    for (let s = 1; s <= 120; s++)
      if (relief.update(relief.on ? smaller : scrolling, s * 1000) && !relief.on) back.push(s);
    expect(back).toEqual([6, 17, 38, 79]);
    // After a rest it starts over.
    relief.update(still, 121_000);
    relief.update(scrolling, 140_000);
    relief.update(smaller, 145_000);
    expect(relief.on).toBe(false);
  });
});
