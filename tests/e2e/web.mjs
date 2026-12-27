// The browser-only path: relay server, a host tab sharing its screen, and device pages.
// E2E_URL=https://… runs the same against a deployed copy, without the steps that need our own server.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { lanAddress, localEnv, moving, playing, playwright, Results, Stop, sleep, startServer, until } from './lib.mjs';

const { chromium } = playwright();
const port = Number(process.env.E2E_PORT || 18080);
const live = process.env.E2E_URL?.replace(/\/$/, '');
const site = live ?? `http://localhost:${port}`;
const shots = process.env.E2E_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const shot = (page, name) => (shots ? page.screenshot({ path: join(shots, `${name}.png`) }) : undefined);

const pages = new Map();
const r = new Results(async () => {
  const lines = [];
  for (const [page, name] of pages)
    if (!page.isClosed())
      lines.push(`      [${name}] ${(await page.innerText('body').catch(String)).replace(/\s+/g, ' ').slice(0, 300)}`);
  return lines.join('\n');
});
let server = live ? null : startServer(port);
await server?.ready;
const browser = await chromium.launch({
  env: localEnv(),
  ...(live && process.env.HTTPS_PROXY && { proxy: { server: process.env.HTTPS_PROXY } }),
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--autoplay-policy=user-gesture-required',
  ],
});
const logs = [];
const watch = (page, name) => {
  page.setDefaultTimeout(8000);
  pages.set(page, name);
  page.on('console', (m) => logs.push(`${name} ${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => logs.push(`${name} ERROR: ${e.stack ?? e.message}`));
  return page;
};
const tablet = { viewport: { width: 1194, height: 834 }, deviceScaleFactor: 2, hasTouch: true };

try {
  const desk = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const host = watch(await desk.newPage(), 'host');
  await host.goto(`${site}/host`);
  await shot(host, 'host-start');

  await r.step(
    'host shares its screen and shows a code',
    async () => {
      await host.getByRole('button', { name: 'Choose what to share' }).click();
      await host.waitForSelector('svg[data-link]', { timeout: 10_000 });
      await host.getByText('No device has connected yet.').waitFor();
      await shot(host, 'host-pairing');
    },
    true,
  );
  const link = () => host.getAttribute('svg[data-link]', 'data-link');
  // A plain http address that is not localhost, which is what a tablet on the same network sees.
  const outside = (url) => (live ? url : url.replace('localhost', lanAddress()));

  const pad = await browser.newContext(tablet);
  const device = watch(await pad.newPage(), 'device');
  let first = '';
  await r.step(
    'device pairs from the scanned link and plays the picture',
    async () => {
      first = outside(await link());
      await device.goto(first);
      const v = await moving(device);
      await host.getByText('shows a picture. The code is ready for the next device.').waitFor();
      await shot(device, 'device-live');
      await shot(host, 'host-live');
      return `${v.w}x${v.h}, secure context: ${await device.evaluate(() => isSecureContext)}`;
    },
    true,
  );
  await r.step('the code changes after use and the old one is refused', async () => {
    if (outside(await link()) === first) throw new Error('same code still shown');
    const other = await browser.newContext(tablet);
    const page = watch(await other.newPage(), 'thief');
    await page.goto(first);
    // The panel is still open, so a latecomer may ask, but only a person can let it in.
    await host.waitForSelector('.approve .digits');
    await page.waitForSelector('.digits');
    if (await playing(page)) throw new Error('it got a picture');
    await host.getByRole('button', { name: 'Deny' }).click();
    await page.getByRole('heading', { name: 'Not allowed' }).waitFor();
    await shot(page, 'device-denied');
    await other.close();
  });
  await r.step('the one-time secret is gone from the address bar', async () => {
    if (device.url().includes('k=')) throw new Error(device.url());
  });
  await r.step('a reload reconnects without pairing', async () => {
    await device.reload();
    await moving(device);
  });
  const restart = async () => {
    const before = await playing(device);
    await server.stop();
    await sleep(3000);
    const during = await playing(device);
    if (!during || during.frames <= before.frames) throw new Error(`froze at ${JSON.stringify(during)}`);
    server = startServer(port);
    await server.ready;
    return `${during.frames - before.frames} frames while it was down`;
  };
  if (!live) await r.step('the picture survives a relay restart', restart);
  await r.step('typing the code asks both sides to compare digits', async () => {
    const other = await browser.newContext({
      viewport: { width: 390, height: 800 },
      deviceScaleFactor: 3,
      hasTouch: true,
    });
    const page = watch(await other.newPage(), 'phone');
    await page.goto(outside(`${site}/`));
    await page.waitForSelector('.code input');
    await shot(page, 'device-code');
    const code = await until('the code', async () => (await host.locator('.address').nth(1).textContent())?.trim());
    await page.fill('.code input', code.toLowerCase());
    await page.getByRole('button', { name: 'Connect' }).click();
    const digits = (p) => p.locator('.digits').getAttribute('aria-label');
    await page.waitForSelector('.digits', { timeout: 15_000 });
    await host.waitForSelector('.approve .digits');
    const [a, b] = [await digits(page), await digits(host)];
    await shot(page, 'device-digits');
    await shot(host, 'host-approve');
    if (a !== b) throw new Error(`digits differ: ${a} / ${b}`);
    await host.getByRole('button', { name: 'Allow' }).click();
    await moving(page);
    await shot(host, 'host-two');
    await other.close();
  });
  await r.step('controls open on the device and change settings', async () => {
    await device.locator('.handle').click();
    await device.waitForSelector('.panel');
    await sleep(1500);
    await shot(device, 'device-panel');
    await device.getByRole('radio', { name: 'Light' }).check();
    await until('the host to store it', () =>
      host.evaluate(() => window.xrraEngine.data.devices.some((d) => d.prefs.quality === 'data-saver')),
    );
  });
  await r.step('a device set to Compatible only finds the way out, as this relay carries no pictures', async () => {
    const link = (link) =>
      host.evaluate((l) => window.xrraEngine.setPrefs(window.xrraEngine.data.devices[0].id, { link: l }), link);
    const way = device.getByRole('button', { name: 'Use Automatic' });
    await link('relay');
    await device.reload();
    await way.click();
    await moving(device);
    // Where the direct way is blocked there is no other here, and none may be promised.
    await device.addInitScript(() => {
      if (sessionStorage.getItem('blocked')) delete window.RTCPeerConnection;
    });
    await device.evaluate(() => sessionStorage.setItem('blocked', '1'));
    await link('rtc');
    await device.reload();
    await device.getByText('not allowed to talk to each other directly').waitFor();
    if (await way.count()) throw new Error('it offers a way that does not exist');
    await device.evaluate(() => sessionStorage.removeItem('blocked'));
    await link('auto');
    await device.reload();
    await moving(device);
  });
  await r.step('disconnecting on the host tells the device', async () => {
    await host
      .getByLabel('Stop adding screens')
      .click()
      .catch(() => {});
    await host.locator('.screen.device').first().click();
    await shot(host, 'host-device');
    await host.getByRole('button', { name: 'Disconnect' }).click();
    await device.getByRole('heading', { name: 'Disconnected' }).waitFor({ timeout: 8000 });
    await shot(device, 'device-ended');
  });
  await r.step('a used code says what to do', async () => {
    const other = await browser.newContext(tablet);
    const page = watch(await other.newPage(), 'late');
    await page.goto(first);
    await page.getByText('That code does not work any more. Scan the new code').waitFor();
    await other.close();
  });
} catch (e) {
  if (!(e instanceof Stop)) throw e;
} finally {
  if (r.failed || process.env.E2E_VERBOSE) console.log(logs.slice(-60).join('\n'));
  else if (logs.some((l) => l.includes('ERROR'))) console.log(logs.filter((l) => l.includes('ERROR')).join('\n'));
  await browser.close();
  await server?.stop();
  r.finish();
}
