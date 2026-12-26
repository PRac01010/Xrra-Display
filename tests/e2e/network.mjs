// The picture on bad Wi-Fi. The device's browser sits behind a link that loses, delays and holds packets.
//   node tests/e2e/network.mjs                 every scenario
//   node tests/e2e/network.mjs loss3 outage4   only these
// NET_OUT=file.json also writes the numbers to a file, WEB_DIR=folder tests another build of the page.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BadLink, missing } from './bad-link.mjs';
import { localEnv, moving, playwright, Results, root, Stop, sleep, until } from './lib.mjs';

const why = missing();
if (why) {
  console.log(`Skipping network.mjs: ${why}.`);
  process.exit(0);
}

const wifi = { delay: 2 };
/** `steady` ones are measured while they last, the others by how fast the picture returns after them. */
const SCENARIOS = {
  perfect: { name: 'a good network', link: {} },
  loss1: { name: '1 % loss', link: { ...wifi, loss: 0.01 } },
  loss3: { name: '3 % loss', link: { ...wifi, loss: 0.03 } },
  loss8: { name: '8 % loss', link: { ...wifi, loss: 0.08 } },
  jitter: { name: '40 ms jitter', link: { ...wifi, jitter: 40 } },
  slow: { name: '8 Mbit/s, 250 ms queue', link: { ...wifi, rate: 8, queue: 250 } },
  holds: { name: 'held 100-150 ms, 3 times a second', link: { ...wifi, hold: [100, 150], every: [250, 420] } },
  noudp: { name: 'UDP blocked', link: { ...wifi, udp: false } },
  noudploss: { name: 'UDP blocked, 3 % loss', link: { ...wifi, udp: false, loss: 0.03 } },
  noudpslow: { name: 'UDP blocked, 8 Mbit/s', link: { ...wifi, udp: false, rate: 8 } },
  outage1: { name: 'gone for 1 s', gone: 1 },
  outage4: { name: 'gone for 4 s', gone: 4 },
  outage15: { name: 'gone for 15 s', gone: 15 },
  address: { name: 'a new address', gone: 1, move: true },
};
const wanted = process.argv.slice(2);
// Any length, for example outage30, also with a direct path that is always blocked: relayed30.
for (const w of wanted) {
  const [, kind, seconds] = /^(outage|relayed)(\d+)$/.exec(w) ?? [];
  if (kind)
    SCENARIOS[w] ??= { name: `gone for ${seconds} s${kind === 'relayed' ? ', UDP blocked' : ''}`, gone: +seconds };
  if (kind === 'relayed') SCENARIOS[w].link = { ...wifi, udp: false };
}
for (const w of wanted) if (!SCENARIOS[w]) throw new Error(`no scenario "${w}": ${Object.keys(SCENARIOS).join(' ')}`);
const chosen = wanted.length ? wanted : Object.keys(SCENARIOS);

const { chromium } = playwright();
const work = mkdtempSync(join(tmpdir(), 'xrra-net-'));
// Small enough for a software encoder on a shared machine, so that the network is what is measured.
const [WIDTH, HEIGHT] = [960, 600];
const port = Number(process.env.E2E_PORT || 18080);

/** The relay of the desktop app, which also carries pictures, but for a host in a browser. */
async function startRelay() {
  const { build } = createRequire(import.meta.url)('esbuild');
  const outfile = join(work, 'relay.mjs');
  await build({
    stdin: {
      contents: `export { Hub } from './packages/core/src/hub/hub.ts';
        export { attachRelay } from './server/src/relay.ts';
        export { createStatic } from './server/src/static.ts';`,
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    outfile,
  });
  const { Hub, attachRelay, createStatic } = await import(pathToFileURL(outfile).href);
  const server = createServer(createStatic(process.env.WEB_DIR || join(root, 'apps/web/dist'), {}));
  const relay = attachRelay(server, new Hub({ media: true }));
  await new Promise((r) => server.listen(port, r));
  return () => {
    server.close();
    server.closeAllConnections();
    return relay.close();
  };
}

/** Runs in the host page before anything else: the shared screen is a page of text with a clock on it. */
function paintScreen([W, H]) {
  const make = (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h });
  const text = make(W, H + 600);
  const g = text.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, W, H + 600);
  g.fillStyle = '#000';
  g.font = '13px sans-serif';
  let seed = 7;
  const word = () => {
    seed = (seed * 48271) % 2147483647;
    return seed.toString(36).slice(-6);
  };
  for (let y = 12; y < H + 600; y += 15) g.fillText(Array.from({ length: 40 }, word).join(' '), 4, y);
  const screen = make(W, H);
  const c = screen.getContext('2d', { willReadFrequently: true });
  let n = 0;
  window.scrolling = true;
  const draw = () => {
    requestAnimationFrame(draw);
    if (!window.scrolling) return;
    c.drawImage(text, 0, -((n += 9) % 600));
    // The time in milliseconds as 24 black and white fields between two fixed ones.
    const now = Date.now() & 0xffffff;
    for (let i = 0; i < 26; i++) {
      c.fillStyle = i === 0 || (i < 25 && (now >> (i - 1)) & 1) ? '#000' : '#fff';
      c.fillRect(Math.round((i * W) / 26), H * 0.75, Math.ceil(W / 26), 96);
    }
  };
  draw();
  /** A piece of the picture as it should look on the device. */
  window.piece = () => Array.from(c.getImageData(100, 100, 320, 200).data.filter((_, i) => i % 4 === 1));
  navigator.mediaDevices.getDisplayMedia = () => Promise.resolve(screen.captureStream());
}

