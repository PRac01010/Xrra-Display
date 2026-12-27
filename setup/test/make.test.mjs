import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from './site.mjs';

const script = join(import.meta.dirname, '..', 'make.mjs');

/** With a stand-in for npm, which make.mjs looks for next to the Node.js it runs on. */
describe.runIf(process.platform === 'linux')('making the app', () => {
  let folder = '';
  const node = () => join(folder, 'node');
  const log = () => join(folder, 'setup.log');
  const make = (npm) => {
    const cli = join(folder, 'node_modules/npm/bin/npm-cli.js');
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, npm);
    return run(node(), [script, folder, log()]);
  };

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'xrra make é '));
    try {
      linkSync(process.execPath, node());
    } catch {
      copyFileSync(process.execPath, node());
    }
  });
  afterEach(() => rmSync(folder, { recursive: true }));

  it('says what it does, and where the wait is long', async () => {
    const { code, text } = await make(`
      const { existsSync, mkdirSync, writeFileSync } = require('node:fs');
      const [first, name] = process.argv.slice(2);
      console.log('npm', first, name, existsSync('package.json'), existsSync('node_modules'));
      if (name === 'pack') {
        mkdirSync('apps/desktop/release');
        writeFileSync('apps/desktop/release/Xrra Display 1.AppImage', 'made');
      }`);
    expect(text.split(/\n[.\n]*/).filter(Boolean)).toEqual([
      '  1 of 4: Copying the source',
      '  2 of 4: Downloading the parts it is made of',
      '  3 of 4: Building',
      '  4 of 4: Packing. This downloads more parts and can take several minutes',
    ]);
    expect(code).toBe(0);
    expect(readFileSync(log(), 'utf8').match(/^npm .*/gm)).toEqual([
      'npm ci --include=dev true false',
      'npm run build true false',
      'npm run pack true false',
    ]);
    expect(readFileSync(join(folder, 'xrra-display.AppImage'), 'utf8')).toBe('made');
    expect(existsSync(join(folder, 'build'))).toBe(false);
  }, 30_000);

  it('stops at the first failure and says what to do', async () => {
    const { code, text } = await make("console.error('npm error code ENOTFOUND'); process.exit(1);");
    expect(code).toBe(1);
    expect(text).toContain('Check the internet connection');
    expect(text).toContain(`The details are in ${log()}`);
    expect(text).not.toContain('3 of 4');
    expect(readFileSync(log(), 'utf8')).toContain('npm error code ENOTFOUND');
  }, 30_000);
});
