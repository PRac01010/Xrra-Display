import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { MonitorRequest } from '../src/displays/types.ts';
import { XrraIddBackend } from '../src/displays/windows.ts';
import { applyPlaces } from '../src/displays/windows-desktop.ts';
import {
  closestMode,
  DRIVER,
  emptyDevMode,
  encodeAdd,
  encodeDevMode,
  guidBytes,
  monitorId,
  monitorName,
  offers,
  type PixelMode,
  parseDevMode,
  parsePaths,
  parseQuery,
  placement,
  scaleOf,
  scaleStep,
  sourceRect,
  type TargetId,
  type Topology,
  withExtended,
} from '../src/displays/windows-layout.ts';
import type { Native } from '../src/displays/windows-native.ts';
import { elevationScript, failureReason } from '../src/displays/windows-setup.ts';
import { GPU, IDD, modeBytes, NO_MODE, pathBytes, screen } from './windows-bytes.ts';

describe('Windows layouts', () => {
  it('writes a GUID the way Windows stores it', () => {
    expect(guidBytes('00b41627-04c4-429e-a26e-0265cf50c8fa').toString('hex')).toBe('2716b400c4049e42a26e0265cf50c8fa');
  });

  it('uses the control codes of the driver header', () => {
    const code = (fn: number, access: number) => (0x22 << 16) | (access << 14) | (fn << 2);
    expect([DRIVER.VERSION, DRIVER.ADD, DRIVER.REMOVE, DRIVER.QUERY]).toEqual([
      code(0x800, 0),
      code(0x801, 3),
      code(0x802, 3),
      code(0x803, 3),
    ]);
  });

  it('gives a device the same non-zero id every time', () => {
    expect(monitorId('ipad')).toBe(monitorId('ipad'));
    expect(monitorId('ipad')).not.toBe(monitorId('phone'));
    expect(monitorId('')).toBeGreaterThan(0);
  });

  it('shortens names to what a monitor can carry', () => {
    expect(monitorName('Zoë’s  iPad Pro 13')).toBe("Zoe's iPad Pr");
    expect(monitorName('平板')).toBe('Xrra Display');
    const add = encodeAdd(5, { width: 2388, height: 1668, hz: 60 }, 'Tablet');
    expect(add).toHaveLength(40);
    expect([0, 4, 8, 12, 16, 20].map((at) => add.readUInt32LE(at))).toEqual([5, 2388, 1668, 60, 0, 0]);
    expect(add.toString('ascii', 24, 31)).toBe('Tablet\0');
    const both = encodeAdd(5, { width: 2388, height: 1520, hz: 60 }, 'Tablet', { width: 1668, height: 2240 });
    expect([both.readUInt32LE(16), both.readUInt32LE(20)]).toEqual([1668, 2240]);
  });

  it('reads what the driver reports about a monitor', () => {
    const answer = Buffer.alloc(48);
    [3, 9, 1, 2, 2388, 1668, 60, 1668, 2240, 4, 500].forEach((value, i) => void answer.writeUInt32LE(value, i * 4));
    expect(parseQuery(answer)).toEqual({
      target: { id: 3, adapter: IDD },
      connector: 2,
      mode: { width: 2388, height: 1668, hz: 60 },
      turned: { width: 1668, height: 2240 },
      swapChains: 4,
      frames: 500,
    });
  });

  it('knows what a monitor can switch to: its own size, turned, and both at 60 Hz', () => {
    const phone = { width: 1032, height: 1376, hz: 120 };
    const turned = { width: 1300, height: 1032, hz: 120 };
    const plugged = { mode: phone, turned };
    for (const mode of [phone, turned, { ...phone, hz: 60 }, { ...turned, hz: 60 }])
      expect(offers(plugged, mode)).toBe(true);
    for (const mode of [
      { ...phone, hz: 90 },
      { ...phone, width: 1376 },
      { ...phone, height: 1374 },
      { ...phone, width: 1376, height: 1032 },
    ])
      expect(offers(plugged, mode)).toBe(false);
    expect(offers({ mode: { ...phone, hz: 60 }, turned }, phone)).toBe(false);
  });

  it('changes size and rate but never the position', () => {
    const mode = encodeDevMode({ width: 1668, height: 2388, hz: 120 });
    expect([mode.length, mode.readUInt16LE(68), mode.readUInt32LE(72)]).toEqual([220, 220, 0x580080]);
    expect(parseDevMode(mode)).toEqual({ x: 0, y: 0, orientation: 0, width: 1668, height: 2388, hz: 120 });
  });

  it('converts scale to steps from the recommended one', () => {
    const recommended150 = { min: -2, max: 3 };
    expect([1, 1.5, 2.25, 5].map((scale) => scaleStep(scale, recommended150))).toEqual([-2, 0, 3, 3]);
    expect(scaleOf({ min: -2, current: 1 })).toBe(1.75);
  });

  it('prefers shape over size when only fixed modes exist', () => {
    const offered = [
      { width: 1920, height: 1080, hz: 60 },
      { width: 1600, height: 1200, hz: 60 },
      { width: 3840, height: 2160, hz: 60 },
    ];
    expect(closestMode(offered, { width: 2388, height: 1668, hz: 60 })).toEqual(offered[1]);
    expect(closestMode([], { width: 1, height: 1, hz: 60 })).toBeNull();
  });

  it('turns a wide mode for an upright device, because Parsec has no upright ones', () => {
    const offered = [
      { width: 1920, height: 1080, hz: 60 },
      { width: 2496, height: 1664, hz: 60 },
      { width: 2560, height: 1080, hz: 60 },
    ];
    const turned = (width: number, height: number) => ({ width, height, hz: 60, turned: true });
    expect(closestMode(offered, { width: 1668, height: 2388, hz: 60 })).toEqual(turned(1664, 2496));
    expect(closestMode(offered, { width: 1080, height: 2400, hz: 60 })).toEqual(turned(1080, 2560));
    const own = { width: 1664, height: 2496, hz: 60 };
    expect(closestMode([...offered, own], { width: 1668, height: 2388, hz: 60 })).toEqual(own);
    expect(parseDevMode(encodeDevMode(turned(1664, 2496)))).toMatchObject({
      width: 1664,
      height: 2496,
      orientation: 1,
    });
  });
});

