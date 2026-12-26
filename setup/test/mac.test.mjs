import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeMake, nodeSite, program, run } from './site.mjs';

// Point this at bash 3.2 to test with the one that Macs have.
const bash = process.env.XRRA_BASH ?? 'bash';
const script = join(import.meta.dirname, '..', 'mac.sh');

/** A pretend Mac: the commands that only macOS has write down how they were called. */
describe.skipIf(process.platform === 'win32')('setup on a Mac', () => {
  let folder = '';
  let home = '';
  let apps = '';
  let site;
  const bin = (name, lines) => program(join(folder, 'bin', name), lines);
  const calls = () => (existsSync(join(folder, 'calls')) ? readFileSync(join(folder, 'calls'), 'utf8') : '');
  const noted = (name, then = '') => bin(name, `echo "${name} $*" >>'${folder}/calls'\n${then}`);

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'xrra mac é '));
    home = join(folder, 'Zoë Müller');
    apps = join(folder, 'Applications ü');
    for (const path of [home, apps, join(folder, 'sdk')]) mkdirSync(path);

    bin('uname', 'echo Darwin');
    bin('id', 'echo 501');
    bin('sleep', 'exit 0');
    bin('sw_vers', 'echo 27.3.1');
    bin('sysctl', 'exit 1');
    noted(
      'xcode-select',
      `if [ "$1" = --install ]; then mkdir -p '${folder}/tools/usr/bin/clang'; exit 0; fi
      [ -d '${folder}/tools' ] && echo '${folder}/tools'`,
    );
    bin('xcrun', `[ "$1" != --show-sdk-path ] || echo '${folder}/sdk'`);
    noted('xattr');
    noted('codesign');
    noted('tccutil');
    noted('open');
    bin('ditto', 'cp -R "$1" "$2"');
    bin('pgrep', `[ -e '${folder}/running' ]`);
    noted('pkill', `rm '${folder}/running'`);

    program(join(folder, 'node/node-v24.9.1-darwin-x64/bin/node'), `exec '${process.execPath}' "$@"`);
    const name = 'node-v24.9.1-darwin-x64.tar.gz';
    await run('tar', ['-czf', join(folder, name), '-C', join(folder, 'node'), 'node-v24.9.1-darwin-x64']);
    site = await nodeSite(name, join(folder, name));
  });
  afterEach(() => {
    site.close();
    rmSync(folder, { recursive: true });
  });

  const setup = async (make = fakeMake(folder, 'Xrra Display.app')) => {
    const main = '. "$1"; NODE_SITE="$2" MAKE="$3" APPS="$4"; main';
    const env = { HOME: home, PATH: `${join(folder, 'bin')}:/usr/bin:/bin`, NODE_OPTIONS: '--nonsense' };
    return run(bash, ['-c', main, 'bash', script, site.url, make, apps], { env });
  };
  const installed = () => readdirSync(join(apps, 'Xrra Display.app'));
  const work = () => join(home, 'Library/Caches/XrraDisplaySetup');
  /** An older version, as left by an earlier setup. */
  const older = () => {
    mkdirSync(join(apps, 'Xrra Display.app'));
    writeFileSync(join(apps, 'Xrra Display.app/old'), '');
  };

  it('gets the tools and Node.js, and installs and opens the app', async () => {
    const { code, text } = await setup();
    expect(text).toContain("Apple's command line tools are missing");
    expect(text).toContain('from nodejs.org');
    expect(text).toContain('1 of 1: making');
    expect(text).toMatch(/Done\. .* two permissions/s);
    expect(code).toBe(0);
    expect(installed()).toEqual(['new']);
    expect(readdirSync(apps)).toEqual(['Xrra Display.app']);
    expect(calls()).toContain(`open ${apps}/Xrra Display.app`);
    // Nothing to forget the first time.
    expect(calls()).not.toContain('tccutil');
  });

  it('updates a running app, and fetches nothing twice', async () => {
    await setup();
    site.asked.length = 0;
    rmSync(join(apps, 'Xrra Display.app'), { recursive: true });
    older();
    writeFileSync(join(folder, 'running'), '');
    const { code, text } = await setup();
    expect([code, text]).toEqual([0, expect.stringContaining('Closing the running Xrra Display')]);
    expect(site.asked).toEqual([]);
    expect(installed()).toEqual(['new']);
    expect(readdirSync(apps)).toEqual(['Xrra Display.app']);
    expect(calls()).toContain('tccutil reset ScreenCapture dev.xrra.display');
    expect(calls()).toContain('tccutil reset Accessibility dev.xrra.display');
  });

  it('uses the Node.js that is there', async () => {
    program(join(folder, 'bin/node'), `exec '${process.execPath}' "$@"`);
    const { code, text } = await setup();
    expect([code, text]).toEqual([0, expect.stringContaining('already on this Mac')]);
    expect(site.asked).toEqual([]);
  });

  it('gets its own Node.js if the one that is there is too old', async () => {
    program(join(folder, 'bin/node'), 'echo "SyntaxError: Unexpected token" >&2; exit 1');
    const { code, text } = await setup();
    expect([code, text]).toEqual([0, expect.not.stringContaining('SyntaxError')]);
    expect(site.asked).toHaveLength(2);
  });

  it('does not use a damaged download', async () => {
    site.damaged = true;
    const { code, text } = await setup();
    expect(code).toBe(1);
    expect(text).toContain('arrived damaged');
    expect(text).toContain(`The details are in ${work()}/setup.log`);
    expect(existsSync(join(work(), 'node'))).toBe(false);
    expect(readdirSync(apps)).toEqual([]);
  });

  it('says that there is no internet', async () => {
    site.close();
    site.url = 'http://127.0.0.1:1';
    expect(await setup()).toEqual({ code: 1, text: expect.stringContaining('Check the internet connection') });
  });

  it('keeps the old app if building fails', async () => {
    older();
    const { code } = await setup(fakeMake(folder, 'Xrra Display.app', 1));
    expect(code).toBe(1);
    expect(installed()).toEqual(['old']);
  });

  it('puts the old app back if the new one cannot take its place', async () => {
    older();
    bin('mv', 'case "$1" in *new.app) exit 1 ;; esac\nexec /bin/mv "$@"');
    const { code, text } = await setup();
    expect([code, text]).toEqual([1, expect.stringContaining('Nothing was changed')]);
    expect(installed()).toEqual(['old']);
    expect(readdirSync(apps)).toEqual(['Xrra Display.app']);
  });

  it.each([
    ['sw_vers', 'echo 12.7.6', 'needs macOS 13 or newer. This Mac has 12.7.6'],
    ['df', 'printf "head\\nd 9 9 1000 9%% /\\n"', 'disk is too full'],
  ])('stops early when %s says so', async (name, answer, text) => {
    bin(name, answer);
    expect(await setup()).toEqual({ code: 1, text: expect.stringContaining(text) });
    expect(site.asked).toEqual([]);
  });

  it.each([
    ['id', 'echo 0', 'without sudo'],
    ['uname', 'echo Linux', 'for the Mac'],
  ])('writes nothing when %s says so', async (name, answer, text) => {
    bin(name, answer);
    expect(await setup()).toEqual({ code: 1, text: expect.stringContaining(text) });
    expect(readdirSync(home)).toEqual([]);
  });

  it('says how to remove what an earlier run with sudo left', async () => {
    // Tests may run as root, whom only a folder in place of the file stops.
    mkdirSync(join(work(), 'setup.log'), { recursive: true });
    const { code, text } = await setup();
    expect(code).toBe(1);
    expect(text).toContain(`sudo rm -rf "${work()}"`);
    expect(text).not.toMatch(/directory|command line tools|The details are in/);
    expect(calls()).toBe('');
  });

  it('asks for the licence of Xcode instead of the small tools', async () => {
    mkdirSync(join(folder, 'tools/Toolchains'), { recursive: true });
    bin('xcrun', 'echo "You have not agreed to the Xcode license agreements." >&2; exit 69');
    expect(await setup()).toEqual({ code: 1, text: expect.stringContaining('agree to its licence') });
    expect(calls()).not.toContain('--install');
  });
});
