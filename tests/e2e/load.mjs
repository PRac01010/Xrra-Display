// Many devices, long days: several monitors at once, sleep, crashes and leaks, with the desktop app on a real X server.
//   node tests/e2e/load.mjs             all but the last part, about 10 minutes
//   node tests/e2e/load.mjs many crash  only these parts of: many calm sleep crash leaks address
// LOAD_SLEEP=5,40 sets the seconds of sleep, LOAD_ROUNDS=8,8 how often a device comes and goes, and turns.
// The last part needs root, because it makes a network of its own.
import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  clockOn,
  contentBrowser,
  fill,
  measure,
  playing,
  playwright,
  Results,
  Stop,
  scrollText,
  sleep,
  startDesktop,
  until,
} from './lib.mjs';

const wanted = process.argv.slice(2);
const parts = {};
// Taking addresses away must not hurt anybody else.
if (wanted.includes('address') && !process.env.LOAD_OWN_NETWORK) {
  const own = ['-nm', process.execPath, ...process.argv.slice(1)];
  process.exit(spawnSync('unshare', own, { stdio: 'inherit', env: { ...process.env, LOAD_OWN_NETWORK: '1' } }).status);
}
const { env, x, monitors, launch } = await startDesktop();

const SIZES = [
  { width: 1194, height: 834, dpr: 2 },
  { width: 1280, height: 800, dpr: 1 },
  { width: 1024, height: 768, dpr: 2 },
  { width: 844, height: 390, dpr: 3 },
  { width: 1112, height: 834, dpr: 2 },
  { width: 412, height: 915, dpr: 2.6 },
];

const logs = [];
const { chromium } = playwright();
let app;
let electron;
let host;
let devices = [];
let content;

const r = new Results(async () => {
  const say = async (name, page) =>
    `      [${name}] ${(await page.innerText('body').catch(String)).replace(/\s+/g, ' ').slice(0, 200)}`;
  return (await Promise.all([say('host', host), ...devices.map((d, i) => say(`device ${i + 1}`, d.page))])).join('\n');
});

async function open() {
  app = await launch();
  electron = app.process();
  electron.stderr.on('data', (d) => logs.push(`app: ${String(d).trim()}`));
  host = await app.firstWindow();
  host.on('console', (m) => logs.push(`host ${m.type()}: ${m.text()}`));
  host.on('pageerror', (e) => logs.push(`host ERROR: ${e.stack ?? e.message}`));
  await host.waitForFunction(() => window.xrraEngine?.relays.some((l) => l.state === 'ready'));
}

/** Every process below this one, the way the system lists them. */
function family(pid) {
  const parent = new Map();
  for (const p of readdirSync('/proc').filter((n) => /^\d+$/.test(n)))
    try {
      parent.set(
        +p,
        +readFileSync(`/proc/${p}/stat`, 'utf8')
          .replace(/^.*\) \S /, '')
          .split(' ')[0],
      );
    } catch {}
  const all = [pid];
  for (const p of all) for (const [child, of] of parent) if (of === p) all.push(child);
  return all;
}
/** Processor time used so far, in seconds. */
const busy = (pids) =>
  pids.reduce((sum, p) => {
    try {
      const f = readFileSync(`/proc/${p}/stat`, 'utf8')
        .replace(/^.*\) /, '')
        .split(' ');
      return sum + (+f[11] + +f[12]) / 100;
    } catch {
      return sum;
    }
  }, 0);

