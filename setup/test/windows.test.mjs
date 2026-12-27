import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeMake, nodeSite, program, run } from './site.mjs';

const root = join(import.meta.dirname, '..', '..');
const script = join(root, 'setup/windows.ps1');
const pwsh = [process.env.PWSH, '/usr/bin/pwsh', '/usr/local/bin/pwsh'].find((path) => path && existsSync(path));
if (!pwsh && process.platform !== 'win32')
  console.log('Skipping the tests of the setup on Windows: set PWSH to the path of PowerShell 7.');
const quoted = (text) => `'${text.replace(/'/g, "''")}'`;
const shell = (text, env = process.env) => {
  const command = Buffer.from(`$ProgressPreference = 'SilentlyContinue'\n${text}`, 'utf16le').toString('base64');
  return run(pwsh, ['-NoProfile', '-NonInteractive', '-EncodedCommand', command], { env });
};

describe('files for Windows', () => {
  it('have line ends and characters that its old programs read correctly', () => {
    const cmd = readFileSync(join(root, 'Set up on Windows.cmd'), 'latin1');
    expect(cmd.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    for (const text of [cmd, readFileSync(script, 'latin1')]) expect(text).toMatch(/^[\t\r\n -~]+$/);
  });
});

/** The script on PowerShell 7, with stand-ins for what only Windows has. */
describe.runIf(pwsh && process.platform !== 'win32')('setup on Windows', () => {
  let folder = '';
  let work = '';
  let site;

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), "xrra O'Neil é "));
    work = join(folder, 'XrraDisplaySetup');
    mkdirSync(join(folder, 'bin'));
    const name = 'node-v24.9.1-win-x64.zip';
    program(join(folder, 'zip/node-v24.9.1-win-x64/node.exe'), `exec '${process.execPath}' "$@"`);
    const [from, to] = [join(folder, 'zip'), join(folder, name)].map(quoted);
    await shell(`[IO.Compression.ZipFile]::CreateFromDirectory(${from}, ${to})`);
    site = await nodeSite(name, join(folder, name));
  });
  afterEach(() => {
    site.close();
    rmSync(folder, { recursive: true });
  });

  const driver = () => join(folder, 'driver');
  const setup = ({ make = fakeMake(folder, 'xrra-display-setup.exe'), system = '', installer = '0' } = {}) =>
    shell(
      `. ${quoted(script)}
      $NodeSite = '${site.url}'
      $Make = ${quoted(make)}
      $Driver = ${quoted(driver())}
      function Get-System {
        $system = @{ Build = 19045; Processor = 'AMD64'; Free = 50GB; SmartAppControl = $false }
        ${system}
        $system
      }
      function Start-Installer($Path) { Write-Host "RUN $Path"; ${installer} }
      Invoke-Setup
      exit $Result`,
      { ...process.env, XDG_DATA_HOME: folder, PATH: `${join(folder, 'bin')}:/usr/bin:/bin`, NODE_OPTIONS: '--bad' },
    );

  it('uses nothing that Windows PowerShell 5.1 does not have', async () => {
    const { text } = await shell(`
      $tokens = $errors = $null
      $tree = [Management.Automation.Language.Parser]::ParseFile(${quoted(script)}, [ref] $tokens, [ref] $errors)
      $errors | ForEach-Object { $_.Message }
      $tree.FindAll({ $args[0].GetType().Name -in 'TernaryExpressionAst', 'PipelineChainAst' }, $true) | ForEach-Object { $_.Extent.Text }
      $tokens | Where-Object { $_.Kind -in 'QuestionQuestion', 'QuestionQuestionEquals', 'QuestionDot', 'QuestionLBracket' } | ForEach-Object { $_.Extent.Text }
      'checked'`);
    expect(text.trim()).toBe('checked');
  }, 30_000);

  it('gets Node.js, makes the installer and runs it, and fetches nothing twice', async () => {
    const first = await setup();
    expect(first.text).toContain('from nodejs.org');
    expect(first.text).toContain('1 of 1: making');
    expect(first.text).toContain(`RUN ${join(work, 'xrra-display-setup.exe')}`);
    expect(first.text).toContain('Done. Xrra Display is installed');
    expect(first.code).toBe(0);
    expect(site.asked).toHaveLength(2);
    expect(existsSync(join(work, 'node.zip'))).toBe(false);

    const second = await setup();
    expect([second.code, second.text]).toEqual([0, expect.not.stringContaining('nodejs.org')]);
    expect(site.asked).toHaveLength(2);
  }, 60_000);

  it('uses the Node.js that is there, unless it is too old', async () => {
    program(join(folder, 'bin/node.exe'), `exec '${process.execPath}' "$@"`);
    const { code, text } = await setup();
    expect([code, text]).toEqual([0, expect.stringContaining('already on this PC')]);
    expect(site.asked).toEqual([]);

    program(join(folder, 'bin/node.exe'), 'echo "SyntaxError: Unexpected token" >&2; exit 1');
    expect(await setup()).toEqual({ code: 0, text: expect.not.stringContaining('SyntaxError') });
    expect(site.asked).toHaveLength(2);
  }, 60_000);

  it('does not use a damaged download', async () => {
    site.damaged = true;
    const { code, text } = await setup();
    expect(code).toBe(1);
    expect(text).toContain('arrived damaged');
    expect(text).toContain(`The details are in ${join(work, 'setup.log')}`);
    expect(text).not.toContain('RUN');
    expect(readdirSync(work)).not.toContain('node');
    expect(readdirSync(work)).not.toContain('node.zip');
  }, 60_000);

  it('says that there is no internet', async () => {
    site.close();
    site.url = 'http://127.0.0.1:1';
    expect(await setup()).toEqual({ code: 1, text: expect.stringContaining('Check the internet connection') });
  }, 60_000);

  it('installs nothing if building fails', async () => {
    const { code, text } = await setup({ make: fakeMake(folder, 'xrra-display-setup.exe', 1) });
    expect([code, text]).toEqual([1, expect.not.stringContaining('RUN')]);
  }, 60_000);

  it.each([
    ['throw (New-Object ComponentModel.Win32Exception 1223)', 'choose Yes'],
    ['2', 'stopped early (code 2)'],
  ])(
    'explains an installer that ends with %s',
    async (installer, reason) => {
      expect(await setup({ installer })).toEqual({ code: 1, text: expect.stringContaining(reason) });
    },
    60_000,
  );

  it.each([
    ['$system.Build = 17763', 'version 1903 or newer'],
    ["$system.Processor = 'x86'", '64-bit'],
    ['$system.SmartAppControl = $true', 'Smart App Control is on'],
    ['$system.Free = 1GB', 'disk is too full'],
  ])(
    'stops early with %s',
    async (system, reason) => {
      expect(await setup({ system })).toEqual({ code: 1, text: expect.stringContaining(reason) });
      expect(site.asked).toEqual([]);
    },
    60_000,
  );

  const copies = 'only show a copy of a screen here';
  it.each([
    ["$system.Processor = 'ARM64'", 'ARM processor'],
    ['$system.Build = 19043', '21H2 or newer'],
  ])(
    'says early that devices can only show a copy with %s, unless there is a driver for it',
    async (system, reason) => {
      const make = fakeMake(folder, 'xrra-display-setup.exe', 1);
      const { text } = await setup({ make, system });
      expect(text).toContain(reason);
      expect(text).toContain(copies);
      expect(text.indexOf(copies)).toBeLessThan(text.indexOf('Node.js'));
      for (const arch of ['arm64', 'x64']) mkdirSync(join(driver(), arch), { recursive: true });
      expect((await setup({ make, system })).text).not.toContain(copies);
    },
    60_000,
  );

  it('says what the installer changes', async () => {
    const { text } = await setup();
    expect(text).toContain('devices on the same network reach it through the Windows firewall');
    expect(text).not.toContain('monitor driver that was built here');
    expect(text).not.toContain(copies);
    mkdirSync(driver());
    writeFileSync(join(driver(), 'install.ps1'), '');
    expect((await setup()).text).toContain('monitor driver that was built here');
  }, 60_000);

  it('explains itself where Windows only runs programs it knows', async () => {
    const { code, text } = await shell(
      `$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'
      & ${quoted(script)}
      exit $LASTEXITCODE`,
      { ...process.env, XDG_DATA_HOME: folder },
    );
    expect(code).toBe(1);
    expect(text).toMatch(/^That did not work\. .*Smart App Control/s);
    expect(text).not.toContain('InvalidOperation');
    expect(existsSync(work)).toBe(false);
  }, 60_000);

  it('does not run twice at once', async () => {
    mkdirSync(work);
    writeFileSync(join(work, 'running'), '');
    const { text } = await shell(
      `$held = [IO.File]::Open(${quoted(join(work, 'running'))}, 'Open', 'ReadWrite', 'None')
      $env:XDG_DATA_HOME = ${quoted(folder)}
      & ${quoted(pwsh)} -NoProfile -File ${quoted(script)}`,
    );
    expect(text).toContain('already running in another window');
  }, 60_000);
});
