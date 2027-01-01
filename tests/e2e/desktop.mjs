// The desktop app on a real X server, Mac or Windows PC: it adds a monitor, streams it to a page on another
// address, and takes input.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import {
  clockOn,
  contentBrowser,
  lanAddresses,
  measure,
  moving,
  patiently,
  playing,
  playwright,
  Results,
  scrollText,
  sleep,
  startDesktop,
  until,
} from './lib.mjs';

const { chromium } = playwright();
const shots = process.env.E2E_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
/** While the processor cannot follow, the picture is smaller. `Relief` tries all pixels after 5 seconds, then after 10. */
const FULL_SIZE_MS = 20_000;
const { env, monitors, pointer, launch } = await startDesktop();

const logs = [];
const pages = new Map();
const r = new Results(async () => {
  const lines = [];
  for (const [page, name] of pages)
    if (!page.isClosed())
      lines.push(`      [${name}] ${(await page.innerText('body').catch(String)).replace(/\s+/g, ' ').slice(0, 300)}`);
  return lines.join('\n');
});
const watch = (page, name) => {
  pages.set(page, name);
  page.setDefaultTimeout(patiently(8000));
  page.on('console', (m) => logs.push(`${name} ${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => logs.push(`${name} ERROR: ${e.stack ?? e.message}`));
  return page;
};
const shot = (page, name) => (shots ? page.screenshot({ path: join(shots, `${name}.png`) }) : undefined);

let app = await launch();
let electron = app.process();
electron.stderr.on('data', (d) => logs.push(`app: ${String(d).trim()}`));
const browser = await chromium.launch({ env });
let content;

try {
  let host = watch(await app.firstWindow(), 'host');
  let link = '';
  let address = '';
  await r.step(
    'the app starts and shows a code for this network',
    async () => {
      await host.waitForSelector('svg[data-link]', { timeout: patiently(15_000) });
      link = await host.getAttribute('svg[data-link]', 'data-link');
      await shot(host, 'app-start');
      address = new URL(link).hostname;
      if (!lanAddresses().includes(address)) throw new Error(`unexpected address ${link}`);
      return link.replace(/k=.*/, 'k=…');
    },
    true,
  );

  const driver = host.locator('.problem', { hasText: 'One step left' });
  if (process.platform === 'win32' && (await driver.count()))
    await r.step(
      'one click sets up the driver for monitors',
      async () => {
        await driver.getByRole('button').click();
        const failed = driver.getByRole('alert');
        const minutes = 60_000;
        await Promise.race([
          driver.waitFor({ state: 'detached', timeout: 12 * minutes }),
          failed.waitFor({ timeout: 12 * minutes }).then(async () => {
            throw new Error(await failed.innerText());
          }),
        ]);
      },
      true,
      13 * 60_000,
    );

  await r.step('it says how far a device got, and what to try when it gets no further', async () => {
    const line = host.locator('.progress [role=status]');
    const says = (text) => until(text, async () => (await line.innerText()).includes(text), 12_000);
    await says('No device has opened the page yet');
    const stuck = watch(await browser.newPage(), 'stuck');
    // Like a VPN or an ad blocker that lets the page through and nothing else.
    await stuck.addInitScript(() => {
      window.WebSocket = class {
        close() {}
      };
    });
    await stuck.goto(link);
    await says('opened the page and is connecting');
    await says('opened the page but did not connect');
    await host.getByRole('heading', { name: 'Reload the page on the device' }).waitFor();
    await stuck.getByText('Is a VPN or an ad blocker on here?').waitFor();
    await shot(host, 'app-stuck');
    await shot(stuck, 'device-stuck');
    await stuck.close();
  });

  const report = async () => {
    await host.getByRole('button', { name: 'Copy report' }).click();
    await host.getByRole('button', { name: 'Copied' }).waitFor();
    return app.evaluate(({ clipboard }) => clipboard.readText());
  };
  await r.step(
    '"Check connection" shows the address and that it answers, and the report keeps secrets out',
    async () => {
      await host.getByRole('button', { name: 'Check connection' }).click();
      const view = host.getByRole('region', { name: 'Check connection' });
      await view.getByText(`${address}, port ${new URL(link).port}`).waitFor();
      await view.getByText('Xrra Display can open its own page there').waitFor();
      await shot(host, 'app-check');
      const text = await report();
      const { network } = JSON.parse(text);
      if (!network.adapters[0].answers || !network.visits.length) throw new Error(JSON.stringify(network));
      const key = await host.evaluate(() => window.xrraEngine.data.key);
      for (const secret of [address, key, link.split('k=')[1], JSON.stringify(hostname())])
        if (text.includes(secret)) throw new Error('the report contains something private');
      await view.getByRole('button', { name: 'Close' }).click();
      // The code from before is no longer good.
      const next = await host.getAttribute('svg[data-link]', 'data-link');
      if (next === link) throw new Error('the same code again');
      link = next;
      // What is known about the device that got stuck still counts.
      const line = host.locator('.progress [role=status]');
      const known = 'opened the page but did not connect';
      await until(known, async () => (await line.innerText()).includes(known), 5000);
    },
  );

  const before = monitors();
  const pad = await browser.newContext({
    viewport: { width: 1194, height: 834 },
    // An iPad's. A slow computer may ask for fewer pixels.
    deviceScaleFactor: Number(process.env.E2E_DPR ?? 2),
    hasTouch: true,
  });
  const device = watch(await pad.newPage(), 'device');
  let mine;
  await r.step(
    'a device gets a monitor of its own',
    async () => {
      const t = Date.now();
      await device.goto(link);
      await until('a picture', () => playing(device));
      const took = Date.now() - t;
      mine = monitors().find((m) => !before.some((b) => b.name === m.name));
      if (!mine) throw new Error(JSON.stringify(monitors()));
      const v = await playing(device);
      const first = Date.now();
      // When the first picture is late, a smaller one comes first. See `FULL_SIZE_AGAIN_MS` in the session.
      await until(
        'the full resolution',
        async () => {
          const { w } = await playing(device);
          // The monitor may have got its size after the picture appeared.
          mine = monitors().find((m) => m.name === mine.name) ?? mine;
          const path = await host.evaluate(() => window.xrraEngine.data.devices[0]?.path);
          if (w !== mine.pxW) throw new Error(`${w} of ${mine.pxW} pixels, ${path}`);
          return true;
        },
        60_000,
      );
      return `${mine.w}x${mine.h} at +${mine.x}+${mine.y} on ${mine.name}, video ${v.w}x${v.h}, ${took} ms from opening the page, all pixels ${Date.now() - first} ms later`;
    },
    true,
  );

  await r.step(
    'a window on that monitor appears on the device',
    async () => {
      content = await contentBrowser(env).catch((e) => e);
      if (content instanceof Error) throw content;
      content.page = await clockOn(content, mine);
      await moving(device);
      await sleep(1500);
      await shot(device, 'app-device');
      await shot(host, 'app-live');
    },
    true,
  );
  const clock = content.page;

  await r.step('the computer knows that the device made it, and how', async () => {
    await host.getByText('shows a picture. The code is ready for the next device.').waitFor();
    await until('the path', () => host.evaluate(() => window.xrraEngine.data.devices[0].path === 'direct'));
    await host.getByRole('button', { name: 'Check connection' }).click();
    await host.getByText('Connected now, direct connection.').waitFor();
    const { devices } = JSON.parse(await report());
    if (devices[0].path !== 'direct' || !devices[0].sent?.codec || devices[0].name)
      throw new Error(JSON.stringify(devices));
    await shot(host, 'app-check-live');
    await host.getByRole('button', { name: 'Close' }).click();
  });

  await r.step('delay and frame rate', async () => {
    const ticks = () => clock.evaluate(() => [performance.now(), window.ticks]);
    const [t0, n0] = await ticks();
    const m = await measure(device);
    const [t1, n1] = await ticks();
    // Computers without a graphics card may not even draw the window ten times a second.
    const drawn = ((n1 - n0) * 1000) / (t1 - t0);
    const stats = await host.evaluate(() => {
      const s = [...window.xrraEngine.sessions.values()][0];
      return { device: s.deviceStats, send: s.sendStats };
    });
    if (process.env.E2E_VERBOSE) console.log(JSON.stringify(m));
    if (m.fps < Math.min(10, drawn / 2) / patiently(1) || m.n < m.all * 0.95 || !(m.p50 < patiently(400)))
      throw new Error(JSON.stringify({ m, drawn, stats }));
    return `${m.fps.toFixed(0)} fps, ${m.p50} ms median, ${m.p95} ms p95 (${m.n}/${m.all} readable), ${JSON.stringify(stats)}`;
  });

  // Where a spot on the monitor is on the device's page.
  const spot = async (ux, uy) => {
    const v = await playing(device);
    const k = Math.min(1194 / v.w, 834 / v.h);
    return { x: (1194 - v.w * k) / 2 + ux * v.w * k, y: (834 - v.h * k) / 2 + uy * v.h * k };
  };
  await r.step('text keeps moving smoothly while it scrolls', async () => {
    await scrollText(clock);
    const shown = () =>
      device.evaluate(() => [
        performance.now(),
        document.querySelector('.stage video.picture').getVideoPlaybackQuality().totalVideoFrames,
      ]);
    const drawn = () => clock.evaluate(() => [performance.now(), window.drawn]);
    const encoded = () =>
      host.evaluate(async () => {
        const [s] = window.xrraEngine.sessions.values();
        const all = [...(await s.current.pc.getStats()).values()];
        const out = all.find((r) => r.type === 'outbound-rtp' && r.kind === 'video');
        const source = all.find((r) => r.type === 'media-source' && r.kind === 'video');
        return [
          ...[performance.now(), out.framesEncoded, source.frames, out.totalEncodeTime * 1000],
          ...[out.frameWidth, out.powerEfficientEncoder],
        ];
      });
    // Time to notice that the processor cannot follow, where that is so.
    const began = Date.now();
    await sleep(patiently(3500));
    const [, , , , , chip] = await encoded();
    const weak = !chip && mine.pxW * mine.pxH > 3e6;
    // The app knows how long a picture takes once it is finished, and that was over three seconds on a busy Mac.
    if (weak)
      await until(
        'more pictures or smaller ones',
        async () => {
          const before = await encoded();
          await sleep(1000);
          const now = await encoded();
          return now[4] <= mine.pxW / 2 || now[1] - before[1] >= 3;
        },
        12_000,
      );
    const ready = Date.now() - began;
    const look = () => Promise.all([shown(), drawn(), encoded()]);
    const first = await look();
    await sleep(3000);
    const last = await look();
    await scrollText(clock, false);
    const rate = (i, k) => ((last[i][k] - first[i][k]) * 1000) / (last[i][0] - first[i][0]);
    const fps = rate(0, 1);
    const frames = last[2][1] - first[2][1];
    const all = `${fps.toFixed(1)} pictures a second. The window drew ${rate(1, 1).toFixed(1)}, the capture had ${rate(2, 2).toFixed(1)}, ${rate(2, 1).toFixed(1)} were encoded in ${((last[2][3] - first[2][3]) / Math.max(1, frames)).toFixed(0)} ms each, ${last[2][4]} wide, measured after ${ready} ms`;
    // Without a graphics chip that encodes, the processor cannot keep up with all pixels of a sharp tablet. On
    // GitHub's machines that was 0.3 to 2.7 before it got help from `Relief`, and mostly 4 to 18 since. How fast those
    // machines are differs from run to run, though. A slow one has to do all it can: half the width, and no breaks.
    const busy = (last[2][3] - first[2][3]) / (last[2][0] - first[2][0]);
    const doesAll = weak && last[2][4] <= mine.pxW / 2 && busy > 0.8;
    if (!doesAll && fps < Math.min(weak ? 3 : 20, rate(1, 1) / 2) / patiently(1)) throw new Error(`only ${all}`);
    await until('all of its pixels', async () => (await playing(device)).w === mine.pxW, FULL_SIZE_MS);
    return all;
  });
  await r.step('a tap clicks at the right place', async () => {
    const p = await spot(0.5, 0.5);
    const active = await clock.evaluate(() => document.hasFocus());
    await device.touchscreen.tap(p.x, p.y);
    const down = await until('the click', () => clock.evaluate(() => window.events.find((e) => e[0] === 'mousedown')));
    const at = await pointer(app);
    const off = Math.hypot(at.x - (mine.x + mine.w / 2), at.y - (mine.y + mine.h / 2));
    if (off > 3 || down[1] !== 0) throw new Error(JSON.stringify({ at, down, mine }));
    return `${off.toFixed(1)} px off, in a window that was ${active ? '' : 'not '}active`;
  });
  await r.step('typing on the device reaches the window', async () => {
    // Real keyboards report Shift by itself, which this helper leaves out.
    for (const ch of 'Hello, World! 123') {
      const shifted = /[A-Z!]/.test(ch);
      if (shifted) await device.keyboard.down('ShiftLeft');
      await device.keyboard.press(ch === '!' ? 'Digit1' : ch);
      if (shifted) await device.keyboard.up('ShiftLeft');
    }
    await until('the text', () =>
      clock.evaluate(() => document.querySelector('textarea').value === 'Hello, World! 123'),
    );
    await device.keyboard.press('ControlOrMeta+a');
    // Faster than any person, Backspace overtakes this in Chrome on a Mac.
    await sleep(100);
    await device.keyboard.press('Backspace');
    await until('an empty field', () => clock.evaluate(() => document.querySelector('textarea').value === ''));
  });
  await r.step('text from an on-screen keyboard arrives, accents and all', async () => {
    await device.evaluate(() => {
      const f = document.querySelector('.field');
      f.focus();
      f.value += 'Grüße, señor €5';
      f.dispatchEvent(new InputEvent('input'));
    });
    const want = 'Grüße, señor €5';
    await until(
      'the text',
      async () => {
        const got = await clock.evaluate(() => document.querySelector('textarea').value);
        if (got !== want) throw new Error(got);
        return true;
      },
      5000,
    );
  });
  await r.step('an on-screen keyboard leaves the spot you type into visible', async () => {
    // Stands in for a keyboard over the lower part of the page, the way browsers report one.
    const raise = (px) =>
      device.evaluate((h) => {
        Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => innerHeight - h });
        visualViewport.dispatchEvent(new Event('resize'));
      }, px);
    const height = 380;
    const free = 834 - height;
    const low = await spot(0.5, 0.9);
    await device.touchscreen.tap(low.x, low.y);
    await device.locator('.handle').click();
    await device.getByRole('button', { name: 'Keyboard', exact: true }).click();
    await raise(height);
    const lift = await until('the picture to move up', () =>
      device.evaluate(() => -new DOMMatrix(getComputedStyle(document.querySelector('.stage')).transform).f),
    );
    if (low.y - lift > free - 44) throw new Error(`the spot is still at ${low.y - lift} of ${free}`);
    const bar = await device.locator('.keybar').boundingBox();
    if (Math.abs(bar.y + bar.height - free) > 1) throw new Error(`the keys are at ${JSON.stringify(bar)}`);
    await shot(device, 'device-keyboard');
    // What is under the finger now is what gets clicked.
    await clock.evaluate(() => {
      window.events.length = 0;
    });
    await device.touchscreen.tap(low.x, low.y - lift);
    // Where it was on the desktop: a Mac keeps a bar above the page on a full screen, and for a finger Chrome on
    // Windows leaves the place of the window out of `screenX`.
    await until('the tap', () =>
      clock.evaluate(() => {
        const e = window.events.find(([type]) => type === 'pointerdown');
        return e && [screenX + e[2], screenY + outerHeight - innerHeight + e[3]];
      }),
    )
      .then((at) => {
        const [x, y] = [at[0] - mine.x, at[1] - mine.y];
        if (Math.hypot(x - mine.w * 0.5, y - mine.h * 0.9) > 3) throw new Error(`it landed at ${x}, ${y}`);
      })
      .finally(async () => {
        await raise(0);
        await device.evaluate(() => document.activeElement.blur());
        await device.getByRole('button', { name: 'Hide special keys' }).click();
      });
    return `moved up ${lift.toFixed(0)} px`;
  });
  await r.step('one finger scrolls and a held finger right-clicks', async () => {
    const cdp = await pad.newCDPSession(device);
    const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
    const a = await spot(0.5, 0.6);
    await clock.evaluate(() => {
      window.events.length = 0;
    });
    await touch('touchStart', [{ x: a.x, y: a.y }]);
    for (let i = 1; i <= 12; i++) {
      await touch('touchMove', [{ x: a.x, y: a.y - i * 14 }]);
      await sleep(16);
    }
    await touch('touchEnd', []);
    // Windows gets the finger itself, the others what a wheel would do.
    const [kind, name] = process.platform === 'win32' ? ['touchmove', 'finger'] : ['wheel', 'wheel'];
    const steps = await until('scrolling', () =>
      clock.evaluate((k) => window.events.filter((e) => e[0] === k).length, kind),
    );
    const wrong = await clock.evaluate(() => window.events.some((e) => e[0] === 'mousedown'));
    if (wrong) throw new Error('it clicked as well');
    await sleep(800);
    await touch('touchStart', [{ x: a.x, y: a.y }]);
    await sleep(800);
    await touch('touchEnd', []);
    await until('a right click', () => clock.evaluate(() => window.events.some((e) => e[0] === 'contextmenu')));
    await clock.keyboard.press('Escape');
    return `${steps} ${name} steps`;
  });
  await r.step('a better quality takes effect without reconnecting', async () => {
    const id = await host.evaluate(() => [...window.xrraEngine.sessions.keys()][0]);
    const quality = (q) => host.evaluate(([i, v]) => window.xrraEngine.setPrefs(i, { quality: v }), [id, q]);
    const target = () =>
      host.evaluate(async (i) => {
        const link = window.xrraEngine.sessions.get(i).current;
        for (const s of (await link.pc.getStats()).values())
          if (s.type === 'outbound-rtp' && s.kind === 'video') return { gen: link.gen, mbps: s.targetBitrate / 1e6 };
      }, id);
    await quality('data-saver');
    await device.reload();
    await moving(device);
    await sleep(1500);
    const before = await target();
    await quality('sharp');
    const after = await until('a higher bitrate', async () => {
      const t = await target();
      // A still picture tells little about the network, so the estimate stays modest. The old limit was 4.
      return t.mbps > 4.4 && t;
    });
    await quality('balanced');
    if (before.mbps > 4.1 || before.gen !== after.gen) throw new Error(JSON.stringify({ before, after }));
    return `${before.mbps.toFixed(1)} to ${after.mbps.toFixed(1)} Mbit/s`;
  });
  await r.step('a first picture that came late costs sharpness only for a while', async () => {
    const id = await host.evaluate(() => [...window.xrraEngine.sessions.keys()][0]);
    const connect = (link) => host.evaluate(([i, l]) => window.xrraEngine.setPrefs(i, { link: l }), [id, link]);
    const state = () =>
      host.evaluate((i) => {
        const s = window.xrraEngine.sessions.get(i);
        return { gen: s.current?.gen, ready: s.proven, most: s.current?.quality.maxPixels };
      }, id);
    // Without the relay, which would show the picture for half a minute first.
    await connect('rtc');
    const { gen } = await state();
    await host.evaluate((i) => {
      const s = window.xrraEngine.sessions.get(i);
      s.proven = false;
      s.receive({ t: 'trouble', gen: s.current.gen, why: 'no-frames' }, null);
    }, id);
    await until('a smaller picture', async () => {
      const now = await state();
      return now.ready && now.gen !== gen && now.most < 3e6;
    });
    await moving(device);
    const small = (await playing(device)).w;
    let gone = 0;
    const t = Date.now();
    await until(
      'all pixels again',
      async () => {
        if (!(await playing(device))) gone++;
        const now = await state();
        return now.ready && now.most > 3e6;
      },
      60_000,
    );
    await until('all of its pixels', async () => (await playing(device)).w === mine.pxW, FULL_SIZE_MS);
    await connect('auto');
    if (gone) throw new Error(`the picture was gone ${gone} times meanwhile`);
    return `${small} wide, and ${mine.pxW} again after ${Date.now() - t} ms`;
  });
  await r.step('turning the device turns the monitor', async () => {
    const t = Date.now();
    await device.setViewportSize({ width: 834, height: 1194 });
    await until(
      'a portrait picture',
      async () => {
        const v = await playing(device);
        return v && v.h > v.w;
      },
      12_000,
    );
    const took = Date.now() - t;
    const now = monitors().find((m) => m.name === mine.name);
    if (!now || now.h <= now.w) throw new Error(JSON.stringify(monitors()));
    await until('all of its pixels', async () => (await playing(device)).w === now.pxW, FULL_SIZE_MS);
    await device.setViewportSize({ width: 1194, height: 834 });
    await until('a landscape picture', async () => (await playing(device))?.w > (await playing(device))?.h, 12_000);
    return `${now.w}x${now.h} after ${took} ms`;
  });
  await r.step('switching to a copy removes the monitor, and back', async () => {
    const set = (mode) =>
      host.evaluate((m) => window.xrraEngine.setPrefs(window.xrraEngine.data.devices[0].id, { mode: m }), mode);
    await set('mirror');
    await until('the monitor to go', () => monitors().length === before.length, 8000);
    await moving(device).catch(() => {});
    if (!(await playing(device))) throw new Error('no picture');
    await set('extend');
    await until('the monitor to return', () => monitors().length === before.length + 1, 8000);
  });
  if (process.platform === 'win32')
    await r.step('the picture comes back after the driver of the monitor crashed', async () => {
      const ours = () => monitors().find((m) => !before.some((b) => b.name === m.name))?.name;
      const old = ours();
      const users = execFileSync('tasklist', ['/m', 'mm.dll', '/fo', 'csv', '/nh'], { encoding: 'utf8' });
      const ids = [...users.matchAll(/"WUDFHost\.exe","(\d+)"/g)].map(([, id]) => id);
      if (!ids.length) throw new Error(`Parsec's driver does not run: ${users}`);
      for (const id of ids) execFileSync('taskkill', ['/f', '/pid', id]);
      await until('another monitor', () => ours() && ours() !== old, 20_000);
      await until(
        'its picture',
        () =>
          host.evaluate(() => {
            const [s] = window.xrraEngine.sessions.values();
            return s?.phase === 'live' && s.screen?.mode === 'extend';
          }),
        20_000,
      );
      await until('the device to show it', () => playing(device), 12_000);
    });
  await r.step('without a direct connection the picture goes through the app', async () => {
    await device.evaluate(() => {});
    await host.evaluate(() => window.xrraEngine.setPrefs(window.xrraEngine.data.devices[0].id, { link: 'relay' }));
    const kind = await until('the other connection', () =>
      device.evaluate(() => {
        const c = document.querySelector('.stage canvas.picture');
        return c && c.width > 300 && `${c.width}x${c.height}`;
      }),
    );
    await sleep(2500);
    await shot(device, 'app-relay');
    const s = await host.evaluate(() => [...window.xrraEngine.sessions.values()][0].deviceStats);
    await host.evaluate(() => window.xrraEngine.setPrefs(window.xrraEngine.data.devices[0].id, { link: 'auto' }));
    await until('the direct connection again', () => playing(device), 12_000);
    return `${kind}, ${s.fps} fps ${s.codec}`;
  });
  await r.step('a device set to Direct only finds the way out where that is blocked', async () => {
    const link = (link) =>
      host.evaluate((l) => window.xrraEngine.setPrefs(window.xrraEngine.data.devices[0].id, { link: l }), link);
    await device.addInitScript(() => {
      if (sessionStorage.getItem('blocked')) delete window.RTCPeerConnection;
    });
    await device.evaluate(() => sessionStorage.setItem('blocked', '1'));
    await link('rtc');
    await device.reload();
    const way = device.getByRole('button', { name: 'Use Automatic' });
    await way.waitFor();
    await shot(device, 'app-direct-only');
    await way.click();
    await device.waitForSelector('.stage canvas.picture');
    await until('the setting', () => host.evaluate(() => window.xrraEngine.data.devices[0].prefs.link === 'auto'));
    await device.evaluate(() => sessionStorage.removeItem('blocked'));
    await device.reload();
    await moving(device);
  });
  await r.step('the licences of what the app contains can be read in it', async () => {
    await host.getByRole('button', { name: 'Settings' }).click();
    const row = host.locator('.settings-page .row', { hasText: 'Licences' });
    await row.getByRole('button', { name: 'Show' }).click();
    await host.locator('.licences', { hasText: 'SIL OPEN FONT LICENSE' }).waitFor();
    await shot(host, 'app-licences');
    await row.getByRole('button', { name: 'Hide' }).click();
    await host.getByRole('button', { name: 'Settings' }).click();
  });
  await r.step('a second device gets a second monitor at the same time', async () => {
    if (!(await host.locator('svg[data-link]').count()))
      await host.getByRole('button', { name: 'Add a screen' }).click();
    const next = await until('a new code', () => host.getAttribute('svg[data-link]', 'data-link'));
    const phone = await browser.newContext({
      viewport: { width: 844, height: 390 },
      deviceScaleFactor: 3,
      hasTouch: true,
    });
    const page = watch(await phone.newPage(), 'phone');
    await page.goto(next);
    await until('a picture', () => playing(page));
    const all = monitors();
    await shot(host, 'app-two');
    if (all.length !== before.length + 2) throw new Error(JSON.stringify(all));
    await page.close();
    return all.map((m) => `${m.w}x${m.h}+${m.x}+${m.y}`).join(' ');
  });
  await r.step('quitting tells the device and takes the monitors away', async () => {
    const gone = new Promise((done) => electron.once('exit', done));
    await app.evaluate(({ app }) => app.quit()).catch(() => {});
    await Promise.race([gone, sleep(patiently(8000)).then(() => Promise.reject(new Error('still running')))]);
    await device.getByRole('heading', { name: /Waiting for/ }).waitFor();
    const left = monitors();
    if (left.length !== before.length) throw new Error(JSON.stringify(left));
  });
  await r.step('starting it again brings the device back by itself', async () => {
    app = await launch();
    electron = app.process();
    host = watch(await app.firstWindow(), 'host again');
    await moving(device, 15_000);
    if (monitors().length !== before.length + 1) throw new Error(JSON.stringify(monitors()));
  });
  await r.step('a computer that was set up anew is a stranger until the person pairs with it', async () => {
    await app.evaluate(({ app }) => app.quit()).catch(() => {});
    await until('the end of the app', () => electron.exitCode !== null);
    rmSync(join(env.XRRA_PROFILE, 'devices.json'));
    app = await launch();
    electron = app.process();
    host = watch(await app.firstWindow(), 'host anew');
    await device
      .getByRole('heading', { name: /Another computer answers instead of/ })
      .waitFor({ timeout: patiently(20_000) });
    await shot(device, 'app-other');
    if (await host.locator('.approve').count()) throw new Error('the device asked to be let in by itself');
    await device.getByRole('button', { name: 'Pair with it' }).click();
    const digits = (page) => page.locator('.digits').getAttribute('aria-label');
    const [a, b] = [await digits(device), await digits(host)];
    if (a !== b) throw new Error(`digits differ: ${a} / ${b}`);
    await host.getByRole('button', { name: 'Allow' }).click();
    await moving(device);
    await device.reload();
    await moving(device);
  });
  await r.step('removing a device takes its monitor away and forgets where that was', async () => {
    const places = () => Object.keys(JSON.parse(readFileSync(join(env.XRRA_PROFILE, 'places.json'), 'utf8')));
    const id = await host.evaluate(() => window.xrraEngine.data.devices[0].id);
    await until('its place', () => places().includes(id));
    await host.evaluate((id) => window.xrraEngine.remove(id), id);
    await until('the monitor to go', () => monitors().length === before.length, 8000);
    // Places are written a moment after the last change of the monitors.
    await sleep(800);
    if (places().includes(id)) throw new Error('its place is still on the disk');
  });
  // Windows does this when the person signs out while the app still takes the monitors away.
  await r.step('a window that the system closes does not break the app', async () => {
    await app.evaluate(({ BrowserWindow }) => {
      // With a listener, Electron does not hold up the app with its error window.
      process.on('uncaughtException', (error) => {
        globalThis.broke ??= error.message;
      });
      for (const window of BrowserWindow.getAllWindows()) window.destroy();
    });
    // The app looks after its window every three seconds.
    await sleep(3500);
    const broke = await app.evaluate(() => globalThis.broke);
    if (broke) throw new Error(broke);
    const [window] = await Promise.all([app.waitForEvent('window'), app.evaluate(({ app }) => app.emit('activate'))]);
    await window.getByRole('heading', { name: 'Xrra Display' }).waitFor();
  });
} catch (e) {
  r.broke(e);
} finally {
  const quiet = /dbus|OpenH264|icc profile|Permissions policy|p2p|aecdump/;
  if (r.failed || process.env.E2E_VERBOSE)
    console.log(
      logs
        .filter((l) => !quiet.test(l))
        .slice(-40)
        .join('\n'),
    );
  else console.log(logs.filter((l) => l.includes('ERROR')).join('\n'));
  await content?.close?.().catch(() => {});
  await browser.close();
  await Promise.race([app.close().catch(() => {}), sleep(5000)]);
  electron?.kill('SIGKILL');
  r.finish();
  // Playwright can keep handles of a killed app open.
  process.exit();
}
