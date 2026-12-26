import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MacDisplayBackend, type MacDisplayOptions } from '../src/displays/macos.ts';
import { askHelper, macPermissions } from '../src/displays/macos-helper.ts';
import { DisplayError, type MonitorRequest, type PlacedDisplay } from '../src/displays/types.ts';
import { MacInjector } from '../src/input/macos.ts';
import { LEFT, RIGHT } from '../src/input/types.ts';

const FAKE = fileURLToPath(new URL('./fake-macos-helper.mjs', import.meta.url));

interface Entry {
  pid: number;
  role: string;
  start?: number;
  end?: boolean;
  got?: Record<string, unknown>;
}

let dir = '';
const cleanups: Array<() => void | Promise<void>> = [];

const plan = (roles: Record<string, unknown[]>): void => writeFileSync(join(dir, 'plan.json'), JSON.stringify(roles));
const log = (): Entry[] => {
  try {
    return readFileSync(join(dir, 'log.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Entry);
  } catch {
    return [];
  }
};
const got = (op?: string): Array<Record<string, unknown>> =>
  log().flatMap((entry) => (entry.got && (!op || entry.got.op === op) ? [entry.got] : []));
const starts = (): number => log().filter((entry) => entry.start !== undefined).length;
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 5000, interval: 20 });

const request = (key = 'ipad', w = 1194, h = 834): MonitorRequest => ({
  key,
  name: 'My iPad',
  mode: { logicalW: w, logicalH: h, pxW: w * 2, pxH: h * 2, scale: 2, hz: 60 },
});

function backend(options: MacDisplayOptions = {}): MacDisplayBackend {
  const it = new MacDisplayBackend(FAKE, { retryMs: 10, answerMs: 4000, ...options });
  cleanups.push(() => it.dispose());
  return it;
}

function injector(): MacInjector {
  const it = new MacInjector(FAKE, 20);
  cleanups.push(() => it.dispose());
  return it;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'xrra-fake-'));
  process.env.FAKE = dir;
  chmodSync(FAKE, 0o755);
  plan({});
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await until(() => expect(log().filter((entry) => alive(entry.pid))).toEqual([]));
  rmSync(dir, { recursive: true, force: true });
});