/** Pairs one more device, in a browser process of its own if asked. */
async function add(browser, size) {
  const link = await host.evaluate(() => {
    const e = window.xrraEngine;
    e.openPairing();
    return `${e.platform.addresses[0].url}#debug&k=${e.inviteToken}`;
  });
  const before = monitors().map((m) => m.name);
  const ctx = await browser.newContext({
    viewport: { width: size.width, height: size.height },
    deviceScaleFactor: size.dpr,
    hasTouch: true,
  });
  const page = await ctx.newPage();
  const name = `device ${devices.length + 1}`;
  page.on('console', (m) => logs.push(`${name} ${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => logs.push(`${name} ERROR: ${e.stack ?? e.message}`));
  await page.goto(link);
  await until('a picture', () => playing(page));
  const monitor = await until('its monitor', () => monitors().find((m) => !before.includes(m.name)));
  await until('the full resolution', async () => (await playing(page))?.w === monitor.w);
  const id = await host.evaluate(() => window.xrraEngine.data.devices.at(-1).id);
  const device = { page, monitor, id, clock: null };
  devices.push(device);
  return device;
}

const sessions = () =>
  host.evaluate(() =>
    [...window.xrraEngine.sessions.values()].map((s) => ({
      id: s.key,
      phase: s.phase,
      note: s.note,
      stats: s.deviceStats,
      send: s.sendStats,
    })),
  );

const limit = () => host.evaluate(() => Math.round(window.xrraEngine.pace?.limit ?? 0));
const round = (n) => Math.round(n * 10) / 10;
const check = (ok, what) => {
  if (!ok) throw new Error(what);
};

parts.many = async () => {
  const browser = await chromium.launch({ env });
  content = await contentBrowser(env);
  for (const count of [1, 2, 4, 6])
    await r.step(`${count} at the same time, all with moving text`, async () => {
      while (devices.length < count) {
        const d = await add(browser, SIZES[devices.length]);
        d.clock = await clockOn(content, d.monitor);
        await scrollText(d.clock);
      }
      await sleep(6000);
      const pids = family(electron.pid);
      const [t0, b0] = [Date.now(), busy(pids)];
      const seen = await Promise.all(devices.map((d) => measure(d.page, 6000)));
      const cores = ((busy(pids) - b0) * 1000) / (Date.now() - t0);
      const s = await sessions();
      const most = await limit();
      const worked = await host.evaluate(() => window.xrraEngine.platform.worked());
      check(worked > 0, 'the processor time is not known');
      console.log(`      app: ${cores.toFixed(2)} cores, limit ${most}`);
      for (const [i, m] of seen.entries()) {
        const { send, note, stats } = s.find((q) => q.id === devices[i].id);
        console.log(
          `      ${devices[i].monitor.w}x${devices[i].monitor.h}: ${m.fps.toFixed(1)} fps, delay ${m.p50}/${m.p95} ms, longest gap ${m.gap} ms, encoder ${round(send?.encodeMs)} ms ${note && '(told why)'}`,
        );
        check(stats?.w === devices[i].monitor.w, `device ${i + 1} is blurred: ${stats?.w} pixels wide`);
        check(m.gap < 3000, `device ${i + 1} stood still for ${m.gap} ms`);
        check(m.fps > 12 || /a lot of work/.test(note), `device ${i + 1} is slow and nobody says why`);
      }
      const fps = seen.map((m) => m.fps);
      check(Math.min(...fps) > Math.max(...fps) / 3, `uneven: ${fps.map(round).join(', ')} fps`);
      return `slowest ${Math.min(...fps).toFixed(1)}, fastest ${Math.max(...fps).toFixed(1)} fps`;
    });
  await content.close();
  await browser.close();
  devices = [];
};

parts.calm = async () => {
  const browser = await chromium.launch({ env });
  content = await contentBrowser(env);
  const fps = async () => (await measure(devices[0].page, 3000)).fps;
  let alone = 0;
  await r.step('one screen with moving text', async () => {
    const d = await add(browser, SIZES[0]);
    d.clock = await clockOn(content, d.monitor);
    await scrollText(d.clock);
    await sleep(3000);
    alone = await fps();
    return `${alone.toFixed(1)} fps`;
  });
  await r.step('it is as fast again soon after four were busy', async () => {
    while (devices.length < 4) {
      const d = await add(browser, SIZES[devices.length]);
      d.clock = await clockOn(content, d.monitor);
      await scrollText(d.clock);
    }
    await sleep(12_000);
    const together = await fps();
    // Their clocks have to stop as well, or they would still ask for 60 pictures a second.
    for (const d of devices.slice(1)) await d.clock.goto('about:blank');
    await sleep(3000);
    const after = [];
    for (let i = 0; i < 8; i++) after.push(await fps());
    const list = after.map((f) => f.toFixed(0)).join(', ');
    // Other programs share this machine, so only a screen that stays slow counts.
    check(Math.max(...after) > Math.min(alone / 3, 2 * together + 5), `still slow: ${list} fps`);
    return `together ${together.toFixed(1)}, then ${list} fps`;
  });
  await content.close();
  await browser.close();
  devices = [];
};

/** How far behind the picture is, read from the clock in it. Null while there is none. */
const behind = (page) =>
  page.evaluate(() => {
    const v = document.querySelector('.stage .picture:not(.arriving)');
    const [w, h] = [v?.videoWidth ?? v?.width, v?.videoHeight ?? v?.height];
    if (!w) return null;
    const c = Object.assign(document.createElement('canvas'), { width: 104, height: 1 });
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(v, 0, Math.round(h * 0.75) + 48, w, 1, 0, 0, 104, 1);
    const d = g.getImageData(0, 0, 104, 1).data;
    let t = 0;
    for (let i = 0; i < 24; i++) if (d[((i + 1) * 4 + 2) * 4 + 1] < 128) t |= 1 << i;
    return ((Date.now() & 0xffffff) - t + 0x1000000) % 0x1000000;
  });

/** Waits until every device shows something newer than this call, and says how long that took for each. */
async function allLive(ms = 20_000) {
  const t = Date.now();
  return Promise.all(
    devices.map(async (d, i) => {
      await until(
        `device ${i + 1} to show the present`,
        async () => {
          const late = await behind(d.page);
          if (late === null || late > Math.min(1500, Date.now() - t)) throw new Error(`${late} ms behind`);
          return true;
        },
        ms,
      );
      return Date.now() - t;
    }),
  );
}
const seconds = (list) => `live again after ${list.map((ms) => (ms / 1000).toFixed(1)).join(' and ')} s`;
/** Every monitor where it was, and none too many. */
function inPlace() {
  const now = monitors();
  const want = [first, ...devices.map((d) => d.monitor)];
  const spots = (list) =>
    list
      .map((m) => `${m.w}x${m.h}+${m.x}+${m.y}`)
      .sort()
      .join(' ');
  if (spots(now) !== spots(want)) throw new Error(`monitors moved: ${spots(want)} became ${spots(now)}`);
}
const freeze = (pids, signal) => {
  for (const p of pids)
    try {
      process.kill(p, signal);
    } catch {}
};

const KINDS = ['RTCPeerConnection', 'RTCDataChannel', 'MediaStreamTrack', 'MediaStream', 'WebSocket', 'VideoFrame'];
/** What a page holds on to after a garbage collection. */
async function holds(page) {
  const cdp = await page.context().newCDPSession(page);
  // A stopped track only goes once the stream and the listeners around it are gone.
  for (let i = 0; i < 4; i++) {
    await cdp.send('HeapProfiler.collectGarbage');
    await sleep(300);
  }
  const all = {};
  for (const kind of KINDS) {
    const { result } = await cdp.send('Runtime.evaluate', { expression: `globalThis.${kind}?.prototype` });
    if (!result.objectId) continue;
    const { objects } = await cdp.send('Runtime.queryObjects', { prototypeObjectId: result.objectId });
    const count = await cdp.send('Runtime.callFunctionOn', {
      objectId: objects.objectId,
      functionDeclaration: 'function () { return this.length; }',
      returnByValue: true,
    });
    await cdp.send('Runtime.releaseObject', { objectId: objects.objectId });
    all[kind] = count.result.value;
  }
  await cdp.send('Performance.enable');
  const { metrics } = await cdp.send('Performance.getMetrics');
  const of = (name) => metrics.find((m) => m.name === name).value;
  Object.assign(all, {
    listeners: of('JSEventListeners'),
    nodes: of('Nodes'),
    heapMB: round(of('JSHeapUsedSize') / 1e6),
  });
  await cdp.detach();
  return all;
}
const mainHolds = async () => ({
  ...(await app.evaluate(({ screen, ipcMain, powerMonitor }) => {
    process.getBuiltinModule('v8').setFlagsFromString('--expose-gc');
    process.getBuiltinModule('vm').runInNewContext('gc')();
    const all = {};
    for (const kind of process.getActiveResourcesInfo()) all[kind] = (all[kind] ?? 0) + 1;
    for (const [name, e] of Object.entries({ screen, ipcMain, powerMonitor, process }))
      all[`${name} listeners`] = e.eventNames().reduce((sum, n) => sum + e.listenerCount(n), 0);
    return { ...all, heapMB: Math.round(process.memoryUsage().heapUsed / 1e5) / 10 };
  })),
  monitors: monitors().length,
  // Shared memory counts once per process here, so only growth means something.
  processMB: family(electron.pid).reduce(
    (sum, p) => sum + Math.round(+/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${p}/status`, 'utf8'))?.[1] / 1024 || 0),
    0,
  ),
});
/**
 * How much more than at the first look is fine. Chromium holds on to the last thirty or so streams it captured, with
 * their stopped tracks: over 48 rounds both numbers rose until the 16th and then stayed.
 */
