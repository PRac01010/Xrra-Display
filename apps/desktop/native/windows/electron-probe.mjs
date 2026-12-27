// Runs inside Electron, bundled the way the app is: checks what the app relies on Electron for.
// Adds a monitor through the app's backend and looks for it among Electron's own displays and capture sources.
import { writeFileSync } from 'node:fs';
import { app, BrowserWindow, desktopCapturer, screen } from 'electron';
import { createWindowsBackends } from '../../src/displays/windows.ts';

const answers = [];
const check = (name, pass, detail) => answers.push({ name, pass: !!pass, detail });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function main() {
  await app.whenReady();
  const user32 = require('koffi').load('user32.dll');
  const context = user32.func('intptr_t __stdcall GetThreadDpiAwarenessContext()')();
  const awareness = user32.func('int __stdcall GetAwarenessFromDpiAwarenessContext(intptr_t context)')(context);
  // 2 is per monitor, version 1 or 2. Either way positions are physical pixels, which is what the app relies on.
  check('Electron is per-monitor DPI aware', awareness === 2, { awareness, electron: process.versions.electron });

  const [backend] = createWindowsBackends({ resources: process.env.XRRA_RESOURCES });
  const mode = { pxW: 2388, pxH: 1668, logicalW: 1592, logicalH: 1112, scale: 1.5, hz: 60 };
  const { rect } = await backend.create({ key: 'electron', name: 'Electron', mode });
  let display;
  for (let i = 0; i < 50 && !display; i++) {
    display = screen.getAllDisplays().find((d) => {
      const at = screen.dipToScreenRect(null, d.bounds);
      return Math.abs(at.x - rect.x) <= 1 && Math.abs(at.y - rect.y) <= 1 && Math.abs(at.width - rect.w) <= 1;
    });
    if (!display) await sleep(100);
  }
  check('Electron sees the monitor at its place', display, {
    rect,
    bounds: display?.bounds,
    scale: display?.scaleFactor,
  });
  if (!display) return;
  check('Electron sees its scale', display.scaleFactor === 1.5, display.scaleFactor);

  const window = new BrowserWindow({ ...display.bounds, frame: false, show: false, backgroundColor: '#ff0000' });
  await window.loadURL('data:text/html,<body style="background:red">');
  window.setBounds(display.bounds);
  window.showInactive();
  await sleep(1500);
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 300, height: 210 } });
  const source = sources.find((s) => s.display_id === String(display.id));
  check(
    'it can be captured',
    source,
    sources.map((s) => s.display_id),
  );
  if (source) {
    const { width, height } = source.thumbnail.getSize();
    const middle = source.thumbnail.toBitmap().subarray((Math.floor(height / 2) * width + (width >> 1)) * 4);
    const [blue, green, red] = middle;
    check('the capture shows what is on it', red > 200 && green < 60 && blue < 60, { width, height, red, green, blue });
  }
  window.destroy();
  await backend.dispose();
}

const finish = (code) => {
  writeFileSync(process.env.XRRA_ANSWERS, JSON.stringify(answers, null, 1));
  app.exit(code);
};
setTimeout(() => {
  check('finished in time', false);
  finish(1);
}, 60_000);
main()
  .catch((error) => check('probe', false, String(error?.stack ?? error)))
  .then(() => finish(answers.length > 0 && answers.every((a) => a.pass) ? 0 : 1));
