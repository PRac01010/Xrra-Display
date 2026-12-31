// Temporary: what a page in Chromium receives when a shortcut is followed closely by another key.
import { MacInjector } from '../../apps/desktop/src/input/macos.ts';
import { contentBrowser, sleep } from './lib.mjs';

const inject = new MacInjector(process.argv[2]);
const browser = await contentBrowser(process.env);
const page = await (await browser.newContext({ viewport: null })).newPage();
await page.goto(new URL('clock.html', import.meta.url).href);
await page.bringToFront();
await page.evaluate(() => {
  window.log = [];
  const t = document.querySelector('textarea');
  for (const type of ['keydown', 'keyup', 'beforeinput', 'input', 'select', 'blur'])
    addEventListener(
      type,
      (e) =>
        log.push([
          Math.round(performance.now()),
          type,
          e.key ?? e.inputType ?? '',
          e.metaKey ? 'cmd' : '',
          `${t.selectionStart}-${t.selectionEnd}`,
        ]),
      true,
    );
  t.focus();
});
await sleep(1500);
const box = await page.evaluate(() => [
  screenX + innerWidth / 2,
  screenY + (outerHeight - innerHeight) + innerHeight / 2,
]);
inject.moveTo(...box);
inject.button(1, true);
inject.button(1, false);
await sleep(500);
const tap = (k) => {
  inject.key(k, true);
  inject.key(k, false);
};
for (const [name, gap, keyGap] of [
  ['at once', 0, 0],
  ['50 ms', 50, 0],
  ['150 ms', 150, 0],
  ['400 ms', 400, 0],
  ['1000 ms', 1000, 0],
  ['all keys 30 ms apart', 30, 30],
  ['at once again', 0, 0],
]) {
  await page.evaluate(() => {
    document.querySelector('textarea').value = 'Hello';
    log.length = 0;
  });
  inject.key(55, true);
  await sleep(keyGap);
  inject.key(0, true);
  await sleep(keyGap);
  inject.key(0, false);
  await sleep(keyGap);
  inject.key(55, false);
  await sleep(gap);
  inject.key(51, true);
  await sleep(keyGap);
  inject.key(51, false);
  await sleep(1200);
  const [value, log] = await page.evaluate(() => [document.querySelector('textarea').value, window.log]);
  const t0 = log[0]?.[0] ?? 0;
  console.log(
    `${value === '' ? 'ok  ' : 'LOST'} ${name}: ${JSON.stringify(value)}\n     ${log.map(([t, ...r]) => `${t - t0} ${r.filter(Boolean).join(' ')}`).join(' | ')}`,
  );
}
inject.dispose();
await browser.close();
process.exit();
