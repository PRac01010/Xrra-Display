// Proves the driver and its backend on a real Windows desktop: node display-probe.mjs
// Adds, resizes, turns and removes monitors, then kills the process that owns them. Needs the driver installed.
import { execFileSync } from 'node:child_process';
import { release } from 'node:os';
import {
  DRIVER,
  encodeAdd,
  encodeId,
  monitorId,
  parseVersion,
  TARGET_SIZE,
  VERSION_SIZE,
} from '../../src/displays/windows-layout.ts';
import {
  beDpiAware,
  moveMonitor,
  native,
  ourMonitors,
  paint,
  pixel,
  queryDriver,
  Report,
  request,
  sleep,
  startOwner,
  until,
} from './probe-lib.mjs';

const report = new Report();
const powershell = (script) =>
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim();
const hosts = () =>
  JSON.parse(
    powershell(
      "$h = Get-Process WUDFHost -ErrorAction SilentlyContinue | Where-Object { $_.Modules.ModuleName -contains 'XrraDisplay.dll' } | Select-Object -First 1; if ($h) { @{ id = $h.Id; handles = $h.HandleCount; memory = $h.PrivateMemorySize64; threads = $h.Threads.Count } | ConvertTo-Json -Compress } else { 'null' }",
    ),
  );

async function expectMonitor(what, key, w, h, hz, returned) {
  const matches = (m) =>
    m?.state === 'extended' &&
    m.rect?.w === w &&
    m.rect.h === h &&
    m.settings?.width === w &&
    m.settings.height === h &&
    m.settings.hz === hz &&
    Math.abs(m.signalHz - hz) < 0.01 &&
    m.rotation === 0;
  const found = await until(async () => {
    const monitor = (await ourMonitors()).find((m) => m.name === key);
    return matches(monitor) && monitor;
  }, 5000);
  const seen = found || (await ourMonitors()).find((m) => m.name === key) || 'not there';
  const agrees =
    !returned || (returned.rect.x === seen.rect?.x && returned.rect.y === seen.rect?.y && returned.rect.w === w);
  report.check(`${what}: ${key} is ${w}x${h} at ${hz} Hz and extended`, found && agrees, found ? seen.rect : seen);
  return found || null;
}

