// The picture on bad Wi-Fi. The device's browser sits behind a link that loses, delays and holds packets.
//   node tests/e2e/network.mjs                 every scenario
//   node tests/e2e/network.mjs loss3 outage20  only these, with any numbers
// NET_OUT=file.json also writes the numbers to a file, WEB_DIR=folder tests another build of the page, and
// NET_SIZE=2388x1668 another size of the picture.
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

/**
 * What `loss3` or `tcp-outage15` means. With `tcp-` no UDP passes, so the picture has to take the relay.
 * The limits hold on a busy machine without a graphics card. They are there to notice a step back.
 */
function scenario(id) {
  const [, tcp, kind, digits] = /^(tcp-?)?([a-z]*)(\d*)$/.exec(id) ?? [];
  const n = Number(digits);
  const kinds = {
    '': ['a good network', {}],
    good: ['a good network', {}],
    loss: [`${n} % loss`, { loss: n / 100 }],
    jitter: [`${n} ms jitter`, { jitter: n }],
    slow: [`${n} Mbit/s, 250 ms queue`, { rate: n }],
    holds: ['held 100-150 ms, 3 times a second', { hold: [100, 150], every: [250, 420] }],
    outage: [`gone for ${n} s`, {}, n],
    address: ['a new address after 1 s', {}, 1],
    cut: ['only the direct path breaks', {}, 0],
    typing: [`typing at ${n} Mbit/s`, { rate: n }],
  };
  if (!kinds[kind]) throw new Error(`"${id}" is none of ${ALL.join(' ')}, also with other numbers`);
  const [name, link, gone] = kinds[kind];
  // From 4 % loss and below 5 Mbit/s the browser's own estimate gives up, and so far nothing helps. Only reported.
  const hopeless = (kind === 'loss' && n > 3) || (kind === 'slow' && n < 5);
  const limits = {
    outage: { back: 2000, usable: 2500 },
    address: { back: 2000, usable: 2500 },
    // It takes the device 3 to 4 seconds to be sure, and the direct path gets 2 more.
    cut: { back: 8000, usable: 8500 },
    typing: { late: 300, resized: 0 },
  }[kind] ?? { first: 4000, ...(!hopeless && { fps: tcp ? 8 : 25, freeze: 500, sharp: 2000 }) };
  return {
    name: tcp ? `UDP blocked, ${name}` : name,
    link: { delay: 2, ...link, udp: !tcp },
    gone,
    limits,
    kind,
  };
}
const ALL = (
  'good loss1 loss3 loss8 jitter40 slow8 holds outage1 outage4 outage15 address cut ' +
  'tcp tcp-loss3 tcp-slow8 tcp-holds tcp-typing8 tcp-outage4 tcp-outage15'
).split(' ');
const chosen = process.argv.length > 2 ? process.argv.slice(2) : ALL;
const scenarios = chosen.map(scenario);