const ROOM = { MediaStream: 50, MediaStreamTrack: 30, nodes: 60, processMB: 300 };
/** Prints what is held, and fails when it has grown. */
const compare =
  (first = new Map()) =>
  (name, all) => {
    const list = Object.entries(all);
    console.log(`      ${name}: ${list.map(([k, v]) => `${k} ${v}`).join(', ')}`);
    const before = first.get(name);
    if (!before) return first.set(name, all);
    for (const [k, v] of list)
      check(v <= (before[k] ?? 0) + (ROOM[k] ?? 3), `${name}: ${k} grew from ${before[k]} to ${v}`);
  };

parts.leaks = async () => {
  const [connects, changes] = (process.env.LOAD_ROUNDS ?? '40,40').split(',').map(Number);
  const browser = await chromium.launch({ env });
  const d = await add(browser, SIZES[2]);
  const [address] = d.page.url().split('#');
  const gone = () => until('its monitor to go', () => monitors().length === 1);
  const shows = (tall) =>
    until(`the picture of a ${tall ? 'tall' : 'wide'} monitor`, async () => {
      const [p, m] = [await playing(d.page), monitors()[1]];
      return m && p?.w === m.w && p.h === m.h && p.h > p.w === tall;
    });
  const leave = async () => {
    await host.evaluate((id) => window.xrraEngine.disconnect(id), d.id);
    await gone();
    await d.page.goto('about:blank');
  };
  await r.step(`${connects} times gone and back`, async () => {
    const look = compare();
    for (let i = 0; i <= connects; i++) {
      await leave();
      if (i === 5 || i === connects) {
        await sleep(2000);
        look('app', await mainHolds());
        look('window', await holds(host));
      }
      await d.page.goto(address);
      await until('a picture', () => playing(d.page));
    }
  });
  await r.step(`${changes} times turned and switched to a copy`, async () => {
    const prefs = (p) => host.evaluate(([id, patch]) => window.xrraEngine.setPrefs(id, patch), [d.id, p]);
    const look = compare();
    for (let i = 0; i <= changes; i++) {
      if (i === 5 || i === changes) {
        await shows(false);
        await sleep(2000);
        look('app', await mainHolds());
        look('window', await holds(host));
        look('device', await holds(d.page));
      }
      if (i % 2) {
        await prefs({ mode: 'mirror' });
        await gone();
        await prefs({ mode: 'extend' });
      } else {
        await d.page.setViewportSize({ width: SIZES[2].height, height: SIZES[2].width });
        await shows(true);
        await d.page.setViewportSize({ width: SIZES[2].width, height: SIZES[2].height });
      }
      await shows(false);
    }
  });
  await browser.close();
  devices = [];
};