/** Runs in the device page: notes every new picture and how old it is, whatever shows it. */
function watchScreen() {
  const strip = Object.assign(document.createElement('canvas'), { width: 26 * 4, height: 1 });
  const g = strip.getContext('2d', { willReadFrequently: true });
  const piece = Object.assign(document.createElement('canvas'), { width: 320, height: 200 });
  const p = piece.getContext('2d', { willReadFrequently: true });
  window.seen = [];
  window.stages = [];
  let last = -1;
  const shown = () => document.querySelector('.stage .picture:not(.arriving)');
  const look = () => {
    requestAnimationFrame(look);
    const el = shown();
    const stage = el ? (document.querySelector('.pill')?.textContent ?? 'live') : 'none';
    if (window.stages.at(-1)?.[1] !== stage) window.stages.push([Date.now(), stage]);
    const w = el?.videoWidth ?? el?.width;
    const h = el?.videoHeight ?? el?.height;
    if (!w) return;
    g.drawImage(el, 0, Math.round(h * 0.75) + 48, w, 1, 0, 0, strip.width, 1);
    const d = g.getImageData(0, 0, strip.width, 1).data;
    let t = 0;
    for (let i = 0; i < 24; i++) if (d[((i + 1) * 4 + 2) * 4 + 1] < 128) t |= 1 << i;
    if (t === last) return;
    last = t;
    const now = Date.now();
    const late = (now & 0xffffff) - t;
    if (late >= 0 && late < 60_000) window.seen.push([now, late]);
  };
  look();
  /** Mean difference to `want`, 0 to 255. */
  window.compare = (want, width) => {
    const el = shown();
    if (!el) return 255;
    const k = (el.videoWidth ?? el.width) / width;
    p.drawImage(el, 100 * k, 100 * k, 320 * k, 200 * k, 0, 0, 320, 200);
    const d = p.getImageData(0, 0, 320, 200).data;
    let sum = 0;
    for (let i = 0; i < want.length; i++) sum += Math.abs(d[i * 4 + 1] - want[i]);
    return sum / want.length;
  };
}

const at = (list, q) => list[Math.min(list.length - 1, Math.floor(list.length * q))];
/** Longest time without a new picture between `from` and `to`, pictures a second, and their age. */
function summary(seen, from, to) {
  const inside = seen.filter(([t]) => t >= from && t <= to);
  const times = [from, ...inside.map(([t]) => t), to];
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  const late = inside.map(([, l]) => l).sort((a, b) => a - b);
  return {
    fps: +((inside.length * 1000) / (to - from)).toFixed(1),
    freeze: Math.max(...gaps),
    p50: at(late, 0.5) ?? null,
    p95: at(late, 0.95) ?? null,
  };
}

const logs = [];
const r = new Results(async () => logs.slice(-15).join('\n'));
const cable = new BadLink(`xrra-${port}`);
await cable.ready;
const stopRelay = await startRelay();
const args = ['--use-fake-ui-for-media-stream', '--autoplay-policy=user-gesture-required'];
const env = { ...localEnv(), NO_PROXY: '*', no_proxy: '*' };
const desk = await chromium.launch({ env, args });
const tablet = await chromium.launch({
  env,
  args,
  executablePath: cable.wrapper(join(work, 'browser'), chromium.executablePath()),
});
const table = {};

