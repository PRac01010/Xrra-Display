import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PREFS, nativeKey } from '@xrra/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DisplayManager, type SystemDisplay } from '../src/displays/manager.ts';
import type { Place } from '../src/displays/types.ts';
import { execRunner, parseXrandr, X11DisplayBackend } from '../src/displays/x11.ts';
import { LEFT, RIGHT } from '../src/input/types.ts';
import { X11Injector } from '../src/input/x11.ts';

const XORG = ['/usr/lib/xorg/Xorg', '/usr/bin/Xorg'].find(existsSync);
const DUMMY = '/usr/lib/xorg/modules/drivers/dummy_drv.so';
const usable = process.platform === 'linux' && !!XORG && existsSync(DUMMY) && existsSync('/usr/bin/xrandr');

const CONFIG = `
Section "Device"
  Identifier "dummy"
  Driver "dummy"
  VideoRam 512000
EndSection
Section "Monitor"
  Identifier "mon"
  HorizSync 5.0-1000.0
  VertRefresh 5.0-200.0
EndSection
Section "Screen"
  Identifier "screen"
  Device "dummy"
  Monitor "mon"
  DefaultDepth 24
  SubSection "Display"
    Depth 24
    Modes "1920x1080"
    Virtual 8192 4096
  EndSubSection
EndSection
Section "ServerFlags"
  Option "AutoAddDevices" "false"
EndSection
`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; !check(); await sleep(20)) if (Date.now() > end) throw new Error('timed out');
}

/** A minimal program that reads input the way Xlib applications do. */
function client(display: string) {
  const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi');
  const x = koffi.load('libX11.so.6');
  const open = x.func('void *XOpenDisplay(str name)');
  const root = x.func('unsigned long XDefaultRootWindow(void *d)');
  const create = x.func(
    'unsigned long XCreateSimpleWindow(void *d, unsigned long parent, int x, int y, unsigned int w, unsigned int h, unsigned int bw, unsigned long b, unsigned long bg)',
  );
  const select = x.func('int XSelectInput(void *d, unsigned long w, long mask)');
  const mapWindow = x.func('int XMapWindow(void *d, unsigned long w)');
  const focus = x.func('int XSetInputFocus(void *d, unsigned long w, int revert, unsigned long time)');
  const sync = x.func('int XSync(void *d, int discard)');
  const pendingCount = x.func('int XPending(void *d)');
  const next = x.func('int XNextEvent(void *d, void *event)');
  const refresh = x.func('int XRefreshKeyboardMapping(void *event)');
  const lookup = x.func(
    'int XLookupString(void *event, void *buffer, int n, _Out_ unsigned long *keysym, void *status)',
  );
  const query = x.func(
    'int XQueryPointer(void *d, unsigned long w, _Out_ unsigned long *root, _Out_ unsigned long *child, _Out_ int *rx, _Out_ int *ry, _Out_ int *wx, _Out_ int *wy, _Out_ unsigned int *mask)',
  );
  const close = x.func('int XCloseDisplay(void *d)');

  const d = open(display);
  const window = create(d, root(d), 0, 0, 500, 400, 0, 0, 0);
  select(d, window, 1 | 4 | 8); // KeyPress, ButtonPress, ButtonRelease
  mapWindow(d, window);
  sync(d, 0);
  focus(d, window, 1, 0);
  sync(d, 0);

  const keysyms: number[] = [];
  const buttons: string[] = [];
  const event = Buffer.alloc(192);
  const poll = () => {
    while (pendingCount(d)) {
      next(d, event);
      const type = event.readInt32LE(0);
      if (type === 34) refresh(event);
      else if (type === 2) {
        const keysym = [0];
        lookup(event, Buffer.alloc(32), 32, keysym, null);
        keysyms.push(Number(keysym[0]));
      } else if (type === 4 || type === 5)
        buttons.push(`${type === 4 ? '+' : '-'}${event.readUInt32LE(84)}${event.readUInt32LE(80) & 4 ? 'ctrl' : ''}`);
    }
  };
  const timer = setInterval(poll, 30);
  return {
    buttons,
    keysyms,
    typed: () =>
      keysyms
        .filter((k) => k < 0xfe00 || k === 0xff0d || k === 0xff09 || k >= 0x01000000)
        .map((k) => (k === 0xff0d ? '\n' : k === 0xff09 ? '\t' : String.fromCodePoint(k & 0xffffff)))
        .join(''),
    pointer: () => {
      const rx = [0];
      const ry = [0];
      query(d, root(d), [0], [0], rx, ry, [0], [0], [0]);
      return [rx[0], ry[0]];
    },
    close: () => {
      clearInterval(timer);
      close(d);
    },
  };
}

