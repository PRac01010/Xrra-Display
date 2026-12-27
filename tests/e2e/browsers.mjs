// The device page in real Firefox and in WebKitGTK, the closest thing to Safari outside of Apple's devices.
// E2E_FIREFOX is the path to a Firefox binary. WebKitGTK comes from Ubuntu's webkit2gtk-driver, or E2E_WEBKIT is the
// path to its MiniBrowser. WebKitGTK decodes H.264 only with GStreamer's libav plugin and gets still images without.
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { openFirefox, openWebKit } from './drivers.mjs';
import {
  clockOn,
  contentBrowser,
  has,
  lanAddress,
  localEnv,
  playwright,
  Results,
  sleep,
  startDesktop,
  startServer,
  until,
} from './lib.mjs';

const find = (...paths) => paths.find((p) => p && existsSync(p));
const lib = `/usr/lib/${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-linux-gnu`;
const installed = (existsSync(lib) ? readdirSync(lib) : [])
  .filter((d) => d.startsWith('webkit2gtk-4'))
  .map((d) => join(lib, d, 'MiniBrowser'));
const { E2E_FIREFOX, E2E_WEBKIT } = process.env;
const firefox = find(E2E_FIREFOX);
const driver = find('/usr/bin/WebKitWebDriver');
const webkit = driver && has('Xvfb') && find(...(E2E_WEBKIT ? [E2E_WEBKIT] : installed));
if (!firefox) console.log('Skipping Firefox: set E2E_FIREFOX to the path of its binary.');
if (!webkit)
  console.log(
    'Skipping WebKitGTK: install webkit2gtk-driver and xvfb. If its MiniBrowser is somewhere else, set E2E_WEBKIT to it.',
  );
if (!firefox && !webkit) process.exit();

const shots = process.env.E2E_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const port = Number(process.env.E2E_PORT || 18080);
const site = `http://${lanAddress()}:${port}/`;
const IPAD =
  'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const SCREENS = { 'ipad-wide': [1194, 834], ipad: [834, 1194], iphone: [390, 844], 'iphone-wide': [844, 390] };

const logs = [];
let page = null;
const r = new Results(async () => (page ? `      [device] ${(await page.text().catch(String)).slice(0, 300)}` : ''));

/** The time shown by clock.html, read from the picture on the device. Playback counters differ between browsers. */
const readClock = () => {
  const view = document.querySelector('.stage .picture:not(.arriving)');
  const w = view?.videoWidth || view?.width;
  const h = view?.videoHeight || view?.height;
  if (!w) return null;
  const row = Object.assign(document.createElement('canvas'), { width: 104, height: 1 }).getContext('2d');
  row.drawImage(view, 0, Math.round(h * 0.75) + 48, w, 1, 0, 0, 104, 1);
  const now = Date.now() & 0xffffff;
  const { data } = row.getImageData(0, 0, 104, 1);
  const white = (i) => data[(i * 4 + 2) * 4 + 1] > 127;
  let time = 0;
  for (let i = 0; i < 24; i++) if (!white(i + 1)) time |= 1 << i;
  return { w, h, late: !white(0) && white(25) ? now - time : null, kind: view.tagName };
};
const picture = () =>
  until('a picture', async () => {
    const c = await page.evaluate(readClock);
    // An untouched canvas has this size.
    return c && !(c.w === 300 && c.h === 150) && c;
  });
/** Several readings in a row that are fresh, which only a moving picture gives. */
async function moving() {
  await picture();
  const late = [];
  await until('the picture to keep up with the clock', async () => {
    const c = await page.evaluate(readClock);
    const fresh = c?.late !== null && c?.late > -50 && c?.late < 2500;
    if (fresh) late.push(c.late);
    else late.length = 0;
    return late.length >= 6;
  });
  const c = await page.evaluate(readClock);
  return `${c.w}x${c.h} ${c.kind === 'VIDEO' ? 'video' : 'canvas'}, ${Math.min(...late)} to ${Math.max(...late)} ms late`;
}

