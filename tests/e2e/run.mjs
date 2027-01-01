// Runs every end-to-end test that this system can run, or only those named, such as `run.mjs network`.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { has } from './lib.mjs';

const here = import.meta.dirname;
const tests = ['web.mjs', 'network.mjs loss3 slow8 outage20 cut tcp-slow8 tcp-typing8'];
if (process.platform === 'linux' && has('Xorg') && has('xdotool') && has('openbox'))
  tests.push('desktop.mjs', 'browsers.mjs');
else if (process.platform !== 'linux') tests.push('desktop.mjs');
else
  console.log(
    'Skipping desktop.mjs and browsers.mjs: they need a Mac or Windows (only the first), or Linux with Xorg (dummy driver), openbox, xrandr and xdotool.',
  );

let failed = false;
const only = process.argv.slice(2);
for (const test of tests.filter((t) => !only.length || only.some((name) => t.startsWith(name)))) {
  console.log(`\n${test}`);
  const [file, ...args] = test.split(' ');
  // Electron would start as plain Node with some of these set.
  const { NODE_OPTIONS: _n, ELECTRON_RUN_AS_NODE: _e, ...env } = process.env;
  failed = spawnSync(process.execPath, [join(here, file), ...args], { stdio: 'inherit', env }).status !== 0 || failed;
}
process.exit(failed ? 1 : 0);
