import { beforeEach, expect, it } from 'vitest';
import { CapturePool } from '../src/host/capture.ts';
import type { OpenScreen } from '../src/host/platform.ts';

class Track extends EventTarget {
  readyState = 'live';
  onended: (() => void) | null = null;
  listeners = 0;
  readonly clones: Track[] = [];
  override addEventListener(...args: Parameters<EventTarget['addEventListener']>) {
    this.listeners++;
    super.addEventListener(...args);
  }
  override removeEventListener(...args: Parameters<EventTarget['removeEventListener']>) {
    this.listeners--;
    super.removeEventListener(...args);
  }
  stop() {
    this.readyState = 'ended';
  }
  clone() {
    const c = new Track();
    this.clones.push(c);
    return c;
  }
}

let started: Track[];
let alive: number[];
let pool: CapturePool;
beforeEach(() => {
  started = [];
  alive = [];
  pool = new CapturePool({
    capture: () => {
      // As in Chromium, where a display is only captured afresh once nobody holds the old capture.
      alive.push(started.flatMap((t) => [t, ...t.clones]).filter((t) => t.readyState === 'live').length);
      const t = new Track();
      started.push(t);
      return Promise.resolve({ getVideoTracks: () => [t], getTracks: () => [t] } as unknown as MediaStream);
    },
  });
});
const screen = (rev: number, displayId = '7'): OpenScreen => ({
  ...{ displayId, rev, mode: 'mirror', w: 1920, h: 1080, fps: 60 },
});

it('captures a display once for everybody, and stops with the last one', async () => {
  const [a, b] = await Promise.all([pool.video(screen(1)), pool.video(screen(1))]);
  expect(started).toHaveLength(1);
  a.release();
  a.release();
  expect(started[0]?.readyState).toBe('live');
  b.release();
  await Promise.resolve();
  // Chromium holds on to stopped captures. A listener left behind would keep the whole session in memory with them.
  const { readyState, listeners, onended } = started[0] as Track;
  expect({ readyState, listeners, onended }).toEqual({ readyState: 'ended', listeners: 0, onended: null });
});

it('ends the old capture of a display before it starts the new one, and tells who still used it', async () => {
  const old = await pool.video(screen(1));
  const other = await pool.video(screen(1, '8'));
  let told = 0;
  old.track.addEventListener('ended', () => told++);
  await pool.video(screen(2));
  // Only the other display is still being captured: the original and its copy.
  expect([alive, told, other.track.readyState]).toEqual([[0, 2, 2], 1, 'live']);
  old.release();
  expect(started[2]?.readyState).toBe('live');
});

it('starts afresh after a capture that died without saying so', async () => {
  await pool.video(screen(1));
  pool.forget(screen(1));
  await pool.video(screen(1));
  expect(alive).toEqual([0, 0]);
});

it('hands out nothing that was replaced while it was starting', async () => {
  const slow = pool.video(screen(1));
  const next = pool.video(screen(2));
  await expect(slow).rejects.toThrow('capture-ended');
  expect((await next).track.readyState).toBe('live');
});

it('starts one capture after another, also when one ends while the next is starting', async () => {
  const order: string[] = [];
  let picked = () => {};
  pool = new CapturePool({
    capture: ({ displayId }) => {
      order.push(displayId);
      const t = new Track();
      const stream = { getVideoTracks: () => [t], getTracks: () => [t] } as unknown as MediaStream;
      return new Promise((done) => {
        if (displayId === '8') picked = () => done(stream);
        else done(stream);
      });
    },
  });
  await pool.video(screen(1));
  const slow = pool.video(screen(1, '8'));
  const next = pool.video(screen(2));
  await new Promise((r) => setTimeout(r));
  expect(order).toEqual(['7', '8']);
  picked();
  await Promise.all([slow, next]);
  expect(order).toEqual(['7', '8', '7']);
});
