import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startPulse } from '../src/displays/windows-pulse.ts';

/** Stands in for koffi and Windows: every call becomes a line in a file. */
const KOFFI = (log: string, handle: number) => `
  const { appendFileSync } = require('node:fs');
  const say = (text) => appendFileSync(${JSON.stringify(log)}, text + '\\n');
  const calls = {
    open: (path) => { say('open ' + path); return ${handle}; },
    close: (handle) => { say('close ' + handle); return 1; },
    send: (handle, _e, _a, _c, block, code, input, size, output, room) => {
      say(['send', handle, block.length, code.toString(16), size, room, Date.now()].join(' '));
      return 0;
    },
  };
  exports.load = () => ({ func: (name) => calls[name] });
`;

describe("the keepalive for Parsec's driver", () => {
  let folder = '';
  let log = '';
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'xrra pulse '));
    log = join(folder, 'log');
    writeFileSync(log, '');
  });
  afterEach(() => rmSync(folder, { recursive: true }));

  const start = (handle: number) => {
    const koffi = join(folder, 'koffi.cjs');
    writeFileSync(koffi, KOFFI(log, handle));
    const prototypes = { open: 'open', close: 'close', send: 'send' };
    return startPulse({ koffi, prototypes, path: 'driver', code: 0x22a00c, input: Buffer.alloc(32), everyMs: 20 });
  };
  const lines = () => readFileSync(log, 'utf8').trim().split('\n');
  const beats = () => lines().filter((line) => line.startsWith('send 7 16 22a00c 32 4 '));

  it('goes on while the app is held up, and ends when told to', async () => {
    const end = await start(7);
    expect(lines()[0]).toBe('open driver');
    expect(beats().length).toBeGreaterThan(0);

    // As when Windows does not return from a call.
    const [from, before] = [Date.now(), beats().length];
    while (Date.now() - from < 500);
    expect(beats().length - before).toBeGreaterThan(8);

    end();
    await expect.poll(() => lines().at(-1)).toBe('close 7');
    const total = beats().length;
    await new Promise((done) => setTimeout(done, 100));
    expect(beats()).toHaveLength(total);
  });

  it('says when it cannot reach the driver', async () => {
    await expect(start(-1)).rejects.toThrow('Opening the display driver failed');
    expect(beats()).toEqual([]);
  });
});
