/** Turns a freshly plugged-in monitor into a proper part of the desktop. Shared by the Windows backends. */
import type { DisplayMode, Rect } from '@xrra/core';
import { DisplayError, type Place } from './types.ts';
import {
  type DisplayPath,
  MODE_SIZE,
  orientationOf,
  type PixelMode,
  parsePaths,
  placement,
  same,
  sourceRect,
  type TargetId,
  withExtended,
} from './windows-layout.ts';
import { DISP_CHANGE_BADMODE, ERROR_ACCESS_DENIED, type Native } from './windows-native.ts';
import { arrange } from './x11.ts';

const APPEAR_MS = 10_000;
/** Windows normally extends onto a new monitor by itself within this time. */
const PATIENCE_MS = 1_500;
const MODE_MS = 3_000;
const POLL_MS = 50;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const pixels = (mode: DisplayMode): PixelMode => ({
  width: Math.round(mode.pxW),
  height: Math.round(mode.pxH),
  hz: Math.round(mode.hz),
});

/** Runs one job at a time: Windows loses track when monitors change while others are still settling. */
export class Queue {
  private last: Promise<unknown> = Promise.resolve();

  run<T>(job: () => Promise<T>): Promise<T> {
    const result = this.last.then(job, job);
    this.last = result.catch(() => {});
    return result;
  }
}

const refused = (action: string, code: number) =>
  new DisplayError(
    code === ERROR_ACCESS_DENIED
      ? 'Windows does not allow changing monitors in a Remote Desktop session. Use the computer directly.'
      : `Windows could not ${action} (code ${code}).`,
  );

/** The monitor was there and is gone again, without anyone asking for it. */
export class MonitorLost extends DisplayError {
  constructor() {
    super('The new monitor disappeared again while it was set up. This can happen while the computer is very busy.');
  }
}

/**
 * Waits until the monitor shows its own part of the desktop, stepping in if Windows cloned it or left it off. One that
 * is still arriving may take a while to be there at all.
 */
export async function extend(native: Native, target: TargetId, arriving = false): Promise<DisplayPath> {
  const start = Date.now();
  let lastTry = 0;
  let lastError = 0;
  let recalled = false;
  for (;;) {
    // Before giving up as well: the last change may have taken all the time there was, and worked.
    const late = Date.now() - start >= APPEAR_MS;
    const active = await native.topology('active');
    const paths = parsePaths(active.paths);
    const state = placement(paths, target);
    const mine = paths.find((path) => same(path.target, target));
    if (mine && state === 'extended') return mine;
    if (late) break;

    const patience = state === 'cloned' ? 0 : PATIENCE_MS;
    if (Date.now() - start >= patience && Date.now() - lastTry >= 1_000) {
      const all = await native.topology('all');
      const there = parsePaths(all.paths).some((path) => path.available && same(path.target, target));
      if (!there && !arriving) throw new MonitorLost();
      // On a slow computer Windows may only be late. Choosing a place would make it forget the old one.
      if (state === 'off' && !recalled) {
        recalled = true;
        if ((await native.arrange('remembered')) === 0) continue;
      }
      const wanted = withExtended(all, active, target);
      if (wanted) {
        lastError = await native.arrange(wanted);
        if (lastError) lastError = await native.arrange('extended');
        lastTry = Date.now();
        continue;
      }
    }
    await sleep(POLL_MS);
  }
  if (lastError) throw refused('extend the desktop onto the new monitor', lastError);
  throw new DisplayError('Windows did not show the new monitor. Restart the computer and try again.');
}

export class ModeMissing extends DisplayError {}

export const equal = (a: PixelMode, b: PixelMode) => a.width === b.width && a.height === b.height && a.hz === b.hz;

/**
 * Gives the monitor exactly this mode. Throws ModeMissing if the monitor does not offer it in time. One change can take
 * Windows longer than that, so there is always another try and a last look.
 */