let first;
/** Two devices, each in a browser of its own, with a clock on each monitor. */
async function two() {
  [first] = monitors();
  content = await contentBrowser(env);
  const servers = [];
  for (const size of [SIZES[2], SIZES[3]]) {
    const server = await chromium.launchServer({ env });
    servers.push(server);
    const d = await add(await chromium.connect(server.wsEndpoint()), size);
    d.pid = server.process().pid;
    d.clock = await clockOn(content, d.monitor);
  }
  await allLive();
  return async () => {
    await content.close();
    for (const s of servers) await s.close();
    devices = [];
  };
}

parts.sleep = async () => {
  const done = await two();
  for (const s of (process.env.LOAD_SLEEP ?? '5,40,90').split(',').map(Number)) {
    await r.step(`the app frozen for ${s} seconds`, async () => {
      const pids = family(electron.pid);
      freeze(pids, 'SIGSTOP');
      await sleep(s * 1000);
      freeze(pids.reverse(), 'SIGCONT');
      const took = await allLive();
      inPlace();
      return seconds(took);
    });
    await r.step(`one device frozen for ${s} seconds`, async () => {
      const [d] = devices;
      const pids = family(d.pid);
      freeze(pids, 'SIGSTOP');
      await sleep(s * 1000);
      const kept = monitors().length === 3;
      freeze(pids.reverse(), 'SIGCONT');
      if (!kept) {
        await until('the monitor in its old place', () => inPlace() ?? true);
        await fill(d.clock, d.monitor);
      }
      const took = await allLive();
      inPlace();
      return `${seconds(took)}, monitor ${kept ? 'kept' : 'made again'}`;
    });
  }
  await done();
};

