// Temporary: which Chrome opens windows on GitHub's Intel Mac with macOS 26, with and without a monitor of ours?
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const helper = `${process.cwd()}/apps/desktop/native/macos/dist/xrra-helper`;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const run = (file, ...args) => {
  try {
    return execFileSync(file, args, { encoding: 'utf8', maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (e) {
    return String(e.stdout ?? '');
  }
};
const within = (what, ms, answer) =>
  Promise.race([answer, sleep(ms).then(() => Promise.reject(new Error(`hangs: ${what}`)))]);
const PAGE = 'data:text/html,<title>t</title><h1>Hello</h1>';
const variants = {
  'as the test starts it': { args: ['--no-sandbox', `--app=${PAGE}`, '--disable-gpu'] },
  'without --app': { args: ['--no-sandbox'] },
  'the Chrome of this Mac': { channel: 'chrome', args: ['--no-sandbox', `--app=${PAGE}`] },
};

async function attempt(where, name, options) {
  const t = Date.now();
  let browser;
  const steps = [];
  const mark = (what) => steps.push(`${what} ${Date.now() - t}`);
  try {
    browser = await chromium.launch({ headless: false, timeout: 45_000, ...options });
    mark('launched');
    const ctx = await within('context', 15_000, browser.newContext({ viewport: null }));
    mark('context');
    const page = await within('page', 30_000, ctx.newPage());
    mark('page');
    await within('goto', 15_000, page.goto(PAGE));
    mark('goto');
    console.log(`ok    ${where}, ${name}: ${steps.join(', ')}`);
  } catch (e) {
    console.log(`FAIL  ${where}, ${name}: ${steps.join(', ')}; ${e.message.split('\n')[0]}`);
    const main = run('ps', '-axo', 'pid,command')
      .split('\n')
      .filter((l) => /Google Chrome[^/]*\.app\/Contents\/MacOS\/Google Chrome/.test(l) && !l.includes('--type='))
      .map((l) => l.trim().split(' ')[0]);
    for (const pid of main) {
      const text = run('sample', pid, '2', '-mayDie');
      const from = text.indexOf('Call graph:');
      console.log(`      sample of ${pid}`);
      console.log(
        text
          .slice(from, text.indexOf('Total number in stack'))
          .split('\n')
          .slice(0, 60)
          .map((l) => l.slice(0, 200))
          .join('\n'),
      );
    }
  }
  run('pkill', '-9', '-f', 'Google Chrome');
  await sleep(1500);
}

console.log(run('sw_vers'));
for (const [name, options] of Object.entries(variants)) await attempt('no monitor', name, options);
const monitor = spawn(process.execPath, ['apps/desktop/test/macos-probe.ts', helper, 'hold'], {
  stdio: ['ignore', 'pipe', 'inherit'],
});
console.log('monitor', await new Promise((done) => monitor.stdout.setEncoding('utf8').once('data', done)));
for (const [name, options] of Object.entries(variants)) await attempt('with our monitor', name, options);
monitor.kill('SIGKILL');
process.exit();