try {
  const watch = (page, name) => {
    page.setDefaultTimeout(20_000);
    page.on('console', (m) => logs.push(`      ${name} ${m.type()}: ${m.text()}`));
    page.on('pageerror', (e) => logs.push(`      ${name} ERROR: ${e.message}`));
    return page;
  };
  const host = watch(await (await desk.newContext({ viewport: { width: 1100, height: 760 } })).newPage(), 'host');
  await host.addInitScript(paintScreen, [WIDTH, HEIGHT]);
  await host.goto(`http://localhost:${port}/host`);
  const pad = await tablet.newContext({ viewport: { width: WIDTH, height: HEIGHT }, hasTouch: true });
  const device = watch(await pad.newPage(), 'device');
  await device.addInitScript(watchScreen);
  const hostStats = () =>
    host.evaluate(async () => {
      const s = [...window.xrraEngine.sessions.values()][0];
      const out = { path: s?.path, phase: s?.phase };
      for (const x of (await s?.current?.pc?.getStats())?.values() ?? [])
        if (x.type === 'outbound-rtp' && x.kind === 'video')
          Object.assign(out, {
            codec: s.sendStats?.codec,
            target: Math.round(x.targetBitrate / 1000),
            limit: x.qualityLimitationReason,
            encoded: x.framesEncoded,
            sent: x.packetsSent,
            again: x.retransmittedPacketsSent,
            keys: x.keyFramesEncoded,
            nack: x.nackCount,
            pli: x.pliCount,
            encodeMs: +((1000 * x.totalEncodeTime) / x.framesEncoded).toFixed(1),
          });
        else if (x.type === 'candidate-pair' && x.nominated)
          Object.assign(out, { bwe: Math.round((x.availableOutgoingBitrate ?? 0) / 1000), received: x.bytesReceived });
      return out;
    });

  await r.step(
    'the device pairs and plays, and only over the bad link',
    async () => {
      await host.getByRole('button', { name: 'Choose what to share' }).click();
      const link = await host.getAttribute('svg[data-link]', 'data-link');
      await device.goto(link.replace('localhost', cable.hostIp));
      await moving(device);
      const ways = cable.ways();
      if (ways.length !== 1) throw new Error(`the device has other ways out: ${ways}`);
      const before = await cable.stats();
      await sleep(2000);
      const after = await cable.stats();
      cable.set({ down: true });
      await sleep(600);
      const frozen = await device.evaluate(() => window.seen.at(-1)[0]);
      await sleep(600);
      if ((await device.evaluate(() => window.seen.at(-1)[0])) !== frozen)
        throw new Error('pictures still arrive while the link is cut');
      cable.set({});
      await moving(device);
      const mbps = ((after.down.bytes - before.down.bytes) * 8) / 2e6;
      return `${mbps.toFixed(1)} Mbit/s across it, nothing while it was cut, ${JSON.stringify(await hostStats())}`;
    },
    true,
  );

  const seen = () => device.evaluate(() => window.seen);
  const scroll = (on) =>
    host.evaluate((v) => {
      window.scrolling = v;
    }, on);
  const connect = async () => {
    const t = Date.now();
    await device.reload();
    await until('a picture', () => device.evaluate(() => window.seen.length > 0), 30_000, 50);
    return Date.now() - t;
  };
  /** From the last movement until text is as good as it gets, in ms. */
  const sharpen = async () => {
    await scroll(false);
    const from = Date.now();
    const want = await host.evaluate(() => window.piece());
    return device.evaluate(
      async ([w, t0, width]) => {
        let since = 0;
        let off = 255;
        while (Date.now() - t0 < 5000) {
          off = window.compare(w, width);
          if (off > 6) since = 0;
          else since ||= Date.now();
          await new Promise((done) => setTimeout(done, 40));
        }
        return {
          sharp: since ? since - t0 : null,
          off: +off.toFixed(1),
          behind: t0 - window.seen.at(-1)[0] + window.seen.at(-1)[1],
        };
      },
      [want, from, WIDTH],
    );
  };

  for (const id of chosen) {
    const s = SCENARIOS[id];
    await r.step(s.name, async () => {
      await scroll(true);
      let row;
      if (!s.gone) {
        cable.set(s.link);
        const first = await connect();
        await sleep(2000);
        const from = Date.now();
        await sleep(8000);
        row = { first, ...summary(await seen(), from, Date.now()) };
        row.host = await hostStats();
        Object.assign(row, await sharpen());
      } else {
        cable.set(s.link ?? wifi);
        await connect();
        await sleep(2500);
        cable.set({ down: true });
        const from = Date.now();
        if (s.move) cable.move('10.77.0.99');
        await sleep(s.gone * 1000);
        cable.set(s.link ?? wifi);
        const back = Date.now();
        // Moving again: a picture painted after the network returned, and then a second of them.
        await until(
          'the picture to return',
          async () => {
            const list = (await seen()).filter(([t, late]) => t > back && t - late > back);
            return list.length > 20;
          },
          40_000,
          50,
        ).catch(() => {});
        await sleep(3000);
        const list = await seen();
        const fresh = list.find(([t, late]) => t > back && t - late > back);
        const stages = (await device.evaluate(() => window.stages)).filter(([t]) => t > from);
        row = {
          back: fresh ? fresh[0] - back : null,
          usable: Math.max(0, (stages.findLast(([, x]) => x === 'live')?.[0] ?? back) - back),
          ...summary(list, from, Date.now()),
          stages: stages.map(([t, x]) => [t - from, x]),
        };
        if (stages.length && stages.at(-1)[1] !== 'live') row.usable = null;
        row.host = await hostStats();
        if (s.move) cable.move('10.77.0.2');
      }
      cable.set({});
      table[id] = row;
      return JSON.stringify(row);
    });
  }
} catch (e) {
  if (!(e instanceof Stop)) throw e;
} finally {
  if (process.env.E2E_VERBOSE) console.log(logs.join('\n'));
  if (process.env.NET_OUT) writeFileSync(process.env.NET_OUT, JSON.stringify(table, null, 2));
  await tablet.close();
  await desk.close();
  await stopRelay();
  await cable.stop();
  rmSync(work, { recursive: true, force: true });
  r.finish();
}