// The fake is a script with a #! line, which Windows cannot start.
describe.skipIf(process.platform === 'win32')('macOS helper wrappers', () => {
  describe('monitors', () => {
    it('creates, resizes in place and removes by closing the input', async () => {
      const displays = backend();
      expect(await displays.create(request())).toEqual({ nativeId: 100 });
      expect(await displays.update(request('ipad', 834, 1194))).toEqual({ nativeId: 100 });
      expect(got()).toMatchObject([
        { op: 'create', key: 'ipad', name: 'My iPad', identity: 0, w: 1194, h: 834, pxW: 2388, pxH: 1668, hz: 60 },
        { op: 'update', w: 834, h: 1194, pxW: 1668, pxH: 2388 },
      ]);
      await displays.destroy('ipad');
      expect(log().at(-1)).toMatchObject({ end: true });
      expect(starts()).toBe(1);
    });

    it('gives every monitor its own process', async () => {
      const displays = backend();
      const placed = await Promise.all([displays.create(request('a')), displays.create(request('b'))]);
      expect(placed).toEqual([{ nativeId: 100 }, { nativeId: 101 }]);
      await displays.destroy('a');
      const [a, b] = log().filter((entry) => entry.start !== undefined);
      expect([alive(a?.pid ?? 0), alive(b?.pid ?? 0)]).toEqual([false, true]);
    });

    it('ignores output that is not a message', async () => {
      plan({ display: [{ garbage: true }] });
      expect(await backend().create(request())).toEqual({ nativeId: 100 });
    });

    it('retries a refusal in a fresh process, then changes identity', async () => {
      const refused = { create: { error: 'refused' } };
      plan({ display: [refused, refused, refused, {}] });
      const displays = backend();
      expect(await displays.create(request())).toEqual({ nativeId: 103 });
      expect(got('create').map((message) => message.identity)).toEqual([0, 0, 0, 1]);
      await displays.destroy('ipad');
      await displays.create(request());
      expect(got('create').at(-1)?.identity).toBe(1);
    });

    it('explains why macOS kept the monitor off', async () => {
      plan({ display: [{ create: { error: 'offline' } }] });
      const failure = await backend()
        .create(request())
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(DisplayError);
      expect((failure as DisplayError).message).toContain('choose Extend');
      expect(starts()).toBe(2);
    });

    it('does not retry when the private classes are missing', async () => {
      plan({ display: [{ create: { error: 'unsupported', detail: 'CGVirtualDisplay' } }] });
      await expect(backend().create(request())).rejects.toThrow('This version of macOS');
      expect(starts()).toBe(1);
    });

    it('gives up on a helper that never answers', async () => {
      plan({ display: [{ create: 'silence' }] });
      await expect(backend({ answerMs: 300 }).create(request())).rejects.toBeInstanceOf(DisplayError);
      expect(starts()).toBe(2);
    });

    it('makes a new monitor when the old one cannot take the new size', async () => {
      plan({ display: [{ update: { error: 'refused' } }, {}] });
      const displays = backend();
      await displays.create(request());
      expect(await displays.update(request('ipad', 2000, 1100))).toEqual({ nativeId: 101 });
    });

    it('brings a monitor back after a crash and says so', async () => {
      plan({ display: [{ dieAfterMs: 50 }, {}] });
      const replaced = new Promise<[string, PlacedDisplay]>((resolve) => {
        void backend({ onReplaced: (key, placed) => resolve([key, placed]) }).create(request());
      });
      expect(await replaced).toEqual(['ipad', { nativeId: 101 }]);
      expect(got('create')).toHaveLength(2);
    });

    it('stops bringing back a monitor that keeps dying', async () => {
      plan({ display: [{ dieAfterMs: 5 }] });
      const lost = new Promise<[string, DisplayError]>((resolve) => {
        void backend({ onLost: (key, error) => resolve([key, error]) }).create(request());
      });
      const [key, error] = await lost;
      expect(key).toBe('ipad');
      expect(error).toBeInstanceOf(DisplayError);
      expect(starts()).toBe(4);
    });

    it('removes a monitor that is still being made, without waiting for it', async () => {
      plan({ display: [{ create: 'silence' }] });
      const displays = backend({ answerMs: 60_000 });
      const creating = displays.create(request()).catch((error: unknown) => error);
      await until(() => expect(got('create')).toHaveLength(1));
      await displays.destroy('ipad');
      expect(await creating).toBeInstanceOf(DisplayError);
      expect(starts()).toBe(1);
    });

    it('kills a helper that will not leave', async () => {
      plan({ display: [{ stubborn: true }] });
      const displays = backend();
      await displays.create(request());
      await displays.dispose();
      expect(log().filter((entry) => alive(entry.pid))).toEqual([]);
      await expect(displays.create(request())).rejects.toThrow('closing');
    });
  });

  describe('status', () => {
    it('is ready when the classes are there', async () => {
      plan({ probe: [{ say: [{ macos: '26.7.3', missing: null, displays: [] }], exit: 0 }] });
      expect((await backend().status()).state).toBe('ready');
    });

    it('is unavailable when they are not', async () => {
      plan({ probe: [{ say: [{ missing: 'CGVirtualDisplay' }], exit: 0 }] });
      expect((await backend().status()).state).toBe('unavailable');
    });

    it('says the app is damaged when the helper cannot run', async () => {
      const status = await new MacDisplayBackend(join(dir, 'nothing-here')).status();
      expect(status).toEqual({ state: 'unavailable', detail: expect.stringContaining('Install the app again') });
    });

    it('reports permissions, and why it could not', async () => {
      plan({
        permissions: [
          { say: [{ screen: true, input: false }], exit: 0 },
          { stderr: 'boom', exit: 7 },
        ],
      });
      expect(await macPermissions(FAKE)).toEqual({ screen: true, input: false });
      await expect(macPermissions(FAKE)).rejects.toThrow('exit 7: boom');
    });

    it('does not wait forever for an answer', async () => {
      plan({ probe: [{ deaf: true }] });
      await expect(askHelper(FAKE, ['probe'], 300)).rejects.toThrow('gave no answer');
    });
  });

  describe('input', () => {
    it('sends every action in order', async () => {
      const input = injector();
      input.moveTo(10.5, 20);
      input.moveBy(-3, 4);
      input.button(LEFT, true);
      input.button(LEFT, false);
      input.wheel(1, 2, false);
      input.wheel(0, -5, true);
      input.key(8, true);
      input.text('né 👩‍💻\n');
      input.touch([{ id: 0, x: 1, y: 1 }]);
      input.pen({ x: 1, y: 2, down: true, pressure: 0.5, tiltX: 10, tiltY: -20, eraser: false, barrel: true });
      input.pen(null);
      await until(() => expect(got()).toHaveLength(10));
      expect(got()).toEqual([
        { op: 'move', x: 10.5, y: 20 },
        { op: 'by', x: -3, y: 4 },
        { op: 'button', button: LEFT, down: true },
        { op: 'button', button: LEFT, down: false },
        { op: 'wheel', x: 1, y: 2 },
        { op: 'zoom', x: 0, y: -5 },
        { op: 'key', key: 8, down: true },
        { op: 'text', text: 'né 👩‍💻\n' },
        { op: 'pen', x: 1, y: 2, down: true, pressure: 0.5, tiltX: 10, tiltY: -20, eraser: false, barrel: true },
        { op: 'penOut' },
      ]);
    });

    it('says what to do when macOS blocks input, and stops saying it once allowed', async () => {
      plan({ input: [{ say: [{ granted: false }], dieOn: 'request' }, { say: [{ granted: true }] }] });
      const input = injector();
      await until(() => expect(input.problem()).toContain('Privacy & Security'));
      input.requestPermission();
      await until(() => expect(input.problem()).toBeNull());
    });

    it('lets go of everything a crashed helper left held', async () => {
      plan({ input: [{ dieOn: 'move' }, {}] });
      const input = injector();
      input.key(55, true);
      input.key(8, true);
      input.key(8, false);
      input.button(RIGHT, true);
      input.moveTo(1, 1);
      await until(() => expect(starts()).toBe(2));
      await until(() => expect(got()).toHaveLength(7));
      expect(got().slice(5)).toEqual([
        { op: 'button', button: RIGHT, down: false },
        { op: 'key', key: 55, down: false },
      ]);
    });

    it('keeps trying and reports a helper that cannot stay up', async () => {
      plan({ input: [{ exit: 1 }] });
      const input = injector();
      await until(() => expect(input.problem()).toContain('keeps closing'));
      input.moveTo(1, 1);
      expect(starts()).toBeGreaterThanOrEqual(3);
    });

    it('replaces a helper that stops reading', async () => {
      plan({ input: [{ deaf: true }, {}] });
      const input = injector();
      await until(() => expect(starts()).toBe(1));
      const now = vi.spyOn(Date, 'now');
      input.text('x'.repeat(1 << 20));
      input.moveTo(1, 1);
      expect(starts()).toBe(1);
      now.mockReturnValue(Date.now() + 60_000);
      input.moveTo(2, 2);
      now.mockRestore();
      await until(() => expect(starts()).toBe(2));
      input.moveTo(3, 3);
      await until(() => expect(got()).toEqual([{ op: 'move', x: 3, y: 3 }]));
    });

    it('closes the input when disposed, so the helper releases and leaves', async () => {
      const input = injector();
      input.key(8, true);
      await until(() => expect(got()).toHaveLength(1));
      input.dispose();
      await until(() => expect(log().at(-1)).toMatchObject({ end: true }));
      expect(starts()).toBe(1);
    });
  });
});
