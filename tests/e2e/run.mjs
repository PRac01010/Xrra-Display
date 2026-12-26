// Runs every end-to-end test that this system can run.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const here = import.meta.dirname;
const has = (file) => (process.env.PATH ?? '').split(':').some((dir) => existsSync(join(dir, file)));
const tests = ['web.mjs', 'network.mjs loss3 slow8 outage20 tcp-slow8'];
if (process.platform === 'linux' && has('Xorg') && has('xdotool') && has('openbox')) tests.push('desktop.mjs');
else console.log('Skipping desktop.mjs: it needs Linux with Xorg (dummy driver), openbox, xrandr and xdotool.');

let failed = false;
for (const test of tests) {
  console.log(`\n${test}`);
  const [file, ...args] = test.split(' ');
  // Electron would start as plain Node with some of these set.
  const { NODE_OPTIONS: _n, ELECTRON_RUN_AS_NODE: _e, ...env } = process.env;
  failed = spawnSync(process.execPath, [join(here, file), ...args], { stdio: 'inherit', env }).status !== 0 || failed;
}
process.exit(failed ? 1 : 0);
