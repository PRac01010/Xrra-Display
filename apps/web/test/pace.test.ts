import { expect, it } from 'vitest';
import { evenLimit, type Load, Pace } from '../src/host/pace.ts';

/** A computer that encodes for as many devices as `costs`, each picture taking that many ms, on `cores` cores. */
function run(pace: Pace, costs: number[], cores: number, seconds: number, from = 0, want = 60): number[] {
  let fps: number[] = [];
  for (let s = 1; s <= seconds; s++) {
    const limited = costs.map(() => Math.min(want, pace.limit));
    // Too much work makes every picture take longer, and then nobody reaches the limit.
    const crowd = Math.max(1, costs.reduce((sum, c, i) => sum + (c * (limited[i] ?? 0)) / 1000, 0) / cores);
    fps = limited.map((f) => f / crowd);
    pace.update(
      costs.map((c, i): Load => ({ want, fps: fps[i] ?? 0, encodeMs: c * crowd })),
      from + s * 1000,
    );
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
it('is back at full speed seconds after the others went quiet', () => {
  const pace = new Pace(4);
  run(pace, [15, 20, 20, 20], 4, 30);
  expect(pace.limit).toBeLessThan(40);
  expect(run(pace, [15], 4, 6, 30_000)).toEqual([60]);
});
it('leaves a single device alone, also after a hiccup', () => {
  const pace = new Pace(2);
  pace.update([{ want: 60, fps: 4, encodeMs: 250 }], 1000);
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
