import { DEFAULT_PREFS, type DevicePrefs } from '@xrra/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { copySize, DisplayManager, type SystemDisplay } from '../src/displays/manager.ts';
import { type BackendStatus, type DisplayBackend, DisplayError, type MonitorRequest } from '../src/displays/types.ts';

const main: SystemDisplay = {
  id: '1',
  name: 'Built-in',
  primary: true,
  bounds: { x: 0, y: 0, w: 1920, h: 1080 },
  pixels: { x: 0, y: 0, w: 1920, h: 1080 },
  scale: 1,
};
let displays: SystemDisplay[];
let calls: string[];
let nextId: number;

class FakeBackend implements DisplayBackend {
  readonly id = 'fake';
  readonly scaling = 'none' as const;
  state: BackendStatus = { state: 'ready', detail: '' };
  fail: string | null = null;
  readonly made = new Map<string, string>();
  status() {
    return Promise.resolve(this.state);
  }
  install() {
    this.state = { state: 'ready', detail: '' };
    return Promise.resolve();
  }
  private put(r: MonitorRequest, id: string) {
    const rect = { x: 1920, y: 0, w: r.mode.pxW, h: r.mode.pxH };
    displays = [
      ...displays.filter((d) => d.id !== id),
      { id, name: r.name, primary: false, bounds: rect, pixels: rect, scale: 1 },
    ];
    this.made.set(r.key, id);
    return Promise.resolve({ nativeId: Number(id) });
  }
  create(r: MonitorRequest) {
    calls.push(`create ${r.key}`);
    if (this.fail) return Promise.reject(new DisplayError(this.fail));
    return this.put(r, String(nextId++));
  }
  update(r: MonitorRequest) {
    calls.push(`update ${r.key}`);
    const id = this.made.get(r.key);
    if (this.fail || !id || !displays.some((d) => d.id === id)) return Promise.reject(new DisplayError('gone'));
    return this.put(r, id);
  }
  destroy(key: string) {
    calls.push(`destroy ${key}`);
    displays = displays.filter((d) => d.id !== this.made.get(key));
    this.made.delete(key);
    return Promise.resolve();
  }
  dispose() {
    calls.push('dispose');
    return Promise.resolve();
  }
}

const ask = (key: string, prefs: Partial<DevicePrefs> = {}, w = 1194, h = 834) => ({
  key,
  name: key,
  screen: { w, h, dpr: 2 },
  prefs: { ...DEFAULT_PREFS, ...prefs },
});
let backend: FakeBackend;
let manager: DisplayManager;
beforeEach(async () => {
  displays = [main];
  calls = [];
  nextId = 10;
  backend = new FakeBackend();
  manager = new DisplayManager([backend], { displays: () => displays, inputUnits: 'pixels' }, () => {});
  await manager.check();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('DisplayManager', () => {
  it('gives each device a monitor of its own', async () => {
    const [a, b] = await Promise.all([manager.open(ask('a')), manager.open(ask('b'))]);
    expect(a).toMatchObject({ mode: 'extend', displayId: '10' });
    expect(b).toMatchObject({ mode: 'extend', displayId: '11' });
    expect(manager.count).toBe(2);
    await manager.close('a');
    expect(displays.map((d) => d.id)).toEqual(['1', '11']);
  });
  it('leaves an unchanged monitor and its capture alone', async () => {
    const first = await manager.open(ask('a'));
    expect(await manager.open(ask('a'))).toEqual(first);
    expect(calls).toEqual(['create a']);
  });
  it('resizes on rotation and marks the capture stale', async () => {
    const first = await manager.open(ask('a'));
    const turned = await manager.open(ask('a', {}, 834, 1194));
    expect(calls).toEqual(['create a', 'update a']);
    expect(turned.displayId).toBe(first.displayId);
    expect(turned.h).toBeGreaterThan(turned.w);
    expect(turned.rev).not.toBe(first.rev);
  });
  it('makes a new monitor when someone removed the old one', async () => {
    await manager.open(ask('a'));
    displays = [main];
    expect(await manager.open(ask('a'))).toMatchObject({ mode: 'extend', displayId: '11' });
    expect(calls).toEqual(['create a', 'update a', 'destroy a', 'create a']);
  });
  it('respects a size chosen in the system settings', async () => {
    await manager.open(ask('a'));
    displays = displays.map((d) => (d.id === '10' ? { ...d, pixels: { ...d.pixels, w: 1024, h: 768 } } : d));
    expect(await manager.open(ask('a'))).toMatchObject({ w: 1024, h: 768 });
    expect(calls).toEqual(['create a']);
  });
  it('shows a copy and says why when no monitor can be added', async () => {
    backend.fail = 'macOS said no.';
    const open = await manager.open(ask('a'));
    expect(open).toMatchObject({ mode: 'mirror', displayId: '1', note: 'macOS said no. Showing a copy instead.' });
  });
  it('removes the monitor when the device switches to a copy', async () => {
    await manager.open(ask('a'));
    expect(await manager.open(ask('a', { mode: 'mirror' }))).toMatchObject({ mode: 'mirror', displayId: '1' });
    expect(calls).toEqual(['create a', 'destroy a']);
  });
  it('copies the chosen display, or the main one when that is gone', async () => {
    displays = [main, { ...main, id: '2', primary: false }];
    expect((await manager.open(ask('a', { mode: 'mirror', source: '2' }))).displayId).toBe('2');
    displays = [main];
    expect((await manager.open(ask('a', { mode: 'mirror', source: '2' }))).displayId).toBe('1');
  });
  it('sets up the driver when asked and uses it from then on', async () => {
    backend.state = { state: 'installable', detail: 'Needs a driver.' };
    await manager.check();
    expect(await manager.open(ask('a'))).toMatchObject({ mode: 'mirror', note: 'Needs a driver.' });
    await manager.install();
    expect(manager.status.state).toBe('ready');
    expect((await manager.open(ask('a'))).mode).toBe('extend');
  });
  it('restarts captures after sleep', async () => {
    const before = await manager.open(ask('a'));
    manager.refresh();
    expect((await manager.open(ask('a'))).rev).not.toBe(before.rev);
  });
  it('drops monitors nobody claimed after a crash', async () => {
    vi.useFakeTimers();
    await manager.open(ask('a'));
    await manager.open(ask('b'));
    manager.expire(1000);
    await manager.open(ask('b'));
    await vi.advanceTimersByTimeAsync(1100);
    vi.useRealTimers();
    expect(manager.count).toBe(1);
    expect(manager.target('b')).toMatchObject({ x: 1920 });
    expect(manager.target('a')).toBeNull();
  });
});

describe('copySize', () => {
  it('steps down only when the device could not show more anyway', () => {
    const at = (w: number, h: number, long: number) => copySize({ x: 0, y: 0, w, h }, long);
    expect(at(3840, 2160, 2388)).toEqual({ w: 2880, h: 1620 });
    expect(at(3840, 2160, 1800)).toEqual({ w: 1920, h: 1080 });
    expect(at(1920, 1080, 2388)).toEqual({ w: 1920, h: 1080 });
    const huge = at(7680, 4320, 8000);
    expect(huge.w * huge.h).toBeLessThanOrEqual(36864 * 256);
    expect((huge.w % 2) + (huge.h % 2)).toBe(0);
  });
});