describe.skipIf(!usable)('X11 live', { timeout: 20_000 }, () => {
  let display = '';
  let dir = '';
  let server: ChildProcess;
  let env: NodeJS.ProcessEnv;

  const state = () =>
    parseXrandr(execFileSync('xrandr', ['--verbose'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const lit = () => state().outputs.filter((o) => o.rect);
  /** What a person does in the settings. */
  const drag = (w: number, pos: string) =>
    execFileSync('xrandr', ['--output', lit().find((o) => o.rect?.w === w)?.name ?? '', '--pos', pos], { env });
  const leftovers = () => state().modeNames.filter((n) => n.startsWith('xrra-'));
  const request = (key: string, pxW: number, pxH: number, hz = 60) => ({
    key,
    name: key,
    mode: { pxW, pxH, logicalW: pxW, logicalH: pxH, scale: 1, hz },
  });

  beforeAll(async () => {
    let n = 60;
    while (existsSync(`/tmp/.X11-unix/X${n}`) || existsSync(`/tmp/.X${n}-lock`)) n++;
    display = `:${n}`;
    dir = mkdtempSync(join(tmpdir(), 'xrra-x11-'));
    writeFileSync(join(dir, 'xorg.conf'), CONFIG);
    server = spawn(
      XORG as string,
      [display, '-config', join(dir, 'xorg.conf'), '-noreset', '-nolisten', 'tcp', '-logfile', join(dir, 'x.log')],
      { stdio: 'ignore' },
    );
    env = { PATH: process.env.PATH, DISPLAY: display, LANG: 'C.UTF-8' };
    await until(() => {
      try {
        return state().outputs.length > 1;
      } catch {
        return false;
      }
    });
  });

  afterAll(() => {
    server?.kill();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    [2388, 1668, 60],
    [1032, 1376, 60],
    [1170, 2532, 60],
    [2732, 2048, 120],
  ])('creates, rotates and destroys a %ix%i@%i monitor', async (w, h, hz) => {
    const backend = new X11DisplayBackend({ env });
    expect((await backend.status()).state).toBe('ready');
    const { rect } = await backend.create(request('pad', w, h, hz));
    expect(rect).toEqual({ x: 1920, y: 0, w, h });
    expect(lit()).toHaveLength(2);
    expect((await backend.update(request('pad', h, w, hz))).rect).toEqual({ x: 1920, y: 0, w: h, h: w });
    expect(leftovers()).toHaveLength(1);
    await backend.destroy('pad');
    expect(lit()).toHaveLength(1);
    expect(leftovers()).toEqual([]);
  });

  it('runs two monitors side by side without overlap', async () => {
    const backend = new X11DisplayBackend({ env });
    const [a, b] = await Promise.all([
      backend.create(request('a', 1032, 1376)),
      backend.create(request('b', 2388, 1668)),
    ]);
    expect(a.rect?.x).toBe(1920);
    expect(b.rect?.x).toBe(1920 + 1032);
    const rotated = await backend.update(request('a', 1376, 1032));
    expect(rotated.rect?.x).toBe(1920 + 1032 + 2388);
    expect(new Set(lit().map((o) => o.name)).size).toBe(3);
    await backend.dispose();
    expect(lit()).toHaveLength(1);
    expect(leftovers()).toEqual([]);
  });

  it('puts monitors back where they were, whichever device returns first', async () => {
    const backend = new X11DisplayBackend({ env });
    const back = (key: string, x: number, w = 1000) =>
      backend.create({ ...request(key, w, 800), place: { x, y: 40 } }).then((p) => p.rect);
    const at = () => lit().map((o) => `${o.rect?.x}+${o.rect?.y}`);
    // Its neighbour is missing, so for now it stands next to the main display.
    expect(await back('b', 2920)).toMatchObject({ x: 1920, y: 0 });
    expect(await back('a', 1920)).toMatchObject({ x: 1920, y: 40 });
    expect(at().sort()).toEqual(['0+0', '1920+40', '2920+40']);
    // Somebody else is there now, or the desktop may not grow that far.
    expect(await back('c', 1800)).toMatchObject({ x: 3920, y: 40 });
    expect(await back('d', 32_000)).toMatchObject({ x: 4920, y: 40 });
    await backend.dispose();
  });

  it('leaves no gap where a display was taken away, and goes back when that returns', async () => {
    const backend = new X11DisplayBackend({ env });
    const other = new X11DisplayBackend({ env });
    // The first look takes everything of ours for remains.
    for (const b of [backend, other]) await b.status();
    const external = request('external', 1200, 800);
    const pad = { ...request('pad', 1000, 800), place: { x: 3120, y: 0 } };
    await other.create(external);
    expect(await backend.create(pad)).toMatchObject({ rect: { x: 3120 }, makeshift: false });
    await backend.dispose();
    await other.dispose();
    expect(await backend.create(pad)).toMatchObject({ rect: { x: 1920 }, makeshift: true });
    expect(await backend.update(pad)).toMatchObject({ rect: { x: 1920 }, makeshift: true });
    // The system puts the display back where it was, no matter what is there now.
    await other.create(external);
    drag(1200, '1920x0');
    expect(await backend.update(pad)).toMatchObject({ rect: { x: 3120 }, makeshift: false });
    await backend.dispose();
    await other.dispose();
  });

  it('does not touch a monitor that the person has moved', async () => {
    const backend = new X11DisplayBackend({ env });
    await backend.create({ ...request('a', 1000, 800), place: { x: 5000, y: 0 } });
    drag(1000, '1920x30');
    await backend.create({ ...request('b', 600, 600), place: { x: 4400, y: 0 } });
    expect(lit().find((o) => o.rect?.w === 1000)?.rect).toMatchObject({ x: 1920, y: 30 });
    expect(lit().find((o) => o.rect?.w === 600)?.rect).toMatchObject({ x: 2920, y: 30 });
    await backend.dispose();
  });

  /** The manager as the app uses it, with an xrandr that takes its time to look at the outputs. */
  const whole = async (lookMs = 0) => {
    const places = new Map<string, Place>();
    const real = execRunner(env);
    const backend = new X11DisplayBackend({
      env,
      run: async (command, args) => {
        const text = await real(command, args);
        if (args.includes('--verbose')) await sleep(lookMs);
        // The app does this once the desktop has been quiet for a moment.
        if (args.includes('--output')) setTimeout(() => manager.notePlaces(), 250);
        return text;
      },
    });
    const displays = () =>
      lit().map((o, i): SystemDisplay => {
        const rect = o.rect as SystemDisplay['pixels'];
        return { id: o.name, name: o.name, primary: !i, bounds: rect, pixels: rect, scale: 1 };
      });
    const manager = new DisplayManager([backend], { displays, inputUnits: 'pixels' }, () => {}, places);
    await manager.check();
    const open = (key: string, w: number, h: number) =>
      manager.open({ key, name: key, screen: { w, h, dpr: 1 }, prefs: { ...DEFAULT_PREFS, size: 'larger' } });
    const spot = (key: string) => {
      const { x, y, w, h } = manager.target(key) ?? { x: -1, y: -1, w: 0, h: 0 };
      return `${w}x${h}+${x}+${y}`;
    };
    return { manager, places, open, spot };
  };

  it('remembers where every device was, also the last one, when xrandr is slow', async () => {
    const { manager, places, open } = await whole(400);
    await open('a', 1100, 1400);
    await open('b', 1500, 1100);
    await sleep(300);
    expect([...places]).toEqual([
      ['a', { x: 1920, y: 0 }],
      ['b', { x: 3020, y: 0 }],
    ]);
    await manager.dispose();
  });

  it('turns a device back into its old place when xrandr is slow', async () => {
    const { manager, open, spot } = await whole(400);
    await open('a', 1100, 1400);
    await open('b', 1500, 1100);
    // Turned, it does not fit between the others.
    await open('a', 1400, 1100);
    await sleep(300);
    expect(spot('a')).toBe('1400x1100+4520+0');
    await open('a', 1100, 1400);
    expect(spot('a')).toBe('1100x1400+1920+0');
    await manager.dispose();
  });

  describe('with three devices in a row', () => {
    let app: Awaited<ReturnType<typeof whole>>;
    /** After every change the app asks again for all devices that are there, all at once. */
    const settled = async (...keys: ('b' | 'c')[]) => {
      const ask = { b: () => app.open('b', 1500, 1100), c: () => app.open('c', 1600, 1000) };
      for (let i = 0; i < 4; i++) {
        await sleep(300);
        await Promise.all(keys.map((k) => ask[k]()));
      }
      return ['a', 'b', 'c'].map(app.spot).map((s) => s.replace(/^.*?\+/, ''));
    };
    beforeEach(async () => {
      app = await whole();
      await app.open('a', 1400, 1100);
      await app.open('b', 1500, 1100);
      await app.open('c', 1600, 1000);
      expect(await settled('c', 'b')).toEqual(['1920+0', '3320+0', '4820+0']);
    });
    afterEach(() => app.manager.dispose());

    it('closes the gap when the first one leaves, and opens it again when that returns', async () => {
      await app.manager.close('a');
      expect(await settled('c', 'b')).toEqual(['-1+-1', '1920+0', '3420+0']);
      await app.open('a', 1400, 1100);
      expect(await settled('c', 'b')).toEqual(['1920+0', '3320+0', '4820+0']);
    });
    it('closes the gap when the first one turns, and makes room again', async () => {
      await app.open('a', 1100, 1400);
      expect(await settled('b', 'c')).toEqual(['1920+0', '3020+0', '4520+0']);
      await app.open('a', 1400, 1100);
      expect(await settled('b', 'c')).toEqual(['1920+0', '3320+0', '4820+0']);
    });
    it('knows the place of a device that is away while its monitor has to move', async () => {
      await app.manager.close('a');
      expect(await settled('b')).toEqual(['-1+-1', '1920+0', '3420+0']);
      expect(app.places.get('c')).toEqual({ x: 4820, y: 0 });
      await app.open('a', 1400, 1100);
      expect(await settled('b')).toEqual(['1920+0', '3320+0', '4820+0']);
    });
    it('comes to rest when the person takes the one in the middle out of the row', async () => {
      drag(1500, '4820x1000');
      app.manager.notePlaces();
      const after = await settled('c', 'b');
      expect(after).toEqual(['1920+0', '4820+1000', '3320+0']);
      expect(await settled('b')).toEqual(after);
      expect(await settled('c')).toEqual(after);
    });
  });

  it('cleans up after a run that was killed', async () => {
    await new X11DisplayBackend({ env }).create(request('lost', 1032, 1376));
    execFileSync('xrandr', ['--newmode', 'xrra-orphan', '50', '800', '848', '880', '960', '600', '603', '609', '620'], {
      env,
    });
    expect(lit()).toHaveLength(2);
    expect((await new X11DisplayBackend({ env }).status()).state).toBe('ready');
    expect(lit()).toHaveLength(1);
    expect(leftovers()).toEqual([]);
  });

  it('rolls back when the output cannot be switched on or resized', async () => {
    const real = execRunner(env);
    let refuse = true;
    const backend = new X11DisplayBackend({
      env,
      run: (command, args) =>
        refuse && args.includes('--mode') && args.includes('--rotate')
          ? Promise.reject(new Error('refused'))
          : real(command, args),
    });
    await expect(backend.create(request('x', 1032, 1376))).rejects.toThrow('refused');
    expect(lit()).toHaveLength(1);
    expect(leftovers()).toEqual([]);
    refuse = false;
    await backend.create(request('x', 1032, 1376));
    refuse = true;
    await expect(backend.update(request('x', 1376, 1032))).rejects.toThrow('refused');
    expect(lit()[1]?.rect).toMatchObject({ w: 1032, h: 1376 });
    expect(leftovers()).toHaveLength(1);
    await backend.dispose();
    await expect(backend.create(request('huge', 40_000, 1000))).rejects.toThrow('limit');
    expect(leftovers()).toEqual([]);
  });

  it('moves the pointer, clicks and scrolls', async () => {
    const app = client(display);
    const input = new X11Injector({ env });
    try {
      expect(input.problem()).toBeNull();
      input.moveTo(123, 234);
      await until(() => app.pointer()[0] === 123 && app.pointer()[1] === 234);
      input.button(LEFT, true);
      input.button(LEFT, false);
      input.button(RIGHT, true);
      input.button(RIGHT, false);
      input.wheel(0, 70, false);
      input.wheel(0, 70, false);
      input.wheel(0, -120, true);
      input.wheel(120, 0, false);
      await until(() => app.buttons.length >= 10);
      expect(app.buttons).toEqual(['+1', '-1', '+3', '-3', '+5', '-5', '+4ctrl', '-4ctrl', '+7', '-7']);
      input.moveBy(10.6, 0);
      input.moveBy(10.6, 0);
      await until(() => (app.pointer()[0] as number) > 123);
      input.key(nativeKey('ShiftLeft', 'linux') as number, true);
      input.key(nativeKey('KeyA', 'linux') as number, true);
      input.key(nativeKey('KeyA', 'linux') as number, false);
      input.key(nativeKey('ShiftLeft', 'linux') as number, false);
      await until(() => app.keysyms.includes(0x41));
    } finally {
      input.dispose();
      app.close();
    }
  });

  it('types any text, fast, in order, even with Caps Lock on', async () => {
    const app = client(display);
    const input = new X11Injector({ env });
    // More different characters than there are spare keycodes, so they have to be reused.
    const many = String.fromCodePoint(...Array.from({ length: 300 }, (_, i) => 0x4e00 + i));
    const sample = `Hello, World! @#$%^&*()_+{}|:"<>? éÉàçñ ß € 中文日本語한글 😀👍🏽\tdone\n`;
    try {
      input.moveTo(100, 100);
      input.text(sample);
      input.text(many);
      input.key(nativeKey('Enter', 'linux') as number, true);
      input.key(nativeKey('Enter', 'linux') as number, false);
      input.text('éa€');
      await input.idle();
      const expected = `${sample}${many}\néa€`;
      await until(() => app.typed().length >= expected.length);
      expect(app.typed()).toBe(expected);

      const caps = nativeKey('CapsLock', 'linux') as number;
      input.key(caps, true);
      input.key(caps, false);
      app.keysyms.length = 0;
      input.text('aBé中');
      await until(() => app.typed().length >= 4);
      expect(app.typed()).toBe('aBé中');
      input.key(caps, true);
      input.key(caps, false);
    } finally {
      input.dispose();
      app.close();
    }
  });

  it.skipIf(!existsSync('/usr/bin/xterm'))('types into xterm', async () => {
    const out = join(dir, 'typed.txt');
    const ready = join(dir, 'ready');
    const xterm = spawn(
      'xterm',
      ['-u8', '-geometry', '80x20+0+0', '-e', 'sh', '-c', `: > ${ready}; exec cat > ${out}`],
      { env, stdio: 'ignore' },
    );
    const input = new X11Injector({ env });
    const line = 'café Ünïcode 中文 😀 done\n';
    try {
      await until(() => existsSync(ready));
      await sleep(300);
      input.moveTo(100, 100);
      input.text(line);
      await until(() => existsSync(out) && readFileSync(out, 'utf8').includes('\n'));
      expect(readFileSync(out, 'utf8')).toBe(line);
    } finally {
      input.dispose();
      xterm.kill();
    }
  });

  // Must stay last: it takes the X server down.
  it('survives X errors and a lost server', async () => {
    const input = new X11Injector({ env });
    expect(input.problem()).toBeNull();
    const { f, display: handle } = (
      input as unknown as { connection: { f: Record<string, (...a: unknown[]) => void>; display: unknown } }
    ).connection;
    f.XTestFakeButtonEvent?.(handle, 200, 1, 0);
    f.XSync?.(handle, 0);
    expect(input.problem()).toBeNull();
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await exited;
    input.moveTo(1, 1);
    f.XSync?.(handle, 0);
    input.moveTo(2, 2);
    expect(input.problem()).toContain('lost');
    input.dispose();
  });
});