/** What a person would trip over: text too small to read, buttons too small or out of reach, text cut off. */
const faults = () => {
  const found = [];
  const name = (el) => `${el.tagName.toLowerCase()} "${(el.textContent || el.ariaLabel || '').trim().slice(0, 30)}"`;
  for (const box of document.querySelectorAll('.waiting, .panel, .keybar')) {
    if (box.scrollWidth > box.clientWidth + 1) found.push(`${box.className} scrolls sideways`);
    for (const el of box.querySelectorAll('*')) {
      const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim());
      if (own && parseFloat(getComputedStyle(el).fontSize) < 13) found.push(`${name(el)} has tiny text`);
      if (own && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline')
        found.push(`${name(el)} is cut off`);
    }
    for (const el of box.querySelectorAll('button, select, .choice label, .code input')) {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const b = el.getBoundingClientRect();
      const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      if (!el.contains(top)) found.push(`${name(el)} is out of reach`);
      if (b.height < 36 || b.width < 36) found.push(`${name(el)} is only ${b.width}x${b.height}`);
    }
    box.scrollTop = 0;
  }
  return found;
};
/** Looks at what is on screen now in the shapes of an iPad and an iPhone. */
async function fits(name) {
  const bad = [];
  for (const [shape, [w, h]] of Object.entries(SCREENS)) {
    await page.size(w, h);
    await sleep(150);
    // A screenshot shows the last painted frame, which can be older than the page.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))));
    if (shots) await page.screenshot({ path: join(shots, `${name}-${shape}.png`) });
    bad.push(...(await page.evaluate(faults)).map((f) => `${name} on ${shape}: ${f}`));
  }
  await page.size(...SCREENS['ipad-wide']);
  if (bad.length) throw new Error(bad.join('; '));
}

const { env, work, display, monitors, launch } = await startDesktop();
const app = await launch();
const host = await app.firstWindow();
host.setDefaultTimeout(8000);
host.on('console', (m) => logs.push(`host ${m.type()}: ${m.text()}`));
host.on('pageerror', (e) => logs.push(`host ERROR: ${e.stack ?? e.message}`));
const before = monitors().length;
const mine = () => until('its monitor', () => monitors()[before]);
const link = async () => {
  if (!(await host.locator('svg[data-link]').count())) await host.getByRole('button', { name: 'Add a screen' }).click();
  return host.getAttribute('svg[data-link]', 'data-link');
};
const path = () => host.evaluate(() => [...window.xrraEngine.sessions.values()][0]?.path);
const choose = async (label, wanted) => {
  await page.press('.handle');
  await page.press('.panel .choice label', label);
  await until(`the ${wanted} path`, async () => (await path()) === wanted);
  await page.press('.panel button[aria-label="Close"]');
};
let content = null;
let clock = null;
const showClock = async () => {
  content ??= await contentBrowser(env);
  clock = await clockOn(content, await mine());
};

/** What every browser has to do once it shows the computer's picture. */
async function use(label, kind) {
  await r.step(`${label}: a touch clicks at the right place`, async () => {
    const at = await mine();
    await clock.evaluate(() => {
      window.events.length = 0;
    });
    await page.tap(597, 417);
    const p = await until('the click', async () => {
      const down = (await clock.evaluate(() => window.events)).find(([t]) => t === 'mousedown');
      return down && { x: down[2], y: down[3] };
    });
    if (Math.abs(p.x - at.w / 2) > 3 || Math.abs(p.y - at.h / 2) > 3)
      throw new Error(`${JSON.stringify(p)} on a monitor of ${at.w}x${at.h}`);
  });
  const typed = async (wanted) => {
    let now;
    const same = async () => (now = await clock.evaluate(() => document.querySelector('textarea').value)) === wanted;
    await until('the text', same, 5000).catch(() => {
      throw new Error(`"${now}" instead of "${wanted}"`);
    });
  };
  await r.step(`${label}: typing arrives, from real keys and from the on-screen keyboard`, async () => {
    for (const c of 'hello 123') await page.key(c);
    await typed('hello 123');
    await page.press('.handle');
    await page.press('.panel .tool', 'Keyboard');
    for (const c of 'Grüße €5') await page.key(c);
    await page.key('Backspace');
    await typed('hello 123Grüße €');
    if (kind === 'webkit') await fits('keys');
    await page.press('.keybar button', 'Ctrl');
    await page.key('a');
    await page.key('Backspace');
    await typed('');
    await page.press('.keybar .shut');
  });
  await r.step(`${label}: turning the device turns the monitor`, async () => {
    await page.size(834, 1194);
    // Every pixel, or text would be blurry.
    const whole = (what, right) =>
      until(what, async () => {
        const m = monitors()[before];
        const c = await page.evaluate(readClock);
        return right(m) && c.w === m.w && c.h === m.h && `${m.w}x${m.h}`;
      });
    const tall = await whole('the whole tall monitor', (m) => m.h > m.w);
    await page.size(1194, 834);
    await whole('the whole wide monitor', (m) => m.w > m.h);
    return tall;
  });
  await r.step(`${label}: a reload reconnects without pairing`, async () => {
    await page.reload();
    return moving();
  });
}

