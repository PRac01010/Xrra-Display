import { DEFAULT_PREFS, type DevicePrefs } from '@xrra/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { copySize, DisplayManager, type SystemDisplay } from '../src/displays/manager.ts';
import {
  type BackendStatus,
  type DisplayBackend,
  DisplayError,
  type MonitorRequest,
  type Place,
  type PlacedDisplay,
} from '../src/displays/types.ts';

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
  create(r: MonitorRequest): Promise<PlacedDisplay> {
    calls.push(`create ${r.key}`);
    if (this.fail) return Promise.reject(new DisplayError(this.fail));
    return this.put(r, String(nextId++));
  }
  update(r: MonitorRequest): Promise<PlacedDisplay> {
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
  it('asks for the place where the person last put the monitor', async () => {
    const places = new Map([['a', { x: 5000, y: 7 }]]);
    const make = vi.spyOn(backend, 'create');
    manager = new DisplayManager([backend], { displays: () => displays, inputUnits: 'pixels' }, () => {}, places);
    await manager.check();
    await manager.open(ask('a'));
    expect(make.mock.lastCall?.[0].place).toEqual({ x: 5000, y: 7 });
    displays = displays.map((d) => (d.id === '10' ? { ...d, pixels: { ...d.pixels, x: 0, y: -834 } } : d));
    manager.notePlaces();
    await manager.close('a');
    // Gone, or a copy of another display: nothing to learn from.
    await manager.open(ask('b', { mode: 'mirror' }));
    manager.notePlaces();
    expect([...places]).toEqual([['a', { x: 0, y: -834 }]]);
    await manager.open(ask('a'));
    expect(make.mock.lastCall?.[0].place).toEqual({ x: 0, y: -834 });
  });
  it('remembers no place that a monitor only makes do with, and asks for the right one again', async () => {
    const home = { x: 5000, y: 0 };
    const places = new Map([['a', home]]);
    manager = new DisplayManager([backend], { displays: () => displays, inputUnits: 'pixels' }, () => {}, places);
    await manager.check();
    let makeshift = true;
    const put = (r: MonitorRequest) => {
      const rect = { x: makeshift ? 1920 : home.x, y: 0, w: r.mode.pxW, h: r.mode.pxH };
      displays = [main, { ...main, id: '10', primary: false, bounds: rect, pixels: rect }];
      return Promise.resolve({ rect, makeshift });
    };
    backend.create = put;
    const update = vi.spyOn(backend, 'update').mockImplementation(put);
    const first = await manager.open(ask('a'));
    manager.notePlaces();
    expect(places.get('a')).toEqual(home);
    // Something about the displays has changed.
    makeshift = false;
    expect((await manager.open(ask('a'))).rev).toBe(first.rev);
    expect(update.mock.lastCall?.[0].place).toEqual(home);
    expect(manager.target('a')?.x).toBe(5000);
    await manager.open(ask('a'));
    expect(update).toHaveBeenCalledTimes(1);
    // The person moves it, and that counts.
    displays = displays.map((d) => (d.id === '10' ? { ...d, pixels: { ...d.pixels, x: 2000 } } : d));
    manager.notePlaces();
    expect(places.get('a')).toEqual({ x: 2000, y: 0 });
  });
  it('learns no place from a monitor that is still being made or turned, but does so right after', async () => {
    const places = new Map<string, Place>();
    manager = new DisplayManager([backend], { displays: () => displays, inputUnits: 'pixels' }, () => {}, places);
    await manager.check();
    let done = () => {};
    const slow = (x: number, makeshift: boolean) => (r: MonitorRequest) => {
      const rect = { x, y: 0, w: r.mode.pxW, h: r.mode.pxH };
      displays = [main, { ...main, id: '10', primary: false, bounds: rect, pixels: rect }];
      return new Promise<PlacedDisplay>((resolve) => {
        done = () => resolve({ rect, makeshift });
      });
    };
    const during = async (open: Promise<unknown>) => {
      await new Promise((r) => setTimeout(r));
      manager.notePlaces();
      done();
      await open;
    };
    backend.create = slow(1920, false);
    await during(manager.open(ask('a')));
    expect([...places]).toEqual([['a', { x: 1920, y: 0 }]]);
    backend.update = slow(4320, true);
    await during(manager.open(ask('a', {}, 834, 1194)));
    expect([...places]).toEqual([['a', { x: 1920, y: 0 }]]);
  });
  describe('when nothing is next to a monitor any more', () => {
    const home = { x: 3120, y: 0 };
    const other = { ...main, id: '2', primary: false, pixels: { x: 1920, y: 0, w: 1200, h: 800 } };
    const own = (x: number) => ({ ...main, id: '10', primary: false, pixels: { x, y: 0, w: 1000, h: 800 } });
    let update: ReturnType<typeof vi.fn<DisplayBackend['update']>>;
    const start = async (arranges: boolean) => {
      const arranging: DisplayBackend = Object.assign(backend, { arranges });
      manager = new DisplayManager(
        [arranging],
        { displays: () => displays, inputUnits: 'pixels' },
        () => {},
        new Map([['a', home]]),
      );
      await manager.check();
      backend.create = () => {
        displays = [main, other, own(home.x)];
        return Promise.resolve({ rect: own(home.x).pixels, makeshift: false });
      };
      update = vi.fn((_: MonitorRequest) => {
        displays = [main, own(1920)];
        return Promise.resolve<PlacedDisplay>({ rect: own(1920).pixels, makeshift: true });
      });
      backend.update = update;
      await manager.open(ask('a'));
      await manager.open(ask('a'));
      expect(update).not.toHaveBeenCalled();
      displays = [main, own(home.x)];
      await manager.open(ask('a'));
    };
    it('has it moved', async () => {
      await start(true);
      expect(update).toHaveBeenCalledTimes(1);
      expect(update.mock.lastCall?.[0].place).toEqual(home);
      expect(manager.target('a')?.x).toBe(1920);
    });
    it('does not argue with somebody who puts it back there', async () => {
      await start(true);
      for (let i = 0; i < 3; i++) {
        displays = [main, own(home.x)];
        manager.notePlaces();
        await manager.open(ask('a'));
      }
      expect(update).toHaveBeenCalledTimes(1);
    });
    it('has it moved again when it had returned to its place in the meantime', async () => {
      await start(true);
      displays = [main, other, own(home.x)];
      // Its device is away, so nobody asks for it.
      manager.notePlaces();
      displays = [main, own(home.x)];
      manager.notePlaces();
      await manager.open(ask('a'));
      expect(update).toHaveBeenCalledTimes(2);
    });
    it('leaves it to the systems that arrange monitors themselves', async () => {
      await start(false);
      expect(update).not.toHaveBeenCalled();
    });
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
  it('does not ask again and again for a monitor the system will not have', async () => {
    vi.useFakeTimers();
    try {
      backend.fail = 'No.';
      const first = await manager.open(ask('a'));
      // Every change of the desktop makes all devices ask again.
      for (let i = 0; i < 20; i++) expect(await manager.open(ask('a'))).toEqual(first);
      const tries = () => calls.filter((c) => c === 'create a').length;
      expect(tries()).toBe(1);
      vi.setSystemTime(Date.now() + 61_000);
      await manager.open(ask('a'));
      vi.setSystemTime(Date.now() + 61_000);
      await manager.open(ask('a'));
      expect(tries()).toBe(2);
      backend.fail = null;
      expect((await manager.open(ask('a', {}, 834, 1194))).mode).toBe('extend');
    } finally {
      vi.useRealTimers();
    }
  });
  it('tries again at once when the device reconnects', async () => {
    backend.fail = 'No.';
    await manager.open(ask('a'));
    await manager.close('a');
    backend.fail = null;
    expect((await manager.open(ask('a'))).mode).toBe('extend');
  });
  it('recognises a monitor whose size Windows and Chromium rounded, and aims at its true size', async () => {
    const rect = { x: 2560, y: 0, w: 2212, h: 1538 };
    backend.create = () => {
      displays = [main, { ...main, id: '7', primary: false, scale: 1.5, pixels: { ...rect, w: 2215, h: 1539 } }];
      return Promise.resolve({ rect });
    };
    expect(await manager.open(ask('a'))).toMatchObject({ mode: 'extend', displayId: '7', w: 2212, h: 1538 });
    expect(manager.target('a')).toEqual({ ...rect, scale: 1.5 });
    // Touches follow when the person moves it in the system's settings.
    displays = displays.map((d) => (d.id === '7' ? { ...d, pixels: { ...d.pixels, x: -2215, y: 300 } } : d));
    expect(manager.target('a')).toEqual({ x: -2215, y: 300, w: 2212, h: 1538, scale: 1.5 });
  });
  it('takes away a monitor that was made but never found', async () => {
    vi.useFakeTimers();
    try {
      backend.create = () => Promise.resolve({ rect: { x: 9999, y: 0, w: 800, h: 600 } });
      const open = manager.open(ask('a'));
      await vi.advanceTimersByTimeAsync(9000);
      expect((await open).mode).toBe('mirror');
      expect(calls).toEqual(['destroy a']);
    } finally {
      vi.useRealTimers();
    }
  });
  it('lets two copies of one display share a capture', async () => {
    const a = await manager.open(ask('a', { mode: 'mirror' }));
    expect(await manager.open(ask('b', { mode: 'mirror' }))).toEqual(a);
  });
  it('starts captures afresh when the list of monitors changes, where they are found by position', async () => {
    const desktop = { displays: () => displays, inputUnits: 'pixels' as const, capturesByPosition: true };
    manager = new DisplayManager([backend], desktop, () => {});
    await manager.check();
    const before = await manager.open(ask('a'));
    expect((await manager.open(ask('a'))).rev).toBe(before.rev);
    displays = [...displays, { ...main, id: '99', primary: false }];
    expect((await manager.open(ask('a'))).rev).not.toBe(before.rev);
  });
  it('offers its own driver even while another one works', async () => {
    const own = new FakeBackend();
    own.state = { state: 'installable', detail: 'Needs a driver.' };
    manager = new DisplayManager([own, backend], { displays: () => displays, inputUnits: 'pixels' }, () => {});
    await manager.check();
    expect(manager.status.state).toBe('ready');
    expect(manager.installable?.detail).toBe('Needs a driver.');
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
    const { mode, note } = await manager.open(ask('a'));
    expect(mode).toBe('mirror');
    // The backend's own words are for the button in the app's window. A device has no such button.
    expect(note).toContain('open Xrra Display on the computer and click Set it up');
    expect(note).not.toContain('Needs a driver.');
    await manager.install();
    expect(manager.status.state).toBe('ready');
    expect((await manager.open(ask('a'))).mode).toBe('extend');
  });
  it('tells the device why there is no space to add', async () => {
    backend.state = { state: 'unavailable', detail: 'There is no driver for this computer.' };
    await manager.check();
    const open = await manager.open(ask('a'));
    expect(open).toMatchObject({ mode: 'mirror', note: 'There is no driver for this computer.' });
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
    // Everybody shares one capture of all pixels, so the steps are taken later, for each device.
    expect(at(3840, 2160, 2388)).toEqual({ w: 3840, h: 2160, maxPixels: 2880 * 1620 });
    expect(at(3840, 2160, 1800)).toEqual({ w: 3840, h: 2160, maxPixels: 1920 * 1080 });
    expect(at(1920, 1080, 2388)).toEqual({ w: 1920, h: 1080, maxPixels: 1920 * 1080 });
    const huge = at(7680, 4320, 8000);
    expect(huge.w * huge.h).toBeLessThanOrEqual(36864 * 256);
    expect((huge.w % 2) + (huge.h % 2)).toBe(0);
  });
});