export async function applyMode(native: Native, target: TargetId, mode: PixelMode): Promise<void> {
  const deadline = Date.now() + MODE_MS;
  for (let tries = 0; ; tries++) {
    const late = tries > 1 && Date.now() >= deadline;
    const name = native.sourceName((await extend(native, target)).source);
    const current = name && native.currentMode(name);
    if (current && current.orientation === orientationOf(mode) && equal(current, mode)) return;
    if (late) throw new ModeMissing(`The monitor does not offer ${describe(mode)}.`);
    const code = name ? await native.setMode(name, mode) : 0;
    if (code !== 0 && code !== DISP_CHANGE_BADMODE) throw refused(`switch to ${describe(mode)}`, code);
    await sleep(POLL_MS);
  }
}

const describe = (mode: PixelMode) => `${mode.width} × ${mode.height} at ${mode.hz} Hz`;

/** Sets the size of text and buttons. Windows has no official call for it, so failing is not an error. */
export async function applyScale(native: Native, target: TargetId, scale: number): Promise<void> {
  const { source } = await extend(native, target);
  await native.setScale(source, scale);
}

export async function rectOf(native: Native, target: TargetId): Promise<Rect> {
  const deadline = Date.now() + MODE_MS;
  for (;;) {
    const topology = await native.topology('active');
    const path = parsePaths(topology.paths).find((p) => same(p.target, target));
    const rect = path && sourceRect(topology, path);
    if (rect) return rect;
    if (Date.now() >= deadline) throw new MonitorLost();
    await sleep(POLL_MS);
  }
}

/** Waits until Windows has taken a monitor that was unplugged off the desktop. */
export async function unplugged(native: Native, target: TargetId): Promise<void> {
  const deadline = Date.now() + MODE_MS;
  while (Date.now() < deadline) {
    if (placement(parsePaths((await native.topology('active')).paths), target) === 'off') return;
    await sleep(POLL_MS);
  }
}

const NO_LIMITS = { outputs: [], modeNames: [], maxW: Number.POSITIVE_INFINITY, maxH: Number.POSITIVE_INFINITY };

/** Where a monitor of ours belongs, and where it stands if that is not free or not next to another display. */
export interface Wish {
  target: TargetId;
  home?: Place | undefined;
  now?: Place | undefined;
}

/** Moves them in one call, so that nothing overlaps in between. If Windows refuses, they stay where they are. */
export async function applyPlaces(native: Native, wishes: readonly Wish[]): Promise<void> {
  const active = await native.topology('active');
  const paths = parsePaths(active.paths);
  const shown = paths.flatMap((path) => {
    const rect = sourceRect(active, path);
    return rect ? [{ path, rect }] : [];
  });
  const ours = wishes.flatMap(({ target, home, now }) => {
    const mine = shown.find(({ path }) => same(path.target, target));
    // Everything is measured from the main monitor, at 0,0. One that shows a copy shares its place with others.
    const fixed = !mine || (mine.rect.x === 0 && mine.rect.y === 0) || placement(paths, target) === 'cloned';
    return fixed ? [] : [{ ...mine, home, now: now ?? mine.rect }];
  });
  const others = shown.filter(({ path }) => !ours.some((mine) => mine.path === path));
  const pieces = ours.map(({ rect, home, now }) => ({ w: rect.w, h: rect.h, home, now }));
  const spots = arrange(
    others.map(({ rect }) => rect),
    pieces,
    NO_LIMITS,
  );
  const modes = Buffer.from(active.modes);
  spots.forEach(({ x, y }, i) => {
    // Where sourceRect() reads them.
    const at = (ours[i]?.path.sourceMode ?? 0) * MODE_SIZE;
    modes.writeInt32LE(x, at + 28);
    modes.writeInt32LE(y, at + 32);
  });
  if (!modes.equals(active.modes)) await native.arrange({ paths: active.paths, modes });
}
