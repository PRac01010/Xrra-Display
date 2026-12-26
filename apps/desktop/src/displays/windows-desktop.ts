/** Turns a freshly plugged-in monitor into a proper part of the desktop. Shared by the Windows backends. */
import type { DisplayMode, Rect } from '@xrra/core';
import { DisplayError } from './types.ts';
import {
  type DisplayPath,
  type PixelMode,
  parsePaths,
  placement,
  same,
  sourceRect,
  type TargetId,
  withExtended,
} from './windows-layout.ts';
import { DISP_CHANGE_BADMODE, ERROR_ACCESS_DENIED, type Native } from './windows-native.ts';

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

/** Waits until the monitor shows its own part of the desktop, stepping in if Windows cloned it or left it off. */
export async function extend(native: Native, target: TargetId): Promise<DisplayPath> {
  const start = Date.now();
  let lastTry = 0;
  let lastError = 0;
  let recalled = false;
  while (Date.now() - start < APPEAR_MS) {
    const active = await native.topology('active');
    const paths = parsePaths(active.paths);
    const state = placement(paths, target);
    const mine = paths.find((path) => same(path.target, target));
    if (mine && state === 'extended') return mine;

    const patience = state === 'cloned' ? 0 : PATIENCE_MS;
    if (Date.now() - start >= patience && Date.now() - lastTry >= 1_000) {
      // On a slow computer Windows may only be late. Choosing a place would make it forget the old one.
      if (state === 'off' && !recalled) {
        recalled = true;
        if ((await native.arrange('remembered')) === 0) continue;
      }
      const wanted = withExtended(await native.topology('all'), active, target);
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

/** Gives the monitor exactly this mode. Throws ModeMissing if the monitor does not offer it in time. */
export async function applyMode(native: Native, target: TargetId, mode: PixelMode): Promise<void> {
  const deadline = Date.now() + MODE_MS;
  for (;;) {
    const name = native.sourceName((await extend(native, target)).source);
    const current = name && native.currentMode(name);
    if (current && current.orientation === 0 && equal(current, mode)) return;
    const code = name ? await native.setMode(name, mode) : 0;
    if (code !== 0 && code !== DISP_CHANGE_BADMODE) throw refused(`switch to ${describe(mode)}`, code);
    if (Date.now() >= deadline) throw new ModeMissing(`The monitor does not offer ${describe(mode)}.`);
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
    if (Date.now() >= deadline) throw new DisplayError('The new monitor disappeared.');
    await sleep(POLL_MS);
  }
}
