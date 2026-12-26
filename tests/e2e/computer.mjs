// The computer's side for tests with other browsers: an X server whose monitors only exist in memory,
// and the desktop app on it.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { localEnv, playwright, root, sleep, until } from './lib.mjs';

const { chromium, _electron } = playwright();

export async function startComputer(logs) {
  const work = mkdtempSync(join(tmpdir(), 'xrra-browsers-'));
  const env = { ...localEnv(), XRRA_PROFILE: join(work, 'profile'), XDG_SESSION_TYPE: 'x11' };
  delete env.NODE_OPTIONS;
  delete env.WAYLAND_DISPLAY;
  const children = [];
  let electron;
  // Also after a crash of the test, so no X server or folder is left behind.
  process.on('exit', () => {
    electron?.kill('SIGKILL');
    for (const c of children.reverse()) c.kill();
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  });
  /** An X server picks a free display number and writes it to descriptor 3. */
  const display = async (cmd, args) => {
    const child = spawn(cmd, ['-displayfd', '3', '-nolisten', 'tcp', ...args], {
      env,
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    });
    children.push(child);
    return new Promise((resolve, reject) => {
      child.stdio[3].once('data', (d) => resolve(`:${String(d).trim()}`));
      child.once('error', reject);
      child.once('exit', () => reject(new Error(`${cmd} did not start`)));
    });
  };
  env.DISPLAY = await display('Xorg', [
    '-config',
    join(root, 'tests/e2e/xorg.conf'),
    '-noreset',
    '-logfile',
    join(work, 'xorg.log'),
  ]);
  children.push(spawn('openbox', [], { env, stdio: 'ignore' }));

  const x = (cmd, ...args) => execFileSync(cmd, args, { env, encoding: 'utf8' });
  const app = await _electron.launch({
    executablePath: createRequire(join(root, 'apps/desktop/package.json'))('electron'),
    args: ['--no-sandbox', '--disable-gpu', join(root, 'apps/desktop')],
    cwd: root,
    env,
    timeout: 20_000,
  });
  electron = app.process();
  const host = await app.firstWindow();
  host.setDefaultTimeout(8000);
  host.on('console', (m) => logs.push(`host ${m.type()}: ${m.text()}`));
  host.on('pageerror', (e) => logs.push(`host ERROR: ${e.stack ?? e.message}`));
  let content;

  return {
    env,
    work,
    host,
    display,
    /** Active monitors as xrandr lists them. */
    monitors: () =>
      [...x('xrandr', '--listactivemonitors').matchAll(/(\d+)\/\d+x(\d+)\/\d+\+(\d+)\+(\d+)\s+(\S+)/g)].map((m) => ({
        w: +m[1],
        h: +m[2],
        x: +m[3],
        y: +m[4],
        name: m[5],
      })),
    pointer: () => {
      const [, px, py] = /x:(\d+) y:(\d+)/.exec(x('xdotool', 'getmouselocation'));
      return { x: +px, y: +py };
    },
    /** A window that always moves, with a text field, covering one monitor. */
    async clock(at) {
      const url = pathToFileURL(join(root, 'tests/e2e/clock.html')).href;
      content ??= await chromium.launch({ headless: false, env, args: ['--no-sandbox', `--app=${url}`] });
      const ctx = await content.newContext({ viewport: null });
      const page = await ctx.newPage();
      await page.goto(url);
      const cdp = await ctx.newCDPSession(page);
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      const bounds = (b) => cdp.send('Browser.setWindowBounds', { windowId, bounds: b });
      await bounds({ left: at.x, top: at.y, width: at.w, height: at.h });
      await bounds({ windowState: 'fullscreen' });
      await until('full screen', () => page.evaluate((w) => innerWidth === w, at.w));
      return page;
    },
    async stop() {
      await content?.close().catch(() => {});
      await Promise.race([app.close().catch(() => {}), sleep(5000)]);
      electron.kill('SIGKILL');
    },
  };
}