async function inFirefox() {
  await r.step(
    'Firefox: starts',
    async () => {
      page = await openFirefox({ binary: firefox, dir: join(work, 'firefox'), env, logs });
      await page.before(() => {
        window.dialled = 0;
        window.WebSocket = class extends WebSocket {
          constructor(...a) {
            super(...a);
            window.dialled++;
          }
        };
      });
      await page.size(...SCREENS['ipad-wide']);
    },
    true,
  );
  await r.step(
    'Firefox: pairs from the link and plays video directly',
    async () => {
      await page.goto(await link());
      await picture();
      await showClock();
      if ((await path()) !== 'direct') throw new Error(`path is ${await path()}`);
      return moving();
    },
    true,
  );
  await r.step('Firefox: a page load connects once', async () => {
    const n = await page.evaluate(() => window.dialled);
    if (n !== 1) throw new Error(`${n} connections`);
  });
  await use('Firefox');
  await r.step('Firefox: a video paused from outside starts again', async () => {
    await page.evaluate(() => document.querySelector('.stage video.picture').pause());
    await until('it to play', () => page.evaluate(() => !document.querySelector('.stage video.picture').paused));
    return moving();
  });
  await r.step('Firefox: Compatible sends the picture through the app', async () => {
    await choose('Compatible', 'relay');
    return moving();
  });
  await r.step('Firefox: works with only what iOS 12 has', async () => {
    await page.before(() => {
      for (const later of ['PointerEvent', 'visualViewport', 'createImageBitmap', 'VideoDecoder', 'ResizeObserver'])
        delete window[later];
    });
    await page.reload();
    const how = await moving();
    await clock.evaluate(() => {
      window.events.length = 0;
    });
    await page.tap(597, 417);
    await until('the click', () => clock.evaluate(() => window.events.some(([t]) => t === 'mousedown')));
    return how;
  });
  await r.step('Firefox: disconnecting takes its monitor away', async () => {
    await page.press('.handle');
    await page.press('.panel .tool', 'Disconnect');
    await until('its monitor to go', () => monitors().length === before);
    await clock.close();
  });
}