describe('a monitor that stands upright', () => {
  it.each([
    [false, 1600, 1200],
    [true, 1200, 1600],
  ])('has the size that it takes up on the desktop (turned: %s)', (turned, width, height) => {
    const topology = {
      paths: pathBytes({ ...screen, turned }),
      modes: modeBytes(-width, 0, { width, height, hz: 60, turned }),
    };
    const [path] = parsePaths(topology.paths);
    expect(path && sourceRect(topology, path)).toEqual({ x: -width, y: 0, w: width, h: height });
  });
});

describe('extending the desktop', () => {
  const target = { adapter: IDD, id: 0x100 };
  const modes = modeBytes(0, 0, { width: 1920, height: 1080, hz: 60 });

  it('gives a cloned monitor a free source and keeps the rest', () => {
    const active = {
      paths: Buffer.concat([pathBytes(screen), pathBytes({ ...screen, target })]),
      modes,
    };
    expect(placement(parsePaths(active.paths), target)).toBe('cloned');
    const all = {
      paths: Buffer.concat([
        active.paths,
        pathBytes({ source: { adapter: GPU, id: 1 }, target, active: false }),
        pathBytes({ source: { adapter: GPU, id: 2 }, target, active: false }),
      ]),
      modes,
    };
    const wanted = withExtended(all, active, target);
    const paths = parsePaths(wanted?.paths ?? Buffer.alloc(0));
    expect(paths.map((path) => [path.source.id, path.target.id, path.active, path.sourceMode])).toEqual([
      [0, 0x11, true, 0],
      [1, 0x100, true, NO_MODE],
    ]);
    expect(placement(paths, target)).toBe('extended');
  });

  it('gives up when Windows offers no connection', () => {
    const active = { paths: pathBytes(screen), modes };
    expect(placement(parsePaths(active.paths), target)).toBe('off');
    expect(withExtended(active, active, target)).toBeNull();
  });
});

