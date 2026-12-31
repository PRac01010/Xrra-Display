// Tries Parsec's driver on a real Windows, the way the app uses it. It installs the driver if it is missing:
//   node parsec-probe.mjs [folder with Parsec's installers, if this PC has no internet]
import { readFileSync } from 'node:fs';
import { parsePaths, sourceRect } from '../../src/displays/windows-layout.ts';
import { ParsecBackend } from '../../src/displays/windows-parsec.ts';
import { parsecSetups } from '../../src/displays/windows-parsec-setup.ts';
import {
  beDpiAware,
  moveMonitor,
  native,
  ourMonitors,
  PARSEC,
  paint,
  pixel,
  Report,
  request,
  sleep,
  stringify,
  until,
} from './probe-lib.mjs';

beDpiAware();
const report = new Report();
const folder = process.argv[2];
const local = async (url) => new Response(readFileSync(`${folder}/${url.split('/').at(-1)}`));
const backend = new ParsecBackend({ setups: parsecSetups(folder ? local : fetch) });

const DAY = { Left: [1920, 1080], Right: [1600, 900] };
/** Where the app would say that each monitor belongs. */
const places = {};
const ask = (key, [w, h] = DAY[key]) => ({ ...request(key, w, h), ...(places[key] && { place: places[key] }) });
const at = ({ x, y }) => ({ x, y });

async function rects() {
  const topology = await native.topology('active');
  const paths = parsePaths(topology.paths);
  return Object.fromEntries(
    [...backend.monitors].map(([key, { target }]) => {
      const path = paths.find((p) => p.target.id === target.id && p.target.adapter === target.adapter);
      return [key, path ? sourceRect(topology, path) : null];
    }),
  );
}

async function timed(action, ...args) {
  const start = Date.now();
  const result = await backend[action](...args);
  report.note(`${action} took ${Date.now() - start} ms`, args[0]?.key ?? args[0]);
  return result;
}

async function shows(what, wanted) {
  let now;
  const good = await until(async () => {
    now = await rects();
    return Object.entries(wanted).every(
      ([key, [w, h, x, y]]) =>
        now[key]?.w === w && now[key].h === h && (x === undefined || (now[key].x === x && now[key].y === y)),
    );
  });
  report.check(what, good && Object.keys(now).length === Object.keys(wanted).length, now);
  return now;
}

const inPlace = () =>
  Object.fromEntries(Object.entries(DAY).map(([key, size]) => [key, [...size, places[key].x, places[key].y]]));

async function main() {
  const before = await backend.status();
  report.note('before', before);
  if (before.state === 'installable') await timed('install');
  const status = await backend.status();
  if (!report.check('driver is ready', status.state === 'ready', status)) return;

  await timed('create', ask('Left'));
  await timed('create', ask('Right'));
  const first = await shows('two monitors with the sizes asked for', DAY);
  report.note('as Windows sees them', await ourMonitors(PARSEC));

  const { x, y } = first.Right;
  const area = { x: x + 100, y: y + 100, w: 400, h: 200 };
  const hide = paint(area, true);
  report.check('a window shows on one', await until(() => pixel(x + 300, y + 200) === 'ffffff'));
  hide();

  // The person puts one on the left of the main monitor. Its place is known from then on.
  const gdi = native.sourceName(
    parsePaths((await native.topology('active')).paths).find(
      (p) => p.target.id === backend.monitors.get('Right').target.id,
    ).source,
  );
  report.check('moves left of the main monitor', moveMonitor(gdi, -1600, 0) === 0);
  await sleep(500);
  const moved = await rects();
  for (const key of Object.keys(DAY)) places[key] = at(moved[key]);
  await shows('stand where they were put', inPlace());

  await timed('destroy', 'Left');
  await timed('destroy', 'Right');
  report.check('both are gone', await until(async () => (await ourMonitors(PARSEC)).length === 0));

  await timed('create', ask('Right'));
  await timed('create', ask('Left'));
  await shows('have their places back when they return in the other order', inPlace());

  // In sleep the keepalive stops, and the driver drops everything.
  backend.endPulse();
  report.check('the driver drops them in sleep', await until(async () => (await ourMonitors(PARSEC)).length === 0));
  await timed('create', ask('Left'));
  await timed('create', ask('Right'));
  await shows('have their places back after sleep', inPlace());

  await timed('update', ask('Left', [1280, 720]));
  const { Right: right } = await rects();
  report.check('another size leaves the other alone', right?.w === 1600 && right.h === 900, right);
  await shows('another size', { Left: [1280, 720], Right: DAY.Right });

  // The driver only has wide sizes, so Windows has to turn one. Turned, it lists them all the other way round.
  for (const size of [
    [1200, 1600],
    [1080, 1920],
    [1280, 720],
  ]) {
    await timed('update', ask('Left', size));
    await shows(`${size.join(' x ')} next to a monitor that stays`, { Left: size, Right: DAY.Right });
  }

  await timed('dispose');
  report.check('nothing stays', await until(async () => (await ourMonitors(PARSEC)).length === 0));
}

try {
  await main();
} catch (error) {
  report.check('probe', false, String(error?.stack ?? error));
  report.note('monitors', stringify(await ourMonitors(PARSEC).catch(String)));
}
report.finish();
