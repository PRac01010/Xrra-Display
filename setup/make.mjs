// The part of the setup that is the same on every system: makes the app from a copy of this folder.
//   node make.mjs --check <x64|arm64>       succeeds if this Node.js can do it
//   node make.mjs <work folder> <log file>  leaves the installer (Windows) or the app (Mac) in the work folder
import { spawn } from 'node:child_process';
import { appendFileSync, createWriteStream } from 'node:fs';
import { copyFile, cp, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { basename, delimiter, dirname, join, relative, sep } from 'node:path';
import { advice, isSource, newEnough, npmOf } from './rules.mjs';

const source = join(import.meta.dirname, '..');
const MADE = { win32: 'xrra-display-setup.exe', darwin: 'Xrra Display.app', linux: 'xrra-display.AppImage' };

async function make(work, log) {
  const build = join(work, 'build');
  const say = (text) => {
    console.log(text);
    appendFileSync(log, `${text}\n`);
  };

  /** Runs npm with its output in the log. A dot now and then shows that it is still going. */
  const npm = (...args) =>
    new Promise((resolve, reject) => {
      const file = createWriteStream(log, { flags: 'a' });
      const child = spawn(process.execPath, [npmOf(process.execPath), ...args], {
        cwd: build,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let last = '';
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (data) => {
          file.write(data);
          last = (last + data).slice(-20_000);
        });
      const dots = setInterval(() => process.stdout.write('.'), 3000);
      const done = (error) => {
        clearInterval(dots);
        process.stdout.write('\n');
        file.end(() => (error ? reject(error) : resolve()));
      };
      child.on('error', done);
      child.on('close', (code) => done(code ? Object.assign(new Error(`npm ended with ${code}`), { last }) : null));
    });

  const { env } = process;
  // Settings of other projects or tools on this computer that would change what is built.
  for (const name of ['NODE_OPTIONS', 'NODE_ENV', 'NODE_PATH']) delete env[name];
  env.PATH = dirname(process.execPath) + delimiter + env.PATH;
  env.npm_config_cache = join(work, 'cache', 'npm');
  env.ELECTRON_BUILDER_CACHE = join(work, 'cache', 'electron-builder');
  env.electron_config_cache = join(work, 'cache', 'electron');
  // Antivirus programs and companies that look into secure connections have their certificate in the system's list.
  env.NODE_USE_SYSTEM_CA = '1';
  env.ARCHS = process.arch === 'arm64' ? 'arm64' : 'x86_64';

  const steps = [
    [
      'Copying the source',
      () => cp(source, build, { recursive: true, filter: (path) => isSource(relative(source, path)) }),
    ],
    [
      'Downloading the parts it is made of',
      () => npm('ci', '--include=dev', '--ignore-scripts=false', '--no-audit', '--no-fund', '--fetch-retries=5'),
    ],
    ['Building', () => npm('run', 'build')],
    [
      'Packing. This downloads more parts and can take several minutes',
      () => npm('run', 'pack', '-w', '@xrra/desktop', '--', ...(process.platform === 'darwin' ? ['--dir'] : [])),
    ],
  ];
  const made = join(work, MADE[process.platform]);
  await rm(made, { recursive: true, force: true });
  // With retries, because antivirus programs like to look at fresh files.
  const clean = () => rm(build, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  await clean();
  await mkdir(build, { recursive: true });
  for (const [i, [name, run]] of steps.entries()) {
    say(`  ${i + 1} of ${steps.length}: ${name}`);
    await run();
  }

  const release = join(build, 'apps', 'desktop', 'release');
  const all = await readdir(release, { recursive: true });
  const found = all.find((path) =>
    process.platform === 'darwin'
      ? basename(path) === MADE.darwin
      : !path.includes(sep) && /\.(exe|AppImage)$/.test(path),
  );
  if (!found) throw new Error(`Nothing usable in ${release}: ${all.slice(0, 20).join(', ')}`);
  // An app is a folder that must stay exactly as it was signed. A new .exe is often held by the antivirus program.
  await (process.platform === 'darwin' ? rename : copyFile)(join(release, found), made);
  await clean().catch(() => {});
}

const [first, second] = process.argv.slice(2);
if (first === '--check') {
  const { versions, arch, execPath, env } = process;
  process.exit(newEnough(versions.node, env.LOCALAPPDATA) && arch === second && npmOf(execPath) ? 0 : 1);
}
try {
  await make(first, second);
} catch (error) {
  appendFileSync(second, `\n${error.stack}\n`);
  console.log(`\nThat did not work. ${advice(error.last ?? String(error))}\nThe details are in ${second}`);
  process.exit(1);
}
