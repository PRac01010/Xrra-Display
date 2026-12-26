import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Desktop, DisplayManager } from '../src/displays/manager.ts';
import { createWindowsBackends, XrraIddBackend } from '../src/displays/windows.ts';
import { ERROR_ACCESS_DENIED, type Native } from '../src/displays/windows-native.ts';
import { PARSEC, ParsecBackend } from '../src/displays/windows-parsec.ts';
import {
  download,
  type Fetch,
  installParsec,
  installScript,
  PARSEC_INSTALLER,
} from '../src/displays/windows-parsec-setup.ts';

const program = Buffer.from('MZ stands for an installer');
const installer = { ...PARSEC_INSTALLER, sha256: createHash('sha256').update(program).digest('hex') };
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
    expect(new URL(PARSEC_INSTALLER.url)).toMatchObject({ protocol: 'https:', host: 'builds.parsec.app' });
    expect(PARSEC_INSTALLER.sha256).toMatch(/^[0-9a-f]{64}$/);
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
    expect(check(PARSEC_INSTALLER.sha256, "'passed'")).toBe(`exit ${61002 & 255}`);
    rmSync(folder, { recursive: true });
    expect(check(installer.sha256, "'passed'")).toBe(`exit ${61001 & 255}`);
  }, 60_000);
});

/** Only what the setup needs: a driver that appears some time after the installer ran. */
function fakeWindows() {
  const state = { installed: false, starting: 0, codes: [] as number[] };
  const native = {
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
  const start = (options: { system?: typeof system; setup?: () => Promise<void> } = {}) => {
    const { state, native } = fakeWindows();
    const setup = async () => {
      state.installed = true;
      state.starting = 2;
    };
    const parsec = new ParsecBackend({ native: () => native, setup, system, ...options });
    const own = new XrraIddBackend({ resources: '/nowhere', native: () => ({ ...native, open: () => null }) });
    const manager = new DisplayManager([own, parsec], {} as Desktop, () => {});
    return { state, parsec, manager };
  };

  it('is offered when this copy has no driver of its own, and says whose it is', async () => {
    const { manager } = start();
    await manager.check();
    expect(manager.installable).toMatchObject({ state: 'installable' });
    expect(manager.status.detail).toContain('Another company, Parsec');
    expect(manager.status.detail).toContain("downloads it from Parsec's website");
  });

  it('is not offered next to a driver of our own, even one that Windows keeps from this person', async () => {
    const setupParsec = async () => {};
    const open = (): never => {
      throw Object.assign(new Error('Opening the display driver failed'), { code: ERROR_ACCESS_DENIED });
    };
    const native = () => ({ open: (id: Buffer) => (id === PARSEC.INTERFACE ? null : open()) }) as unknown as Native;
    const resources = fileURLToPath(new URL('../native/windows', import.meta.url));
    const manager = new DisplayManager(
      createWindowsBackends({ resources, native, setupParsec }),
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
    const { manager } = start({ setup: () => Promise.reject(new Error('No permission.')) });
    await manager.check();
    await expect(manager.install()).rejects.toThrow('No permission.');
    expect(manager.status.state).toBe('installable');
  });

  it('gives up on a driver that never answers', async () => {
    vi.useFakeTimers();
    try {
      const { parsec } = start({ setup: async () => {} });
      const result = expect(parsec.install()).rejects.toThrow('Restart the computer');
      await vi.advanceTimersByTimeAsync(31_000);
      await result;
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