const { chromium } = playwright();
const work = mkdtempSync(join(tmpdir(), 'xrra-net-'));
// Small enough for a software encoder on a shared machine, so that the network is what is measured.
const [WIDTH, HEIGHT] = (process.env.NET_SIZE ?? '960x600').split('x').map(Number);
/** Mean difference to the original, 0 to 255, at which nobody sees one. Text scrolled by one step is at 80. */
const SHARP = 6;
const LETTERS = 20;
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
    window.drawnAt = Date.now();
    c.drawImage(text, 0, -((n += 9) % 600));
    // The time in milliseconds as 24 black and white fields between two fixed ones.
    const now = Date.now() & 0xffffff;
    for (let i = 0; i < 26; i++) {
      c.fillStyle = i === 0 || (i < 25 && (now >> (i - 1)) & 1) ? '#000' : '#fff';
      c.fillRect(Math.round((i * W) / 26), H * 0.75, Math.ceil(W / 26), 96);
    }
  };
  draw();
  /** Someone writes at a normal speed and then thinks, while the cursor blinks. Letters are black boxes. */
  window.type = (letters) => {
    const box = (i, on = true) => {
      c.fillStyle = on ? '#000' : '#fff';
      c.fillRect(100 + i * 12, 40, 8, 14);
    };
    c.fillStyle = '#fff';
    c.fillRect(90, 32, letters * 12 + 20, 32);
    window.typed = [];
    const letter = setInterval(() => {
      window.typed.push(Date.now());
      box(window.typed.length - 1);
      if (window.typed.length < letters) return;
      clearInterval(letter);
      let on = true;
      setInterval(() => box(letters, (on = !on)), 530);
    }, 200);
  };
  /** A piece of the picture as it should look on the device. */
  window.piece = () => Array.from(c.getImageData(100, 100, 320, 200).data.filter((_, i) => i % 4 === 1));
  // Like the capture of the desktop app, which goes on sending a picture that stands still.
  navigator.mediaDevices.getDisplayMedia = () => {
    const stream = screen.captureStream();
    setInterval(() => window.scrolling || c.drawImage(screen, 0, 0, 1, 1, 0, 0, 1, 1), 20);
    return Promise.resolve(stream);
  };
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
  /** Copies a piece of the picture every now and then, to be judged later. */
  window.record = (ms, width) => {
    const pieces = [];
    const end = Date.now() + ms;
    const next = () => {
      const el = shown();
      const k = (el?.videoWidth ?? el?.width ?? 0) / width;
      if (k) p.drawImage(el, 100 * k, 100 * k, 320 * k, 200 * k, 0, 0, 320, 200);
      pieces.push([Date.now(), p.getImageData(0, 0, 320, 200).data.filter((_, i) => i % 4 === 1)]);
      if (Date.now() < end) setTimeout(next, 40);
    };
    window.pieces = pieces;
    next();
  };
  /** Notes when each letter arrives, and every size the picture has meanwhile. */
  window.read = (letters, width) => {
    const line = Object.assign(document.createElement('canvas'), { width: letters * 12, height: 1 });
    const l = line.getContext('2d', { willReadFrequently: true });
    window.letters = [];
    window.sizes = [];
    const next = () => {
      requestAnimationFrame(next);
      const el = shown();
      const w = el?.videoWidth ?? el?.width ?? 0;
      if (window.sizes.at(-1) !== w) window.sizes.push(w);
      const k = w / width;
      l.drawImage(el, 100 * k, 47 * k, line.width * k, 1, 0, 0, line.width, 1);
      const d = l.getImageData(0, 0, line.width, 1).data;
      for (let i = window.letters.length; i < letters && d[(i * 12 + 4) * 4 + 1] < 128; i++)
        window.letters.push(Date.now());
    };
    next();
  };
  /** Mean difference to how it should look, 0 to 255, over time. */
  window.judge = (want) =>
    window.pieces.map(([t, got]) => [t, got.reduce((sum, v, i) => sum + Math.abs(v - want[i]), 0) / want.length]);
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
const cable = new BadLink(port);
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
      const out = { path: s?.path, phase: s?.phase, step: s?.current?.step };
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
      return window.drawnAt;
    }, on);
  const connect = async () => {
    const t = Date.now();
    await scroll(true);
    await device.reload();
    await until('a picture', () => device.evaluate(() => window.seen.length > 0), 30_000, 50);
    return Date.now() - t;
  };
  /** From the last movement until text is as good as it gets, in ms, and what is wrong with it in the end. */
  const sharpen = async () => {
    await device.evaluate((w) => window.record(4000, w), WIDTH);
    const from = await scroll(false);
    await sleep(4000);
    const want = await host.evaluate(() => window.piece());
    const off = (await device.evaluate((w) => window.judge(w), want)).filter(([t]) => t >= from);
    const blurred = off.findLastIndex(([, d]) => d > SHARP);
    return { sharp: off[blurred + 1] ? off[blurred + 1][0] - from : null, off: +off.at(-1)[1].toFixed(1) };
  };

  for (const [i, s] of scenarios.entries()) {
    await r.step(s.name, async () => {
      let row;
      if (s.kind === 'typing') {
        cable.set(s.link);
        await connect();
        await sleep(5000);
        await scroll(false);
        await sleep(3000);
        await device.evaluate(([n, w]) => window.read(n, w), [LETTERS, WIDTH]);
        const before = await cable.stats();
        const from = Date.now();
        await host.evaluate((n) => window.type(n), LETTERS);
        await sleep(LETTERS * 200 + 5000);
        const mbps = ((await cable.stats()).down.bytes - before.down.bytes) / 125 / (Date.now() - from);
        const typed = await host.evaluate(() => window.typed);
        const { letters, sizes } = await device.evaluate(() => ({ letters: window.letters, sizes: window.sizes }));
        const late = typed.map((t, i) => (letters[i] ?? Number.POSITIVE_INFINITY) - t).sort((a, b) => a - b);
        row = { late: at(late, 0.5), worst: at(late, 1), resized: sizes.length - 1, width: sizes[0] };
        Object.assign(row, { mbps: +mbps.toFixed(2), host: await hostStats() });
      } else if (s.gone === undefined) {
        cable.set(s.link);
        const first = await connect();
        await sleep(2000);
        const from = Date.now();
        await sleep(8000);
        row = { first, ...summary(await seen(), from, Date.now()) };
        row.host = await hostStats();
        Object.assign(row, await sharpen());
      } else {
        cable.set(s.link);
        await connect();
        await sleep(2500);
        const from = Date.now();
        if (s.kind === 'cut') {
          cable.set({ ...s.link, udp: false });
          // What was already on its way.
          await sleep(100);
        } else {
          cable.set({ down: true });
          if (s.kind === 'address') cable.move(99);
          await sleep(s.gone * 1000);
          cable.set(s.link);
        }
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
        if (s.kind === 'address') cable.move(2);
      }
      cable.set({});
      table[chosen[i]] = row;
      const text = JSON.stringify(row);
      const bad = Object.entries(s.limits).filter(([k, limit]) =>
        k === 'fps' ? row.fps < limit : row[k] === null || row[k] > limit,
      );
      if (bad.length) throw new Error(`outside ${JSON.stringify(Object.fromEntries(bad))}: ${text}`);
      return text;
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
