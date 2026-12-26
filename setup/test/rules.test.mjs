import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { advice, isSource, newEnough, npmOf } from '../rules.mjs';

describe('rules of the setup', () => {
  it('knows which Node.js can build the app', () => {
    expect(['18.20.4', '22.11.0', '22.12.0', '24.0.0', '30.1.0'].filter((v) => newEnough(v))).toEqual([
      '22.12.0',
      '24.0.0',
      '30.1.0',
    ]);
    expect(newEnough('22.24.0', 'C:\\Users\\Zoe\\AppData\\Local')).toBe(true);
    expect(newEnough('22.24.0', 'C:\\Users\\Zoë\\AppData\\Local')).toBe(false);
    expect(newEnough('24.15.0', 'C:\\Users\\Zoë\\AppData\\Local')).toBe(true);
  });

  it('finds npm next to this Node.js', () => {
    expect(npmOf(process.execPath)).toContain('npm-cli.js');
    expect(npmOf('/nowhere/bin/node')).toBeUndefined();
  });

  it('copies the source and a driver someone built, but nothing that is made anew', () => {
    const paths = [
      ['', true],
      ['package.json', true],
      ['apps/desktop/src/shell/main.ts', true],
      ['apps/desktop/native/windows/dist', true],
      ['apps/desktop/native/windows/dist/x64/XrraDisplay.inf', true],
      ['apps/desktop/native/macos/dist/xrra-helper', false],
      ['apps/web/dist', false],
      ['node_modules/ws/index.js', false],
      ['apps/desktop/release/old.exe', false],
      ['.git/config', false],
    ];
    expect(paths.map(([path]) => [path, isSource(join(...path.split('/')).replace(/^\.$/, ''))])).toEqual(paths);
  });

  it.each([
    ['npm error code ENOSPC', 'disk is full'],
    ['npm error code SELF_SIGNED_CERT_IN_CHAIN', 'antivirus program or a company network'],
    ['npm error network request to https://registry.npmjs.org failed, reason: getaddrinfo ENOTFOUND', 'internet'],
    ['TypeError: fetch failed', 'internet'],
    ['npm error code EPERM\nnpm error syscall unlink', 'kept a file locked'],
    ['make: *** [dist/xrra-helper] Error 1\nxcrun clang', "Apple's command line tools"],
    ['something else', 'the log says what happened'],
  ])('knows what to do about "%s"', (output, text) => expect(advice(output)).toContain(text));
});
