import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PREFS } from '@xrra/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Desktop, DisplayManager, type SystemDisplay } from '../src/displays/manager.ts';
import { DisplayError, type Place } from '../src/displays/types.ts';
import { createWindowsBackends, XrraIddBackend } from '../src/displays/windows.ts';
import { emptyDevMode, type PixelMode, parseDevMode, parsePaths, sourceRect } from '../src/displays/windows-layout.ts';
import { DISP_CHANGE_BADMODE, ERROR_ACCESS_DENIED, type Native } from '../src/displays/windows-native.ts';
import { PARSEC, ParsecBackend } from '../src/displays/windows-parsec.ts';
import {
  download,
  type Fetch,
  installParsec,
  installScript,
  PARSEC_INSTALLERS,
} from '../src/displays/windows-parsec-setup.ts';
import { IDD, modeBytes, pathBytes, screen } from './windows-bytes.ts';

const program = Buffer.from('MZ stands for an installer');
const installer = { ...PARSEC_INSTALLERS[0], sha256: createHash('sha256').update(program).digest('hex') };
const site =
  (body: Uint8Array | string, status = 200): Fetch =>
  async () =>
    new Response(body as BodyInit, { status });

/** What the installer was called with, and what was in its file at that moment. */
function runner(code = 0) {
  const seen: { script: string; path: string; bytes: Buffer }[] = [];
  const run = async (script: string) => {
    const path = /Open\('([^']+)'/.exec(script)?.[1] ?? '';
    seen.push({ script, path, bytes: readFileSync(path) });
    return code;
  };
  return { run, seen };
}