describe('putting monitors in their places', () => {
  const [ipad, phone] = [0x100, 0x101].map((id) => ({ adapter: IDD, id }));
  const mode = { width: 1600, height: 1200, hz: 60 };
  /** The computer's own screen, the iPad, the phone, from left to right. */
  const arranged = async (spots: number[], homes: number[]) => {
    const targets = [screen.target, ipad, phone] as TargetId[];
    const paths = targets.map((target, i) => pathBytes({ source: target, target, active: true, mode: i }));
    const now = { paths: Buffer.concat(paths), modes: Buffer.concat(spots.map((x) => modeBytes(x, 0, mode))) };
    let xs = spots;
    const native = {
      topology: async () => now,
      arrange: async (how: Topology) => {
        xs = parsePaths(how.paths).map((path) => sourceRect(how, path)?.x ?? Number.NaN);
        return 0;
      },
    } as unknown as Native;
    await applyPlaces(
      native,
      homes.map((x, i) => ({ target: targets[i + 1] as TargetId, home: { x, y: 0 } })),
    );
    return xs;
  };

  it('swaps two in one go', async () => {
    expect(await arranged([0, 1600, 3200], [3200, 1600])).toEqual([0, 3200, 1600]);
  });

  it('leaves the main one alone, because all places are measured from there', async () => {
    expect(await arranged([-1600, 0, 1600], [-3200, 1600])).toEqual([-1600, 0, 1600]);
  });
});

/** Stands in for the driver and the part of Windows that arranges monitors. */
type Size = Pick<PixelMode, 'width' | 'height'>;

function fakeWindows() {
  const state = {
    installed: true,
    alive: 1,
    adapter: IDD,
    /** Whether Windows extends onto a new monitor by itself. */
    extends: true,
    /** Whether Windows still knows where the monitors were. */
    remembers: true,
    arranged: [] as string[],
    /** Whether a monitor takes the other modes it offers. */
    switches: true,
    calls: [] as string[],
    plugged: new Map<
      number,
      { target: TargetId; came: PixelMode; turned: Size; mode: PixelMode; scale: number; on: boolean }
    >(),
    restart() {
      state.alive++;
      state.adapter++;
      state.plugged.clear();
    },
  };
  let nextTarget = 0x100;
  const monitors = () => [...state.plugged.values()];
  const topology = (all: boolean): Topology => {
    const paths = [pathBytes(screen)];
    const modes = [modeBytes(0, 0, { width: 1920, height: 1080, hz: 60 })];
    let x = 1920;
    for (const monitor of monitors()) {
      if (!monitor.on && !all) continue;
      const source = { adapter: state.adapter, id: monitor.target.id };
      paths.push(pathBytes({ source, target: monitor.target, active: monitor.on, mode: modes.length }));
      modes.push(modeBytes(x, 0, monitor.mode));
      x += monitor.mode.width;
    }
    return { paths: Buffer.concat(paths), modes: Buffer.concat(modes) };
  };
  const named = (name: string) => monitors().find((m) => `D${m.target.id}` === name);
  const native: Native = {
    known: () => state.installed,
    open() {
      if (!state.installed) return null;
      const session = state.alive;
      return {
        async request(code, input = Buffer.alloc(0), size = 0) {
          const output = Buffer.alloc(size);
          if (session !== state.alive) return { status: 0xc0000450, output };
          const id = input.length ? input.readUInt32LE(0) : 0;
          const mode = () => ({
            width: input.readUInt32LE(4),
            height: input.readUInt32LE(8),
            hz: input.readUInt32LE(12),
          });
          if (code === DRIVER.VERSION) output.writeUInt32LE(DRIVER.PROTOCOL, 0);
          else if (code === DRIVER.ADD) {
            if (state.plugged.has(id)) return { status: 0xc0000035, output };
            const target = { adapter: state.adapter, id: nextTarget++ };
            const { width, height } = mode();
            const known = { width: input.readUInt32LE(16), height: input.readUInt32LE(20) };
            const turned = known.width ? known : { width: height, height: width };
            state.plugged.set(id, { target, came: mode(), turned, mode: mode(), scale: 1, on: state.extends });
            state.calls.push('add');
          } else if (code === DRIVER.REMOVE) {
            state.plugged.delete(id);
            state.calls.push('remove');
          } else if (code === DRIVER.QUERY) {
            const { came, turned } = state.plugged.get(id) ?? {};
            if (!came || !turned) return { status: 0xc0000225, output };
            const answer = [came.width, came.height, came.hz, turned.width, turned.height];
            answer.forEach((value, i) => void output.writeUInt32LE(value, 16 + i * 4));
          }
          const monitor = state.plugged.get(id);
          if (monitor && size >= 16 && code !== DRIVER.VERSION) {
            output.writeUInt32LE(monitor.target.id, 0);
            output.writeBigUInt64LE(monitor.target.adapter, 4);
          }
          return { status: 0, output };
        },
        close() {
          if (session === state.alive) state.plugged.clear();
        },
      };
    },
    // Only Parsec's driver wants a keepalive.
    repeat: () => Promise.reject(new Error('not used')),
    topology: async (which) => topology(which === 'all'),
    async arrange(how) {
      state.arranged.push(typeof how === 'string' ? how : 'ours');
      if (how === 'remembered' && !state.remembers) return 1168;
      for (const monitor of monitors()) monitor.on = true;
      return 0;
    },
    sourceName: (source) => `D${source.id}`,
    screenNumber: () => null,
    modes: (name) => [named(name)?.mode ?? { width: 0, height: 0, hz: 0 }],
    currentMode(name) {
      const mode = named(name)?.mode;
      return mode ? { ...parseDevMode(emptyDevMode()), ...mode } : null;
    },
    async setMode(name, mode) {
      const monitor = named(name);
      const sizes = monitor ? [monitor.came, monitor.turned] : [];
      const fits = sizes.some((size) => size.width === mode.width && size.height === mode.height);
      if (!monitor || !fits || !state.switches) return -2;
      state.calls.push('switch');
      monitor.mode = mode;
      return 0;
    },
    scale: () => 1,
    async setScale(source, scale) {
      const monitor = named(`D${source.id}`);
      if (monitor) monitor.scale = scale;
      return true;
    },
  };
  return { state, native, monitors };
}

