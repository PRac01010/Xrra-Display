import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const root = fileURLToPath(new URL('../..', import.meta.url));

/** Whether a program is installed. */
export const has = (file) => (process.env.PATH ?? '').split(':').some((dir) => existsSync(join(dir, file)));

/** Playwright from this project if installed, otherwise the one the machine provides. */
export function playwright() {
  const require = createRequire(import.meta.url);
  return require('playwright');
}

/** Keeps this machine's own addresses away from a configured outbound proxy, which cannot reach back in. */
export function localEnv() {
  const list = [process.env.NO_PROXY ?? process.env.no_proxy, 'localhost', '127.0.0.1', ...lanAddresses()]
    .filter(Boolean)
    .join(',');
  return { ...process.env, NODE_OPTIONS: '', NO_PROXY: list, no_proxy: list };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** E2E_SLOW=5 waits five times as long and expects a fifth of the speed, on a machine that is emulated or very busy. */
export const patiently = (ms) => ms * Number(process.env.E2E_SLOW ?? 1);

/** Gives up on an answer that does not come. Many calls to a browser wait forever when it hangs. */
export async function within(what, ms, answer) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer within ${ms / 1000} s: ${what}`)), ms);
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function until(what, fn, ms = 15_000, every = 100) {
  const end = Date.now() + patiently(ms);
  let last;
  while (Date.now() < end) {
    try {
      last = await within(what, Math.max(1, end - Date.now()), fn());
      if (last) return last;
    } catch (e) {
      // The last answer says more than that the time ran out during the next question.
      if (last === undefined || Date.now() < end) last = e;
    }
    await sleep(every);
  }
  throw new Error(
    `Timed out waiting for ${what}. Last: ${last instanceof Error ? last.message : JSON.stringify(last)}`,
  );
}

export const lanAddresses = () =>
  Object.values(networkInterfaces()).flatMap((list) =>
    (list ?? []).filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address),
  );

/** First address other machines could use. Pages loaded from it are not a secure context, like on a tablet. */
export const lanAddress = () => lanAddresses()[0] ?? '127.0.0.1';

export function startServer(port, env = {}) {
  const child = spawn(process.execPath, ['server/dist/main.mjs'], {
    cwd: root,
    env: { ...process.env, NODE_OPTIONS: '', PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => String(d).includes('listening') && resolve());
    child.once('exit', (c) => reject(new Error(`server exited with ${c}`)));
  });
  return {
    ready,
    stop: () => new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r).kill())),
  };
}

export class Stop extends Error {}

export class Results {
  /** `context` describes what was on screen, for a failed step. */
  constructor(context = async () => '') {
    this.context = context;
    this.failed = 0;
    this.count = 0;
  }
  /** `needed` steps stop the run when they fail, since everything after them would only time out. */
  async step(name, fn, needed = false, ms = patiently(120_000)) {
    this.count++;
    const t = Date.now();
    try {
      const note = await within(name, ms, fn());
      console.log(`ok    ${name} (${Date.now() - t} ms)${note ? `  ${note}` : ''}`);
      return true;
    } catch (e) {
      this.failed++;
      console.log(
        `FAIL  ${name} (${Date.now() - t} ms)\n      ${e.message.split('\n').slice(0, 3).join(' ')}\n${await within('the text of the pages', 20_000, this.context()).catch((c) => c.message)}`,
      );
      if (needed) throw new Stop();
      return false;
    }
  }
  /** An error outside of the steps. A test that ends with process.exit() would report success without this. */
  broke(e) {
    if (e instanceof Stop) return;
    this.count++;
    this.failed++;
    console.log(`FAIL  between two steps\n      ${e.stack}`);
  }
  finish() {
    console.log(`${this.count - this.failed}/${this.count} steps passed`);
    process.exitCode = this.failed ? 1 : 0;
  }
}

/** What the device shows, read from its video element. */
export const playing = (page) =>
  page.evaluate(() => {
    const v = document.querySelector('.stage video.picture:not(.arriving)');
    if (!v) return null;
    const q = v.getVideoPlaybackQuality?.();
    return { w: v.videoWidth, h: v.videoHeight, frames: q?.totalVideoFrames ?? 0, time: v.currentTime };
  });

export async function moving(page, ms = 15_000) {
  const first = await until('a picture', () => playing(page), ms);
  return until(
    'the picture to move',
    async () => {
      const now = await playing(page);
      return now && now.frames > first.frames + 5 && now;
    },
    ms,
  );
}

/** The desktop app, and the monitors it changes: those of this Mac or PC, or of an X server of its own. */
export async function startDesktop() {
  const work = mkdtempSync(join(tmpdir(), 'xrra-e2e-'));
  const mac = process.platform === 'darwin';
  const windows = process.platform === 'win32';
  const linux = !mac && !windows;
  const env = {
    ...localEnv(),
    ...(linux && { DISPLAY: process.env.E2E_DISPLAY ?? '' }),
    XRRA_PROFILE: join(work, 'profile'),
    XDG_SESSION_TYPE: 'x11',
    ELECTRON_ENABLE_LOGGING: '1',
  };
  delete env.NODE_OPTIONS;
  delete env.WAYLAND_DISPLAY;
  const children = [];
  let electron;
  // Also after a crash of the test, so no X server or folder is left behind.
  process.on('exit', () => {
    electron?.kill('SIGKILL');
    for (const c of children.reverse()) c.kill();
    // The app may still be writing its last files.
    for (let tries = 5; tries; tries--)
      try {
        return rmSync(work, { recursive: true, force: true, maxRetries: 2 });
      } catch {}
  });
  /** An X server picks a free display number and writes it to descriptor 3. */
  const display = (cmd, ...args) => {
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
  if (linux && !env.DISPLAY) {
    const config = ['-config', join(root, 'tests/e2e/xorg.conf'), '-noreset'];
    env.DISPLAY = await display('Xorg', ...config, '-logfile', join(work, 'xorg.log'));
    children.push(spawn('openbox', [], { env, stdio: 'ignore' }));
  }
  const x = (cmd, ...args) => execFileSync(cmd, args, { env, encoding: 'utf8' });
  const helper = process.env.E2E_APP
    ? join(dirname(process.env.E2E_APP), '../Resources/xrra-helper')
    : join(root, 'apps/desktop/native/macos/dist/xrra-helper');
  /** Places are in points, which a Retina monitor fills with several pixels each. */
  const macMonitors = () =>
    JSON.parse(x(helper, 'probe'))
      .displays.filter((d) => d.active && !d.mirrored)
      .map(({ id, x, y, w, h, pxW, pxH }) => ({ w, h, x, y, pxW, pxH, name: String(id) }));
  /** Everything in pixels. */
  const windowsScreens = () => JSON.parse(x(process.execPath, join(root, 'tests/e2e/windows-screens.mjs')));
  return {
    env,
    work,
    x,
    display,
    pointer: async (app) => {
      if (mac) return app.evaluate(({ screen }) => screen.getCursorScreenPoint());
      if (windows) return windowsScreens().pointer;
      const [, px, py] = /x:(\d+) y:(\d+)/.exec(x('xdotool', 'getmouselocation'));
      return { x: +px, y: +py };
    },
    /** On X11 the active outputs as xrandr lists them. */
    monitors: mac
      ? macMonitors
      : windows
        ? () => windowsScreens().monitors
        : () =>
            [...x('xrandr', '--listactivemonitors').matchAll(/(\d+)\/\d+x(\d+)\/\d+\+(\d+)\+(\d+)\s+(\S+)/g)].map(
              (m) => ({ w: +m[1], h: +m[2], x: +m[3], y: +m[4], pxW: +m[1], pxH: +m[2], name: m[5] }),
            ),
    launch: async () => {
      const app = await playwright()._electron.launch({
        executablePath: process.env.E2E_APP ?? electronPath(),
        args: [
          ...(linux ? ['--no-sandbox', '--disable-gpu'] : []),
          ...(process.env.E2E_APP ? [] : [join(root, 'apps/desktop')]),
        ],
        cwd: root,
        env,
        timeout: patiently(20_000),
      });
      electron = app.process();
      return app;
    },
  };
}

const electronPath = () => createRequire(join(root, 'apps/desktop/package.json'))('electron');
const CLOCK = pathToFileURL(join(root, 'tests/e2e/clock.html')).href;

/**
 * A browser for windows that a person would have open on the monitors. With `E2E_CONTENT=electron` it is a program
 * without menus, for a Mac whose own services are broken: macOS asks Chrome for its menus, Chrome asks macOS for the
 * icons in them, and waits forever.
 */
export const contentBrowser = (env) =>
  process.env.E2E_CONTENT === 'electron'
    ? playwright()._electron.launch({
        executablePath: electronPath(),
        args: [...(process.platform === 'linux' ? ['--no-sandbox'] : []), join(root, 'tests/e2e/window.mjs')],
        env,
        timeout: patiently(30_000),
      })
    : playwright().chromium.launch({
        headless: false,
        env,
        timeout: patiently(30_000),
        args: [
          '--no-sandbox',
          `--app=${CLOCK}`,
          // Its windows are placed in pixels then, whatever the scale of a monitor.
          ...(process.platform === 'win32' ? ['--force-device-scale-factor=1'] : []),
        ],
      });

/** Fills one monitor with a page that shows the time and takes input. */
export async function clockOn(browser, monitor) {
  const ms = patiently(30_000);
  if (process.env.E2E_CONTENT === 'electron') return clockInElectron(browser, monitor, ms);
  const ctx = await within('a new window', ms, browser.newContext({ viewport: null }));
  ctx.setDefaultTimeout(ms);
  const page = await within('a page in the new window', ms, ctx.newPage());
  await page.goto(CLOCK);
  await fill(page, monitor);
  return page;
}

async function clockInElectron(program, monitor, ms) {
  const opened = program.waitForEvent('window', { timeout: ms });
  await program.evaluate(
    async ({ app, BrowserWindow }, { url, x, y, width, height }) => {
      const window = new BrowserWindow({
        ...{ x, y, width, height },
        // Else a Mac only activates the window with the first click when something else, like a question of macOS,
        // came in between.
        acceptFirstMouse: true,
        webPreferences: { backgroundThrottling: false },
      });
      // Not the full screen of macOS, which opens a space of its own.
      if (process.platform === 'darwin') window.setSimpleFullScreen(true);
      else window.setFullScreen(true);
      await window.loadURL(url);
      app.focus({ steal: true });
      window.focus();
    },
    { url: CLOCK, x: monitor.x, y: monitor.y, width: monitor.w, height: monitor.h },
  );
  const page = await opened;
  page.setDefaultTimeout(ms);
  await until('full screen', () => page.evaluate((w) => innerWidth === w, monitor.w));
  return page;
}

/** Moves the window of a page to a monitor and makes it cover all of it. */
export async function fill(page, monitor) {
  const cdp = await page.context().newCDPSession(page);
  const send = (method, params) =>
    within(`${method} ${JSON.stringify(params ?? {})}`, patiently(30_000), cdp.send(method, params));
  const { windowId } = await send('Browser.getWindowForTarget');
  await send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  await send('Browser.setWindowBounds', {
    windowId,
    bounds: { left: monitor.x, top: monitor.y, width: monitor.w, height: monitor.h },
  });
  await send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'fullscreen' } });
  await until('full screen', () => page.evaluate((w) => innerWidth === w, monitor.w));
}

/** Covers the page with moving text, all but the clock. Takes it away again when `on` is false. */
export const scrollText = (page, on = true) =>
  page.evaluate((start) => {
    document.querySelector('#scroll')?.remove();
    if (!start) return;
    const [w, h] = [innerWidth, innerHeight];
    const c = Object.assign(document.createElement('canvas'), { width: w, height: h, id: 'scroll' });
    c.style = 'position:fixed;left:0;top:0;z-index:99';
    const text = Object.assign(document.createElement('canvas'), { width: w, height: h + 600 });
    const g = text.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, w, h + 600);
    g.fillStyle = '#000';
    g.font = '13px sans-serif';
    const word = () => Math.random().toString(36).slice(2, 9);
    for (let y = 12; y < h + 600; y += 15) g.fillText(Array.from({ length: 60 }, word).join(' '), 4, y);
    document.body.append(c);
    let n = 0;
    window.drawn = 0;
    const draw = () => {
      if (!c.isConnected) return;
      window.drawn++;
      c.getContext('2d').drawImage(text, 0, -((n += 9) % 600));
      requestAnimationFrame(draw);
    };
    draw();
  }, on);

/** Frame rate and delay on the device, from the clock it shows. */
export const measure = (page, ms = 6000) =>
  page.evaluate(async (time) => {
    const v = document.querySelector('.stage video.picture:not(.arriving)');
    const c = document.createElement('canvas');
    c.width = 26 * 4;
    c.height = 1;
    const g = c.getContext('2d', { willReadFrequently: true });
    const seen = [];
    const begin = performance.now();
    await new Promise((done) => {
      const end = setTimeout(done, time + 500);
      const frame = () => {
        g.drawImage(v, 0, Math.round(v.videoHeight * 0.75) + 48, v.videoWidth, 1, 0, 0, c.width, 1);
        const now = Date.now() & 0xffffff;
        const d = g.getImageData(0, 0, c.width, 1).data;
        let t = 0;
        for (let i = 0; i < 24; i++) if (d[((i + 1) * 4 + 2) * 4 + 1] < 128) t |= 1 << i;
        seen.push({ at: performance.now(), late: now - t });
        if (performance.now() < begin + time) v.requestVideoFrameCallback(frame);
        else {
          clearTimeout(end);
          done();
        }
      };
      v.requestVideoFrameCallback(frame);
    });
    const late = seen
      .map((s) => s.late)
      .filter((l) => l >= 0 && l < 3000)
      .sort((a, b) => a - b);
    const at = [begin, ...seen.map((s) => s.at), performance.now()];
    return {
      fps: (seen.length * 1000) / (performance.now() - begin),
      p50: late[Math.floor(late.length / 2)],
      p95: late[Math.floor(late.length * 0.95)],
      /** The longest the picture stood still. */
      gap: Math.round(Math.max(...at.slice(1).map((t, i) => t - at[i]))),
      n: late.length,
      all: seen.length,
      rejected: seen
        .map((s) => s.late)
        .filter((l) => l < 0 || l >= 3000)
        .slice(0, 40),
    };
  }, ms);