describe("Parsec's installer", () => {
  let temporary = '';
  beforeEach(() => {
    temporary = mkdtempSync(join(tmpdir(), 'xrra test '));
    vi.stubEnv('TMPDIR', temporary);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    expect(readdirSync(temporary)).toEqual([]);
    rmSync(temporary, { recursive: true });
  });

  it('is fetched from Parsec over https and has the size of a real SHA-256', () => {
    for (const { name, url, sha256 } of PARSEC_INSTALLERS) {
      expect(url).toBe(`https://builds.parsec.app/vdd/${name}`);
      expect(sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('runs quietly and is deleted afterwards', async () => {
    const { run, seen } = runner();
    await installParsec(site(program), run, installer);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.bytes).toEqual(program);
    expect(seen[0]?.script).toContain(`'${seen[0]?.path}', '/S'`);
    // Others may read it but not write, replace or move it. Only Windows enforces this, so no test here can.
    expect(seen[0]?.script).toContain(`[IO.File]::Open('${seen[0]?.path}', 'Open', 'Read', 'Read')`);
    expect(existsSync(seen[0]?.path ?? '')).toBe(false);
  });

  it('never runs if it is not the known file', async () => {
    const { run, seen } = runner();
    const changed = Buffer.concat([program, Buffer.from('!')]);
    await expect(installParsec(site(changed), run, installer)).rejects.toThrow('a different file');
    await expect(installParsec(site('<html>Hello</html>'), run)).rejects.toThrow('a different file');
    expect(seen).toEqual([]);
  });

  it('says why the download failed', async () => {
    const offline: Fetch = () => Promise.reject(new TypeError('net::ERR_INTERNET_DISCONNECTED'));
    await expect(download(offline)).rejects.toThrow('Check the internet connection');
    await expect(download(site('gone', 404), installer)).rejects.toThrow('(code 404)');
  });

  it.each([
    [1223, 'Windows needs your permission for this. Nothing was changed.'],
    [3010, 'restart the computer'],
    [61001, 'blocked'],
    [61002, 'changed'],
    [2, '(code 2)'],
  ])('explains exit code %i', async (code, text) => {
    await expect(installParsec(site(program), runner(code).run, installer)).rejects.toThrow(text);
  });
});

/** PowerShell 7 on Linux, where only an exclusive open respects a lock. The elevation needs Windows and is cut off. */
const pwsh = [process.env.PWSH, '/usr/bin/pwsh', '/usr/local/bin/pwsh'].find((path) => path && existsSync(path));
if (!pwsh) console.log("Skipping the check of Parsec's installer: set PWSH to the path of PowerShell 7.");

describe.runIf(pwsh)('the check before the installer runs', () => {
  const folder = mkdtempSync(join(tmpdir(), "xrra O'Neil é "));
  const path = join(folder, 'installer.exe');
  const check = (sha256: string, then: string): string => {
    const script = installScript(path, sha256).replace(/\$start = [\s\S]*/, then);
    const command = Buffer.from(script, 'utf16le').toString('base64');
    try {
      return execFileSync(pwsh ?? '', ['-NoProfile', '-NonInteractive', '-EncodedCommand', command], {
        encoding: 'utf8',
      }).trim();
    } catch (error) {
      return `exit ${(error as { status: number }).status}`;
    }
  };

  it('lets only the known file through, and keeps it locked', () => {
    writeFileSync(path, program);
    const swap = `try { [IO.File]::Open('${path.replace(/'/g, "''")}', 'Open', 'Write', 'None') } catch { 'locked' }`;
    expect(check(installer.sha256, swap)).toBe('locked');
    // An exit code only has 8 bits here.
    expect(check(PARSEC_INSTALLERS[0].sha256, "'passed'")).toBe(`exit ${61002 & 255}`);
    rmSync(folder, { recursive: true });
    expect(check(installer.sha256, "'passed'")).toBe(`exit ${61001 & 255}`);
  }, 60_000);
});

/** Only what the setup needs: a driver that appears some time after the installer ran. */
function fakeWindows() {
  const state = { installed: false, stopped: false, starting: 0, codes: [] as number[] };
  const native = {
    known: () => state.installed || state.stopped,
    open() {
      if (!state.installed) return null;
      if (state.starting > 0) {
        state.starting--;
        throw new Error('Opening the display driver failed');
      }
      return {
        async request(code: number) {
          state.codes.push(code);
          return { status: 0, output: Buffer.alloc(4) };
        },
        close() {},
      };
    },
  } as unknown as Native;
  return { state, native };
}

describe('Parsec as the driver', () => {
  const system = { arch: 'x64', build: 19045 };
  const start = (options: { system?: typeof system; setups?: (() => Promise<void>)[] } = {}) => {
    const { state, native } = fakeWindows();
    const setup = async () => {
      state.installed = true;
      state.starting = 2;
    };
    const parsec = new ParsecBackend({ native: () => native, setups: [setup], system, ...options });
    const own = new XrraIddBackend({ resources: '/nowhere', native: () => ({ ...native, open: () => null }) });
    const manager = new DisplayManager([own, parsec], {} as Desktop, () => {});
    return { state, native, parsec, manager };
  };

  it('is offered when this copy has no driver of its own, and says whose it is', async () => {
    const { manager } = start();
    await manager.check();
    expect(manager.installable).toMatchObject({ state: 'installable' });
    expect(manager.status.detail).toContain('Another company, Parsec');
    expect(manager.status.detail).toContain("downloads it from Parsec's website");
  });

  it('says so when the driver is there but has stopped, and offers to set it up again', async () => {
    const { manager, state } = start();
    state.stopped = true;
    await manager.check();
    expect(manager.installable?.detail).toMatch(/^Parsec's display driver is on this computer but not running\./);
    expect(manager.installable?.detail).toContain('Restarting the computer');
    expect(manager.installable?.detail).toContain('asks for your permission');
    await manager.install();
    expect(manager.status.state).toBe('ready');
  });

  it('is not offered next to a driver of our own, even one that Windows keeps from this person', async () => {
    const parsecSetups = [async () => {}];
    const open = (): never => {
      throw Object.assign(new Error('Opening the display driver failed'), { code: ERROR_ACCESS_DENIED });
    };
    const native = () => ({ open: (id: Buffer) => (id === PARSEC.INTERFACE ? null : open()) }) as unknown as Native;
    const resources = fileURLToPath(new URL('../native/windows', import.meta.url));
    const manager = new DisplayManager(
      createWindowsBackends({ resources, native, parsecSetups }),
      {} as Desktop,
      () => {},
    );
    await manager.check();
    expect(manager.installable).toBeUndefined();
    expect(manager.status).toEqual({
      state: 'unavailable',
      detail: 'Only someone signed in at this computer can add monitors.',
    });
  });

  it('is ready once the driver answers', async () => {
    const { manager, state } = start();
    await manager.check();
    await manager.install();
    expect(state.codes).toContain(PARSEC.VERSION);
    expect(manager.status.state).toBe('ready');
    expect(manager.installable).toBeUndefined();
  });

  it('stays on offer after a failure, with its reason', async () => {
    const { manager } = start({ setups: [() => Promise.reject(new Error('No permission.'))] });
    await manager.check();
    await expect(manager.install()).rejects.toThrow('No permission.');
    expect(manager.status.state).toBe('installable');
  });

  it('gives up on a driver that never answers', async () => {
    vi.useFakeTimers();
    try {
      const { parsec } = start({ setups: [async () => {}] });
      const result = expect(parsec.install()).rejects.toThrow('Restart the computer');
      await vi.advanceTimersByTimeAsync(31_000);
      await result;
    } finally {
      vi.useRealTimers();
    }
  });

  it('installs the older version only where the current one does not start', async () => {
    vi.useFakeTimers();
    try {
      const older = vi.fn(async () => {});
      const works = start();
      const current = vi.fn(async () => void (works.state.installed = true));
      const quick = new ParsecBackend({ native: () => works.native, setups: [current, older], system }).install();
      await vi.advanceTimersByTimeAsync(1_000);
      await quick;
      expect([current.mock.calls.length, older.mock.calls.length]).toEqual([1, 0]);

      const refuses = start();
      older.mockImplementation(async () => void (refuses.state.installed = true));
      const slow = new ParsecBackend({ native: () => refuses.native, setups: [async () => {}, older], system });
      const result = slow.install();
      await vi.advanceTimersByTimeAsync(32_000);
      await result;
      expect(older).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('says so when the older version was not allowed', async () => {
    vi.useFakeTimers();
    try {
      const refused = () => Promise.reject(new DisplayError('Windows needs your permission. Nothing was changed.'));
      const { parsec } = start({ setups: [async () => {}, refused] });
      const result = expect(parsec.install()).rejects.toThrow(
        /^Parsec's current driver did not start on this computer, so an older one was tried\. Windows needs your permission\.$/,
      );
      await vi.advanceTimersByTimeAsync(31_000);
      await result;
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the current version after all if it was only slow', async () => {
    vi.useFakeTimers();
    try {
      const { state, native } = start();
      const refused = async () => {
        state.installed = true;
        throw new DisplayError('Windows needs your permission. Nothing was changed.');
      };
      const result = new ParsecBackend({ native: () => native, setups: [async () => {}, refused], system }).install();
      await vi.advanceTimersByTimeAsync(32_000);
      await expect(result).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [{ arch: 'arm64', build: 26200 }, 'processor'],
    [{ arch: 'x64', build: 18363 }, '21H2'],
  ])('is not offered where it cannot work: %o', async (other, why) => {
    const { manager } = start({ system: other });
    await manager.check();
    expect(manager.installable).toBeUndefined();
    expect(manager.status.state).toBe('unavailable');
    expect(manager.status.detail).toMatch(/^This copy of Xrra Display was built without its monitor driver\. Parsec/);
    expect(manager.status.detail).toContain(why);
  });
});

/**
 * Parsec's driver, and a Windows that knows its monitors only by their number, because all of them describe themselves
 * alike. For every set of numbers it remembers sizes and places, and it leaves no gaps.
 */
function fakeDesktop() {
  type Spot = { x: number; y: number; mode: PixelMode; hidden?: 'off' | 'cloned' | undefined };
  const main: Spot = { x: 0, y: 0, mode: { width: 1920, height: 1080, hz: 60 } };
  const memory = new Map<string, Map<number, Spot>>();
  let plugged = new Map<number, Spot>();
  const state = { arranged: 0, onChange: () => {}, there: true, full: false, handles: 0, pulses: 0 };
  let session = 0;
  let closedUntil = 0;
  /** Without its keepalive the driver soon drops everything. */
  const watch = () =>
    setTimeout(() => {
      if (state.pulses === 0 && plugged.size > 0) drop();
    }, 1_100);
  const save = () => {
    memory.set([...plugged.keys()].sort().join(), structuredClone(plugged));
    state.onChange();
  };
  const close = () => {
    const spots = [...plugged.values()].filter((s) => !s.hidden).sort((a, b) => a.x - b.x);
    let [left, right] = [0, main.mode.width];
    for (const spot of spots.filter((s) => s.x < 0).reverse()) spot.x = left -= spot.mode.width;
    for (const spot of spots.filter((s) => s.x > 0)) {
      spot.x = right;
      right += spot.mode.width;
    }
    save();
  };
  const changed = () => {
    const known = memory.get([...plugged.keys()].sort().join());
    if (known) plugged = structuredClone(known);
    else close();
    state.onChange();
  };
  const topology = (all: boolean) => {
    const spots = [...plugged].filter(([, s]) => all || s.hidden !== 'off').sort(([a], [b]) => a - b);
    const copies = (spot: Spot) => !all && spot.hidden === 'cloned';
    const paths = spots.map(([index, spot], i) =>
      pathBytes({
        source: copies(spot) ? screen.source : { adapter: IDD, id: index },
        target: { adapter: IDD, id: 0x100 + index },
        active: !all || !spot.hidden,
        mode: copies(spot) ? 0 : i + 1,
        turned: !copies(spot) && !!spot.mode.turned,
      }),
    );
    const modes = [main, ...spots.map(([, spot]) => spot)].map((s) => modeBytes(s.x, s.y, s.mode));
    return { paths: Buffer.concat([pathBytes(screen), ...paths]), modes: Buffer.concat(modes) };
  };
  const named = (name: string) => plugged.get(Number(name));
  const native: Native = {
    known: () => state.there,
    open() {
      if (!state.there) return null;
      if (Date.now() < closedUntil) throw new Error('Opening the display driver failed');
      const mine = session;
      state.handles++;
      return {
        async request(code, input = Buffer.alloc(0), size = 0) {
          const output = Buffer.alloc(size);
          if (mine !== session) return { status: 0xc0000010, output };
          if (code === PARSEC.ADD && state.full) return { status: 0xc0000001, output };
          if (code === PARSEC.ADD) {
            let index = 0;
            while (plugged.has(index)) index++;
            output.writeUInt32LE(index);
            plugged.set(index, { x: 1e6, y: 0, mode: main.mode });
            changed();
            watch();
          } else if (code === PARSEC.REMOVE) {
            // Windows takes a moment to notice.
            setTimeout(() => {
              plugged.delete(input.readUInt16BE());
              changed();
            }, 400);
          }
          return { status: 0, output };
        },
        close() {
          state.handles--;
        },
      };
    },
    async repeat(_guid, code) {
      expect(code).toBe(PARSEC.KEEP_ALIVE);
      state.pulses++;
      return () => {
        state.pulses--;
        watch();
      };
    },
    topology: async (which) => topology(which === 'all'),
    async arrange(how) {
      if (typeof how === 'string') return 0;
      state.arranged++;
      let on = false;
      for (const path of parsePaths(how.paths).slice(1)) {
        const spot = plugged.get(path.target.id - 0x100);
        const rect = sourceRect(how, path);
        if (spot && rect) Object.assign(spot, { x: rect.x, y: rect.y });
        // Without a size of its own it gets the usual one.
        if (!spot || rect) continue;
        Object.assign(spot, { x: 1e6, y: 0, mode: main.mode, hidden: undefined });
        on = true;
      }
      if (on) {
        close();
        return 0;
      }
      const asked = JSON.stringify([...plugged.values()]);
      close();
      // Windows would bend it into shape, and nobody has seen how.
      expect(JSON.stringify([...plugged.values()])).toBe(asked);
      return 0;
    },
    sourceName: ({ id }) => String(id),
    screenNumber: () => null,
    // Like the real one, it has no upright sizes. Windows can turn every one of them, though.
    modes: () => [main.mode, { width: 1600, height: 1200, hz: 60 }],
    currentMode(name) {
      const mode = named(name)?.mode;
      return { ...parseDevMode(emptyDevMode()), ...mode, orientation: mode?.turned ? 1 : 0 };
    },
    async setMode(name, mode) {
      const spot = named(name);
      if (!spot) return -2;
      if (mode.height > mode.width !== !!mode.turned) return DISP_CHANGE_BADMODE;
      spot.mode = mode;
      close();
      return 0;
    },
    scale: () => 1,
    setScale: async () => true,
  };
  const displays = (): SystemDisplay[] =>
    // Electron, too, makes the id from the number.
    [['main', main] as const, ...[...plugged].map(([index, spot]) => [`number ${index}`, spot] as const)]
      .filter(([, spot]) => !spot.hidden)
      .map(([id, { x, y, mode }]) => {
        const rect = { x, y, w: mode.width, h: mode.height };
        return { id, name: id, primary: id === 'main', bounds: rect, pixels: rect, scale: 1 };
      });
  /** What the person does in the system's settings. */
  const move = (index: number, x: number, y = 0) => {
    Object.assign(plugged.get(index) ?? {}, { x, y });
    close();
  };
  /** The person chose to duplicate the main monitor, or to use only that one. */
  const hide = (index: number, hidden: 'off' | 'cloned') => {
    Object.assign(plugged.get(index) ?? {}, { hidden });
    close();
  };
  const drop = () => {
    plugged.clear();
    changed();
  };
  const restart = () => {
    session++;
    closedUntil = Date.now() + 2_000;
    drop();
  };
  return { state, native, displays, move, hide, drop, restart };
}

describe("monitors of Parsec's driver", () => {
  const PHONE = { w: 480, h: 270, dpr: 4 };
  const TABLET = { w: 800, h: 600, dpr: 2 };
  const shapes: Record<string, typeof PHONE> = { left: TABLET, right: PHONE };
  let windows: ReturnType<typeof fakeDesktop>;
  let places: Map<string, Place>;
  let manager: DisplayManager;
  let settle: NodeJS.Timeout | undefined;
  /** As the app does it: it looks at the desktop once that has been quiet for a moment. */
  const settled = () => vi.advanceTimersByTimeAsync(1_000);
  /** Another day: the computer was off, and the app starts again. */
  const start = async () => {
    await manager?.dispose();
    windows.drop();
    windows.state.arranged = 0;
    const backend = new ParsecBackend({ native: () => windows.native });
    const desktop = { displays: windows.displays, inputUnits: 'pixels' as const };
    manager = new DisplayManager([backend], desktop, () => {}, places);
    await manager.check();
  };
  beforeEach(async () => {
    vi.useFakeTimers();
    windows = fakeDesktop();
    windows.state.onChange = () => {
      clearTimeout(settle);
      settle = setTimeout(() => manager.notePlaces(), 250);
    };
    places = new Map();
    await start();
  });
  afterEach(async () => {
    await manager.dispose();
    // Otherwise the monitors would outlive the app.
    expect(windows.state).toMatchObject({ handles: 0, pulses: 0 });
    vi.useRealTimers();
  });
  const wait = async <T>(work: Promise<T>): Promise<T> => {
    let busy = true;
    const done = () => {
      busy = false;
    };
    work.then(done, done);
    while (busy) await vi.advanceTimersByTimeAsync(50);
    return work;
  };
  const open = async (key: string, screen = shapes[key] ?? TABLET) => {
    const result = await wait(manager.open({ key, name: key, screen, prefs: { ...DEFAULT_PREFS } }));
    await settled();
    return result;
  };
  const close = async (key: string) => {
    await wait(manager.close(key));
    await settled();
  };
  const at = (key: string) => {
    const { x, w } = manager.target(key) ?? { x: Number.NaN, w: 0 };
    return [x, w];
  };

  it.each(['drop', 'restart'] as const)('come back after a %s, each to its own device', async (what) => {
    const before = [await open('right'), await open('left')];
    await vi.advanceTimersByTimeAsync(60_000);
    windows[what]();
    manager.refresh();
    const start = Date.now();
    const left = await open('left');
    expect(Date.now() - start).toBeLessThan(what === 'restart' ? 7_000 : 5_000);
    const right = await open('right');
    expect([right, left].map((o) => o.displayId)).toEqual(before.map((o) => o.displayId));
    expect([at('right'), at('left')]).toEqual([
      [1920, 1920],
      [3840, 1600],
    ]);
    // The other one stays away for good.
    await close('right');
    expect(at('left')).toEqual([1920, 1600]);
  });

  it.each(['third', 'new'])('are not shared when the %s one comes back first and a number was free', async (first) => {
    for (const key of ['left', 'right', 'third']) await open(key);
    await close('left');
    windows.drop();
    manager.refresh();
    const ids = [(await open(first)).displayId, (await open('right')).displayId];
    expect(new Set(ids).size).toBe(2);
    expect(at('right')[1]).toBe(1920);
    expect(at(first)[1]).toBe(1600);
    expect(at(first)[0]).not.toBe(at('right')[0]);
  });

  it('do not wait for devices that nobody uses any more', async () => {
    await open('right');
    await open('left');
    windows.drop();
    await close('left');
    await vi.advanceTimersByTimeAsync(60_000);
    const start = Date.now();
    await open('right');
    expect(Date.now() - start).toBeLessThan(5_000);
    expect(windows.displays()).toHaveLength(2);
  });

  it.each([
    ['next to each other', 1920, 3520],
    ['on both sides of the main one', -1600, 1920],
    ['both on its left', -1600, -3520],
  ])('stand where they stood, in whatever order devices connect: %s', async (_, left, right) => {
    await open('left');
    await open('right');
    windows.move(0, left, 50);
    windows.move(1, right);
    await settled();
    const usual = [
      [left, 1600],
      [right, 1920],
    ];
    const comeAndGo = async () => {
      windows.state.arranged = 0;
      await close('left');
      await open('left');
      expect([at('left'), at('right')]).toEqual(usual);
      // Windows knows the two by now.
      expect(windows.state.arranged).toBe(0);
    };
    await comeAndGo();

    await start();
    await open('right');
    // Alone it cannot stand where the other one would be in between.
    expect(at('right')).toEqual([1920, 1920]);
    expect(places.get('right')).toEqual({ x: right, y: 0 });
    await open('left');
    expect([at('left'), at('right')]).toEqual(usual);
    await comeAndGo();
    expect([places.get('left'), places.get('right')]).toEqual([
      { x: left, y: 50 },
      { x: right, y: 0 },
    ]);
  });

  it.each([
    ['left', 'right', 'third'],
    ['left', 'third', 'right'],
    ['right', 'left', 'third'],
    ['right', 'third', 'left'],
    ['third', 'left', 'right'],
    ['third', 'right', 'left'],
  ])('do not swap when three connect in another order: %s, %s, %s', async (...order) => {
    for (const key of ['left', 'right', 'third']) await open(key);
    const usual = [
      [1920, 1600],
      [3520, 1920],
      [5440, 1600],
    ];
    expect(['left', 'right', 'third'].map(at)).toEqual(usual);
    await start();
    for (const key of order) {
      await open(key);
      // Nobody loses a place while a neighbour is missing.
      expect([...places.values()].map(({ x }) => x)).toEqual(usual.map(([x]) => x));
    }
    expect(['left', 'right', 'third'].map(at)).toEqual(usual);
  });

  it('do not swap when devices leave one by one and return in any order, all day and after a restart', async () => {
    await open('left');
    await open('right');
    for (const day of ['first', 'second']) {
      for (const [one, other] of [
        ['right', 'left'],
        ['left', 'right'],
        ['right', 'left'],
      ] as const) {
        await close(one);
        await close(other);
        await open(one);
        await open(other);
        expect([day, one, at('left'), at('right')]).toEqual([day, one, [1920, 1600], [3520, 1920]]);
      }
      await start();
      await open('right');
      await open('left');
    }
  });

  it('appear with their size on a computer that takes seconds for every change', async () => {
    const { setMode, arrange } = windows.native;
    const slow = <A extends unknown[], T>(change: (...args: A) => Promise<T>) => {
      return async (...args: A) => {
        await new Promise((done) => setTimeout(done, 4_000));
        return change(...args);
      };
    };
    Object.assign(windows.native, { setMode: slow(setMode), arrange: slow(arrange) });
    expect(await open('left')).toMatchObject({ mode: 'extend' });
    expect(at('left')).toEqual([1920, 1600]);
  });

  /** A busy computer can hold up the keepalive, or the driver itself, for long enough. */
  const dropDuringSetup = (times: number) => {
    const { modes } = windows.native;
    // Asked for once each time, unlike the change of size, which Windows may remember.
    const setups = vi.fn((name: string) => {
      if (setups.mock.calls.length <= times) windows.drop();
      return modes(name);
    });
    windows.native.modes = setups;
    return setups;
  };

  it.each([1, 2])('come after all when the driver drops them %i times while they are set up', async (times) => {
    const setups = dropDuringSetup(times);
    const start = Date.now();
    expect(await open('left')).toMatchObject({ mode: 'extend' });
    expect(setups).toHaveBeenCalledTimes(times + 1);
    expect(at('left')).toEqual([1920, 1600]);
    expect(Date.now() - start).toBeLessThan(times * 15_000);
  });

  it('do not swap when the driver drops all of them while another is set up', async () => {
    const right = await open('right');
    dropDuringSetup(1);
    const left = await open('left');
    expect(left).toMatchObject({ mode: 'extend' });
    expect((await open('right')).displayId).toBe(right.displayId);
    expect(left.displayId).not.toBe(right.displayId);
    expect([at('right'), at('left')]).toEqual([
      [1920, 1920],
      [3840, 1600],
    ]);
  });

  it('give way to a copy when the driver drops them every time, and the reason helps', async () => {
    const setups = dropDuringSetup(Number.POSITIVE_INFINITY);
    const start = Date.now();
    const copy = await open('left');
    expect(copy).toMatchObject({ mode: 'mirror', note: expect.stringContaining('very busy') });
    expect(setups).toHaveBeenCalledTimes(3);
    expect(Date.now() - start).toBeLessThan(45_000);
    expect(windows.state).toMatchObject({ handles: 0, pulses: 0 });
  });

  it('stand upright for a device that is held upright, and turn with it', async () => {
    const upright = { w: 600, h: 800, dpr: 2 };
    const size = (key: string) => {
      const { x, w, h } = manager.target(key) ?? { x: 0, w: 0, h: 0 };
      return [x, w, h];
    };
    const first = await open('left', upright);
    await open('right');
    const both = [
      [1920, 1200, 1600],
      [3120, 1920, 1080],
    ];
    expect([size('left'), size('right')]).toEqual(both);
    expect((await open('left')).displayId).toBe(first.displayId);
    expect(size('left')).toEqual([1920, 1600, 1200]);
    await open('left', upright);
    expect(size('left')).toEqual(both[0]);
    // The place it is given counts with the width that it has on the desktop.
    await close('left');
    await open('left', upright);
    expect([size('left'), size('right')]).toEqual(both);
  });

  it('are offered a new setup when the driver stops for good while the app runs', async () => {
    await open('left');
    windows.state.there = false;
    windows.native.known = () => true;
    windows.drop();
    manager.refresh();
    const copy = await open('left');
    expect(copy).toMatchObject({ mode: 'mirror' });
    expect(copy.note).toContain('is on this computer but not running');
    expect(copy.note).not.toContain('not installed');
    expect(manager.status.state).not.toBe('ready');
    // The driver runs again. The app looks every few seconds.
    windows.state.there = true;
    await manager.check();
    expect(await open('left')).toMatchObject({ mode: 'extend' });
  });

  it('stay in another size when Windows refuses the one they should have', async () => {
    windows.native.setMode = async () => DISP_CHANGE_BADMODE;
    expect(await open('left')).toMatchObject({ mode: 'extend' });
    expect(at('left')).toEqual([1920, 1920]);
  });

  it('give way to a copy soon after the driver was removed', async () => {
    for (const key of ['left', 'right', 'third']) await open(key);
    windows.state.there = false;
    windows.drop();
    manager.refresh();
    const start = Date.now();
    expect(await open('third')).toMatchObject({ mode: 'mirror' });
    expect(Date.now() - start).toBeLessThan(15_000);
  });

  it('leave nothing open when the driver refuses the first', async () => {
    windows.state.full = true;
    expect(await open('left')).toMatchObject({ mode: 'mirror' });
    expect(windows.state).toMatchObject({ handles: 0, pulses: 0 });
  });

  it('do not swap when another device had been there in between', async () => {
    await open('left');
    await open('right');
    await close('left');
    await open('third');
    await close('third');
    await open('left');
    expect([at('left'), at('right')]).toEqual([
      [1920, 1600],
      [3520, 1920],
    ]);
  });

  it('keep their size and side when another device leaves', async () => {
    await open('left');
    await open('right');
    windows.move(1, -1920);
    await settled();
    await close('left');
    await start();
    await open('right');
    await open('left');
    await close('right');
    // Windows knows a monitor with this number that stood alone: the other one.
    expect(at('left')).toEqual([1920, 1600]);
    expect(places.get('left')).toEqual({ x: 1920, y: 0 });
  });

  it('come back after sleep to their places while one of them still waits for its neighbour', async () => {
    await open('left');
    await open('right');
    await start();
    await open('right');
    await open('left');
    windows.drop();
    manager.refresh();
    await settled();
    await open('left');
    await open('right');
    expect([at('left'), at('right')]).toEqual([
      [1920, 1600],
      [3520, 1920],
    ]);
  });

  it('come back after sleep where a person has put them, also when the other device is first', async () => {
    await open('right');
    await open('left');
    windows.move(0, -1920);
    await settled();
    windows.drop();
    manager.refresh();
    await settled();
    await open('left');
    await open('right');
    expect([at('left'), at('right')]).toEqual([
      [1920, 1600],
      [-1920, 1920],
    ]);
    expect(places.get('right')).toEqual({ x: -1920, y: 0 });
  });

  it('stay on their side when they are turned', async () => {
    const upright = { w: 600, h: 800, dpr: 2 };
    await open('right');
    await close('right');
    await open('left');
    windows.move(0, -1600);
    await settled();
    await open('left', upright);
    expect(at('left')).toEqual([-1200, 1200]);
    await start();
    // What Windows remembers for the number is the other side after this.
    await open('right');
    await close('right');
    await open('left', upright);
    expect(at('left')).toEqual([-1200, 1200]);
  });

  it.each(['off', 'cloned'] as const)('get their size and place back when Windows has them %s', async (how) => {
    await open('left');
    windows.move(0, -1600);
    await settled();
    windows.hide(0, how);
    await settled();
    expect(windows.displays()).toHaveLength(1);
    const start = Date.now();
    await open('left');
    // That is too fast for unplugging it and starting over.
    expect(Date.now() - start).toBeLessThan(4_000);
    expect(at('left')).toEqual([-1600, 1600]);
  });

  it('go when their device does, even if Windows does not say where they are', async () => {
    await open('left');
    await open('right');
    const denied = vi.spyOn(windows.native, 'topology').mockRejectedValue(new Error('Not in a Remote Desktop session'));
    await close('left');
    await close('right');
    denied.mockRestore();
    expect(windows.displays()).toHaveLength(1);
  });

  it('stay where a person has put them since', async () => {
    await open('left');
    await open('right');
    await start();
    await open('right');
    expect(at('right')).toEqual([1920, 1920]);
    windows.move(0, -1920);
    await settled();
    await open('left');
    expect([at('left'), at('right')]).toEqual([
      [1920, 1600],
      [-1920, 1920],
    ]);
    windows.state.arranged = 0;
    await open('right', { w: 600, h: 800, dpr: 2 });
    expect(at('right')).toEqual([-1200, 1200]);
    expect(windows.state.arranged).toBe(0);
  });

  it('keep the size that a person has chosen since', async () => {
    await open('left');
    await open('right');
    await start();
    await open('right');
    await windows.native.setMode('0', { width: 1600, height: 1200, hz: 60 });
    await open('right');
    expect(at('right')).toEqual([1920, 1600]);
  });

  it('do not jump when a device joins that was never here', async () => {
    await open('left');
    await open('right');
    windows.move(0, -1600);
    await start();
    await open('right');
    await open('new');
    expect([at('right'), at('new')]).toEqual([
      [1920, 1920],
      [3840, 1600],
    ]);
  });
});