const request = (key: string, pxW: number, pxH: number, scale = 1): MonitorRequest => ({
  key,
  name: key,
  mode: { pxW, pxH, logicalW: pxW / scale, logicalH: pxH / scale, scale, hz: 60 },
});

describe('xrra-idd backend', () => {
  const start = () => {
    const windows = fakeWindows();
    return { ...windows, backend: new XrraIddBackend({ resources: '/nowhere', native: () => windows.native }) };
  };

  it('extends, sizes and scales a new monitor', async () => {
    const { backend, monitors, state } = start();
    state.extends = false;
    expect((await backend.status()).state).toBe('ready');
    expect(await backend.create(request('ipad', 2388, 1668, 1.5))).toEqual({
      rect: { x: 1920, y: 0, w: 2388, h: 1668 },
    });
    expect(monitors()[0]).toMatchObject({ on: true, scale: 1.5 });
  });

  it('puts a monitor where Windows remembers it, and picks a place only if Windows does not know one', async () => {
    const { backend, state } = start();
    state.extends = false;
    await backend.create(request('ipad', 2388, 1668));
    expect(state.arranged).toEqual(['remembered']);
    state.remembers = false;
    await backend.create(request('phone', 1032, 480));
    expect(state.arranged).toEqual(['remembered', 'remembered', 'ours']);
  });

  it('turns a monitor in place, and replugs it for any other size without touching the rest', async () => {
    const { backend, state, monitors } = start();
    await backend.create(request('ipad', 2388, 1668));
    await backend.create(request('phone', 1032, 480));
    expect((await backend.update(request('ipad', 1668, 2388))).rect).toMatchObject({ w: 1668, h: 2388 });
    expect(state.calls).toEqual(['add', 'add', 'switch']);
    const phone = monitors()[1]?.target;
    expect((await backend.update(request('ipad', 1280, 800))).rect).toMatchObject({ w: 1280, h: 800 });
    expect(state.calls).toEqual(['add', 'add', 'switch', 'remove', 'add']);
    expect(monitors()[0]).toMatchObject({ target: phone, mode: { width: 1032 } });
    // It now turns as the monitor it has become.
    expect((await backend.update(request('ipad', 800, 1280))).rect).toMatchObject({ w: 800, h: 1280 });
    expect(state.calls.at(-1)).toBe('switch');
  });

  it('believes Windows, however long a change takes', async () => {
    vi.useFakeTimers();
    try {
      const { backend, state, native, monitors } = start();
      const { setMode, arrange } = native;
      const slowly = (ms: number) => new Promise((done) => setTimeout(done, ms));
      native.setMode = (...args) => slowly(4_000).then(() => setMode(...args));
      native.arrange = (how) => slowly(11_000).then(() => arrange(how));
      const wait = async <T>(work: Promise<T>) => {
        const result = work.catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(60_000);
        return result;
      };
      state.extends = false;
      expect(await wait(backend.create(request('ipad', 2388, 1668)))).toMatchObject({ rect: { w: 2388, h: 1668 } });
      expect(monitors()[0]).toMatchObject({ on: true });
      expect(await wait(backend.update(request('ipad', 1668, 2388)))).toMatchObject({ rect: { w: 1668, h: 2388 } });
      // It did not have to be plugged in again.
      expect(state.calls).toEqual(['add', 'switch']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('replugs a tablet with browser bars at the first turn only', async () => {
    const { backend, state } = start();
    const [upright, sideways] = [request('ipad', 1640, 2212), request('ipad', 2360, 1492)];
    await backend.create(upright);
    for (const next of [sideways, upright, sideways]) await backend.update(next);
    expect(state.calls).toEqual(['add', 'remove', 'add', 'switch', 'switch']);
    // It went away and came back.
    await backend.destroy('ipad');
    await backend.create(upright);
    await backend.update(sideways);
    expect(state.calls.slice(5)).toEqual(['remove', 'add', 'switch']);
  });

  it('replugs a monitor that does not switch to a mode it offers', async () => {
    const { backend, state } = start();
    await backend.create(request('ipad', 2388, 1668));
    state.switches = false;
    expect((await backend.update(request('ipad', 1668, 2388))).rect).toMatchObject({ w: 1668, h: 2388 });
    expect(state.calls).toEqual(['add', 'remove', 'add']);
  }, 10_000);

  it('restores every monitor after the driver restarted', async () => {
    const { backend, state, monitors } = start();
    await backend.create(request('ipad', 2388, 1668));
    await backend.create(request('phone', 1032, 480));
    state.restart();
    expect((await backend.update(request('phone', 480, 1032))).rect).toMatchObject({ w: 480, h: 1032 });
    expect(monitors().map((m) => m.mode.width)).toEqual([480, 2388]);
    await backend.destroy('phone');
    expect(monitors()).toHaveLength(1);
    await backend.dispose();
    expect(monitors()).toHaveLength(0);
  });

  it('explains what is missing', async () => {
    const { backend, state } = start();
    state.installed = false;
    expect((await backend.status()).state).toBe('unavailable');
    await expect(backend.create(request('ipad', 800, 600))).rejects.toThrow('not installed');
    await expect(backend.update(request('ipad', 800, 600))).rejects.toThrow('no longer exists');
  });

  it('offers the driver, unless this copy came without it', async () => {
    const { native, state } = start();
    state.installed = false;
    const scripts = fileURLToPath(new URL('../native/windows', import.meta.url));
    const status = (resources: string) => new XrraIddBackend({ resources, native: () => native }).status();
    expect((await status(scripts)).state).toBe('installable');
    expect(await status('/nowhere')).toEqual({
      state: 'unavailable',
      detail: 'This copy of Xrra Display was built without its monitor driver.',
    });
  });

  it('does not take over a monitor another copy of the app shows', async () => {
    const { backend, native, state } = start();
    await backend.create(request('ipad', 800, 600));
    const other = new XrraIddBackend({ resources: '/nowhere', native: () => native });
    await expect(other.create(request('ipad', 800, 600))).rejects.toThrow('Another copy');
    expect(state.plugged.size).toBe(1);
  });
});

describe('Windows setup', () => {
  it('quotes paths for both shells', () => {
    const script = elevationScript('C:\\ps.exe', "C:\\Users\\O'Neil & co\\install.ps1", ['-AppExe', '"C:\\a b.exe"']);
    expect(script.split('\n')[0]).toBe(
      `$start = New-Object Diagnostics.ProcessStartInfo 'C:\\ps.exe', '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\\Users\\O''Neil & co\\install.ps1" -AppExe "C:\\a b.exe"'`,
    );
  });

  it('finds the reason of the last run only', () => {
    const run = (end: string) => `2026-01-01 00:00:00 == Install on Windows 10\n2026-01-01 00:00:01 ${end}\r\n`;
    expect(failureReason(run('FAILED (5): Windows refused the driver.'))).toBe('Windows refused the driver.');
    expect(failureReason(run('FAILED (5): old') + run('Install finished with code 0'))).toBeNull();
    expect(failureReason('')).toBeNull();
  });
});
