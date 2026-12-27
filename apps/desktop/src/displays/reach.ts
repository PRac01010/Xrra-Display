import type { Rect } from '@xrra/core';

export const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** The pointer gets lost in empty space between monitors, but not in this little. */
const NEAR = 100;
export const near = (a: Rect, b: Rect): boolean =>
  overlaps(a, { x: b.x - NEAR, y: b.y - NEAR, w: b.w + 2 * NEAR, h: b.h + 2 * NEAR });

/** Those of `all` that the pointer can get to from the displays in `from`, one after the other. */
export function reachable(from: readonly Rect[], all: readonly Rect[]): Set<Rect> {
  // Without a display of the computer's own, one of ours has to do.
  const found = new Set(from.length ? from : all.slice(0, 1));
  for (const r of found) for (const o of all) if (near(r, o)) found.add(o);
  return found;
}