parts.crash = async () => {
  const done = await two();
  await r.step('the window closed to the tray and opened again', async () => {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await sleep(3000);
    const hidden = await Promise.all(devices.map((d) => measure(d.page, 2000)));
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show());
    await allLive();
    inPlace();
    const fps = hidden.map((m) => m.fps);
    if (Math.min(...fps) < 2) throw new Error(`only ${fps.join(' and ')} fps while closed`);
    return `${fps.map((f) => f.toFixed(0)).join(' and ')} fps while closed`;
  });
  await r.step('the main display gets smaller and back', async () => {
    const { name, w, h } = first;
    x('xrandr', '--output', name, '--mode', '1280x720');
    await sleep(1500);
    const small = await allLive();
    x('xrandr', '--output', name, '--mode', `${w}x${h}`);
    await sleep(1500);
    const back = await allLive();
    inPlace();
    return `${seconds(small)}, then ${seconds(back)}`;
  });
  await r.step('the graphics process crashes', async () => {
    const gpu = family(electron.pid).filter((p) =>
      readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('--type=gpu-process'),
    );
    freeze(gpu, 'SIGKILL');
    await sleep(1000);
    const took = await allLive();
    inPlace();
    return seconds(took);
  });
  await r.step('the window crashes', async () => {
    const page = family(electron.pid).filter((p) =>
      readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('--type=renderer'),
    );
    freeze(page, 'SIGKILL');
    await sleep(1000);
    const took = await allLive();
    inPlace();
    return seconds(took);
  });
  await r.step('the app is killed and started again', () => restart());
  await done();
};

async function restart(meanwhile = () => {}) {
  freeze(family(electron.pid), 'SIGKILL');
  await sleep(3000);
  meanwhile();
  const t = Date.now();
  await open();
  const ready = Date.now() - t;
  await until('both monitors in their old places', () => inPlace() ?? true, 40_000);
  const placed = Date.now() - t;
  // The system moved the windows to the main display when the monitors vanished.
  for (const d of devices) await fill(d.clock, d.monitor);
  const took = await allLive();
  return `ready after ${ready} ms, monitors back after ${placed} ms, ${seconds(took)}`;
}

/** Another address for the computer, as when a laptop leaves its dock. Only its name still leads to it. */
parts.address = async () => {
  const done = await two();
  await r.step('the computer gets another address', async () => {
    address('10.9.0.77', '10.9.0.2');
    const took = await allLive(40_000);
    inPlace();
    return seconds(took);
  });
  await r.step('the app starts again with yet another address', () => restart(() => address('10.9.0.78', '10.9.0.77')));
  await done();
};

const ip = (...args) => execFileSync('ip', args);
function address(now, before) {
  // Stands in for the multicast answers that the browser of a real device would get. It comes first, because
  // Chromium remembers what a name led to for a minute, or until the network changes.
  writeFileSync('/etc/hosts', `127.0.0.1 localhost\n${now} xrra.local\n`);
  if (before) ip('addr', 'del', `${before}/24`, 'dev', 'wlan0');
  ip('addr', 'add', `${now}/24`, 'dev', 'wlan0');
  ip('route', 'replace', 'default', 'via', '10.9.0.1');
}
if (process.env.LOAD_OWN_NETWORK) {
  const hosts = join(env.XRRA_PROFILE, '../hosts');
  env.no_proxy = env.NO_PROXY = '*';
  writeFileSync(hosts, '');
  execFileSync('mount', ['--bind', hosts, '/etc/hosts']);
  ip('link', 'add', 'wlan0', 'type', 'veth', 'peer', 'name', 'other');
  for (const name of ['lo', 'other', 'wlan0']) ip('link', 'set', name, 'up');
  address('10.9.0.2');
}

try {
  for (const [name, part] of Object.entries(parts)) {
    if (wanted.length ? !wanted.includes(name) : name === 'address') continue;
    console.log(`\n${name}`);
    await open();
    await part();
    await app.close();
  }
} catch (e) {
  if (!(e instanceof Stop)) {
    console.log(await r.context());
    console.log(e);
    r.failed++;
  }
} finally {
  const quiet = /dbus|OpenH264|icc profile|Permissions policy|p2p|aecdump|sctp|User-Initiated/;
  if (r.failed || process.env.E2E_VERBOSE)
    console.log(
      logs
        .filter((l) => !quiet.test(l))
        .slice(-40)
        .join('\n'),
    );
  electron?.kill('SIGKILL');
  r.finish();
  process.exit();
}