/** The hosted page: no app, so a code is typed and both sides compare digits. */
async function byCode() {
  const server = startServer(port);
  await server.ready;
  const { chromium } = playwright();
  const browser = await chromium.launch({
    env: localEnv(),
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
  try {
    const desk = await browser.newPage();
    await desk.goto(`http://localhost:${port}/host`);
    await desk.getByRole('button', { name: 'Choose what to share' }).click();
    const code = await until('the code', async () =>
      (await desk.locator('.address').nth(1).textContent({ timeout: 1000 }))?.trim(),
    );
    await page.goto(site);
    await page.press('.code input');
    for (const c of code.toLowerCase()) await page.key(c);
    await page.press('.code .button');
    await until('digits', () => page.has('.digits'));
    await desk.waitForSelector('.approve .digits');
    const here = await page.evaluate(() => document.querySelector('.digits').getAttribute('aria-label'));
    const there = await desk.locator('.digits').getAttribute('aria-label');
    if (here !== there) throw new Error(`digits differ: ${here} / ${there}`);
    await desk.getByRole('button', { name: 'Allow' }).click();
    const { w, h } = await picture();
    return `${w}x${h}`;
  } finally {
    await browser.close();
    await server.stop();
  }
}

async function inWebKit() {
  await r.step(
    'WebKit: starts',
    async () => {
      const DISPLAY = await display('Xvfb', '-screen', '0', '3400x3400x24');
      page = await openWebKit({
        driver,
        browser: webkit,
        dir: join(work, 'webkit'),
        env: { ...env, DISPLAY, GDK_BACKEND: 'x11', GDK_SCALE: '2' },
        args: [`--user-agent=${IPAD}`],
      });
      await page.size(...SCREENS['ipad-wide']);
    },
    true,
  );
  await r.step(
    'WebKit: compares digits and shows the picture through the app',
    async () => {
      await page.goto(new URL(await link()).origin);
      await until('digits', () => page.has('.digits'));
      await fits('digits');
      const here = await page.evaluate(() => document.querySelector('.digits').getAttribute('aria-label'));
      const there = await host.locator('.approve .digits').getAttribute('aria-label');
      if (here !== there) throw new Error(`digits differ: ${here} / ${there}`);
      await host.getByRole('button', { name: 'Allow' }).click();
      await picture();
      await showClock();
      if ((await path()) !== 'relay') throw new Error(`path is ${await path()}`);
      return moving();
    },
    true,
  );
  await use('WebKit', 'webkit');
  await r.step('WebKit: controls and Home Screen help fit every screen', async () => {
    await page.press('.handle');
    await fits('panel');
    await page.press('.panel .tool', 'Full screen');
    await until('a one-time key', () => page.evaluate(() => location.hash.includes('k=')));
    await fits('home');
    const help = await page.text();
    await page.press('.panel button[aria-label="Close"]');
    // Both have their Close button in the same place.
    await until('the settings again', async () => !(await page.has('.steps')));
    await page.press('.panel button[aria-label="Close"]');
    await until('the panel to go', async () => !(await page.has('.panel')));
    // Safari on an iPad has kept Add to Home Screen behind another button since iPadOS 26.
    if (!help.includes('View More')) throw new Error('the steps are not those for an iPad');
  });
  await r.step('WebKit: disconnecting says so and connecting again works', async () => {
    await page.press('.handle');
    await page.press('.panel .tool', 'Disconnect');
    await until('the end', async () => (await page.text()).includes('Disconnected'));
    await fits('ended');
    await page.press('.button', 'Connect again');
    await picture();
  });
  await r.step('WebKit: a tap keeps the screen on, and disconnecting lets it go dark', async () => {
    const url = new URL(await link());
    url.hostname = 'localhost';
    await page.goto(url.href);
    await picture();
    await page.evaluate(() => {
      window.locks = [];
      // On the prototype, because WebKit may throw the object behind navigator.wakeLock away between two uses.
      const { request } = WakeLock.prototype;
      WakeLock.prototype.request = function (type) {
        return request.call(this, type).then((lock) => {
          window.locks.push(lock);
          return lock;
        });
      };
    });
    const held = () => page.evaluate(() => window.locks.filter((l) => !l.released).length);
    await page.tap(597, 417);
    await until('a lock', held);
    // Time for a second one, which nothing would ever give back.
    await sleep(500);
    if ((await held()) !== 1) throw new Error(`${await held()} locks after one tap`);
    await page.press('.handle');
    await page.press('.panel .tool', 'Disconnect');
    await until('the end', async () => (await page.text()).includes('Disconnected'));
    await until('the lock to go', async () => (await held()) === 0, 3000);
  });
  await r.step('WebKit: the start page fits and offers nothing an iPad cannot do', async () => {
    const server = startServer(port);
    await server.ready;
    try {
      await page.goto(site);
      await until('the code field', () => page.has('.code input'));
      await fits('code');
      if (await page.has('a[href="/host"]')) throw new Error('it offers to share this screen');
    } finally {
      await server.stop();
    }
  });
}

try {
  if (firefox) {
    await inFirefox();
    await r.step('Firefox: typing the code asks both sides to compare digits', byCode);
    await page.close();
    page = null;
  }
  if (webkit) await inWebKit();
} catch (e) {
  r.broke(e);
} finally {
  if (r.failed || process.env.E2E_VERBOSE) console.log(logs.slice(-60).join('\n'));
  else console.log(logs.filter((l) => l.includes('ERROR')).join('\n'));
  await page?.close();
  await content?.close().catch(() => {});
  await Promise.race([app.close().catch(() => {}), sleep(5000)]);
  r.finish();
  // Playwright can keep handles of a killed app open.
  process.exit();
}