async function main() {
  report.note('Windows', release());
  beDpiAware();
  const owner = startOwner();
  const timed = async (method, ...args) => {
    const start = Date.now();
    const result = await owner.call(method, ...args);
    report.note(
      `${method} took ${Date.now() - start} ms`,
      args.map((a) => a?.key ?? a),
    );
    return result;
  };

  const status = await owner.call('status');
  report.check('backend is ready', status.state === 'ready', status);
  report.check('no monitors at the start', (await ourMonitors()).length === 0);

  await expectMonitor('add', 'Tablet', 2388, 1668, 60, await timed('create', request('Tablet', 2388, 1668)));
  await expectMonitor('add', 'Phone', 1032, 1376, 120, await timed('create', request('Phone', 1032, 1376, 120)));
  await expectMonitor('add', 'Tiny', 480, 1024, 60, await timed('create', request('Tiny', 480, 1024)));
  await expectMonitor('others stay', 'Tablet', 2388, 1668, 60);

  // Resizing to a mode the monitor never offered, then turning it.
  await expectMonitor('resize', 'Tablet', 1920, 1200, 60, await timed('update', request('Tablet', 1920, 1200)));
  await expectMonitor('turn', 'Phone', 1376, 1032, 120, await timed('update', request('Phone', 1376, 1032, 120)));
  await expectMonitor('slow down', 'Phone', 1376, 1032, 60, await timed('update', request('Phone', 1376, 1032, 60)));
  // The bars of a browser take their part off the height either way, so the two sizes are not the same one turned.
  await expectMonitor('turn with bars', 'Tiny', 1000, 420, 60, await timed('update', request('Tiny', 1000, 420)));
  await expectMonitor('turn back', 'Tiny', 480, 1024, 60, await timed('update', request('Tiny', 480, 1024)));
  report.check('only the first turn with bars unplugged it', (await queryDriver('Tiny')).mode.width === 1000);
  // The driver keeps the mode a monitor was plugged in with.
  const came = [(await queryDriver('Tablet')).mode, (await queryDriver('Phone')).mode];
  report.check('only the resize unplugged a monitor', came[0].width === 1920 && came[1].width === 1032, came);
  await expectMonitor('others stay', 'Tablet', 1920, 1200, 60);

  await timed('update', request('Tablet', 1920, 1200, 60, 1.5));
  const scaled = await until(async () => (await ourMonitors()).find((m) => m.name === 'Tablet' && m.dpi === 144));
  report.check('scale of 150 %', scaled, scaled?.dpi ?? (await ourMonitors()).map((m) => [m.name, m.dpi]));

  // Pictures really reach the monitor.
  const { rect } = (await ourMonitors()).find((m) => m.name === 'Tablet');
  const [x, y] = [rect.x + 300, rect.y + 200];
  const area = { x: x - 200, y: y - 100, w: 400, h: 200 };
  const first = await queryDriver('Tablet');
  const colors = [];
  for (let i = 0; i < 10; i++) {
    // What Windows calls a black rectangle is dark grey. A window is really black until it is drawn.
    const color = i % 2 ? 'ffffff' : '696969';
    const hide = paint(area, i % 2 === 1);
    await until(() => pixel(x, y) === color);
    colors.push(pixel(x, y));
    hide();
    await until(() => pixel(x, y) !== color);
  }
  const last = await queryDriver('Tablet');
  report.check(
    'a window shows on it',
    colors.every((c, i) => c === (i % 2 ? 'ffffff' : '696969')),
    colors,
  );
  report.check('the driver takes frames', last.frames > first.frames, { before: first.frames, after: last.frames });

  // Windows must recognise the monitor when it comes back.
  const tablet = (await ourMonitors()).find((m) => m.name === 'Tablet');
  report.check('moves left of the main monitor', moveMonitor(tablet.gdi, -1920, -100) === 0);
  await expectMonitor('moved', 'Tablet', 1920, 1200, 60);
  const place = (await ourMonitors()).find((m) => m.name === 'Tablet').rect;
  await timed('destroy', 'Tablet');
  report.check(
    'removed alone',
    await until(
      async () =>
        (await ourMonitors())
          .map((m) => m.name)
          .sort()
          .join() === 'Phone,Tiny',
    ),
  );
  await timed('create', request('Tablet', 1920, 1200, 60, 1.5));
  const back = await expectMonitor('back again', 'Tablet', 1920, 1200, 60);
  report.check('comes back in the same place', back?.rect.x === place.x && back.rect.y === place.y, {
    left: place,
    back: back?.rect,
  });

  // Rules of the control interface.
  const device = native.open(DRIVER.INTERFACE);
  const mode = { width: 800, height: 600, hz: 60 };
  const add = async (id, m) => (await device.request(DRIVER.ADD, encodeAdd(id, m, 'x'), TARGET_SIZE)).status;
  const invalid = [
    await add(0, mode),
    await add(1, { ...mode, width: 801 }),
    await add(1, { ...mode, height: 200 }),
    await add(1, { ...mode, width: 9000 }),
    await add(1, { ...mode, hz: 1 }),
    await add(1, { ...mode, hz: 500 }),
  ];
  report.check(
    'refuses impossible monitors',
    invalid.every((s) => s === 0xc000000d),
    invalid.map((s) => s.toString(16)),
  );
  const theirs = await device.request(DRIVER.REMOVE, encodeId(monitorId('Tablet')));
  report.check("cannot touch another program's monitor", theirs.status === 0xc0000022, theirs.status.toString(16));
  report.check('one monitor per id', (await add(monitorId('Tablet'), mode)) === 0xc0000035);
  const short = await device.request(DRIVER.ADD, Buffer.alloc(8), TARGET_SIZE);
  report.check('refuses short requests', short.status !== 0, short.status.toString(16));

  const extra = [];
  for (let id = 1; id <= 14; id++) extra.push((await add(id, mode)).toString(16));
  report.check(
    'takes 16 monitors and no more',
    extra.filter((s) => s === '0').length === 13 && extra[13] !== '0',
    extra,
  );
  device.close();
  report.check(
    'closing the handle removes only its own',
    await until(async () => (await ourMonitors()).length === 3 && (await driverCount()) === 3, 15_000),
    (await ourMonitors()).map((m) => m.name),
  );

  // Restarting the driver, as an update of the graphics driver or a crash would.
  powershell(
    "Get-PnpDevice -Class Display | Where-Object { $_.HardwareID -contains 'Root\\XrraDisplay' } | ForEach-Object { pnputil /restart-device $_.InstanceId }",
  );
  await timed('update', request('Phone', 1032, 1376, 120));
  await expectMonitor('after a driver restart', 'Phone', 1032, 1376, 120);
  await expectMonitor('after a driver restart', 'Tablet', 1920, 1200, 60);
  await expectMonitor('after a driver restart', 'Tiny', 480, 1024, 60);

  await timed('destroy', 'Tiny');
  await timed('destroy', 'Phone');
  const usage = [];
  for (let i = 0; i < 6; i++) {
    await owner.call('create', request('Cycle', 1280, 800 + i * 2));
    await owner.call('destroy', 'Cycle');
    await sleep(500);
    usage.push(hosts());
  }
  const [warm, end] = [usage[1], usage.at(-1)];
  report.check(
    'does not leak over repeated use',
    warm && end && warm.id === end.id && end.handles - warm.handles < 20 && end.threads - warm.threads < 8,
    usage,
  );

  await timed('create', request('Phone', 1032, 1376, 120));
  report.check('two monitors before the kill', (await ourMonitors()).length === 2);
  owner.child.kill('SIGKILL');
  const gone = await until(async () => (await ourMonitors()).length === 0, 10_000);
  report.check(
    'monitors vanish when their owner is killed',
    gone,
    (await ourMonitors()).map((m) => m.name),
  );
  report.check('the driver has none left', await until(async () => (await driverCount()) === 0));
  report.check('the same driver process survived all that', hosts()?.id === end?.id);
}

async function driverCount() {
  const device = native.open(DRIVER.INTERFACE);
  if (!device) return -1;
  const { status, output } = await device.request(DRIVER.VERSION, undefined, VERSION_SIZE);
  device.close();
  return status === 0 ? parseVersion(output).monitors : -1;
}

try {
  await main();
} catch (error) {
  report.check('probe', false, String(error?.stack ?? error));
  report.note('monitors', await ourMonitors().catch(String));
}
report.finish();
