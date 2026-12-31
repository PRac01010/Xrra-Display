// Makes the installer for one system: node pack.mjs [--win|--mac|--linux] [--x64|--arm64] [--dir]
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Arch, build, Platform } from 'electron-builder';

const here = import.meta.dirname;
const flag = (name) => process.argv.includes(`--${name}`);
const os = flag('win') ? 'win' : flag('mac') ? 'mac' : flag('linux') ? 'linux' : undefined;
const target = os ?? { darwin: 'mac', win32: 'win' }[process.platform] ?? 'linux';
const archs = ['x64', 'arm64'].filter(flag);
if (!archs.length) archs.push(process.arch === 'arm64' ? 'arm64' : 'x64');

const LOCAL_NETWORK = 'Your phones and tablets connect to this Mac over your own network.';
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const own = json(join(here, 'package.json'));
const npm = (args, cwd) => {
  // Under npm the path of its own script is known, which avoids .cmd files on Windows.
  const cli = process.env.npm_execpath;
  if (cli) execFileSync(process.execPath, [cli, ...args], { cwd, stdio: 'inherit' });
  else execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd, stdio: 'inherit', shell: true });
};
const need = (path, hint) => {
  if (!existsSync(path)) throw new Error(`${path} is missing. ${hint}`);
};

/** An installer made from an old build looks right and lacks every change since. */
const current = (path, ...sources) => {
  const hint = 'Run "npm run build" in the project folder first.';
  need(path, hint);
  const built = statSync(path).mtimeMs;
  for (const source of [...sources, '../../packages/core/src'])
    for (const name of readdirSync(join(here, source), { recursive: true }))
      if (statSync(join(here, source, name)).mtimeMs > built)
        throw new Error(`${join(source, name)} has changed since the last build. ${hint}`);
};

current(join(here, 'dist/main.cjs'), 'src');
current(join(here, '../web/dist/host.html'), '../web/src');
const resources = [{ from: join(here, '../web/dist'), to: 'web' }];

if (target === 'mac') {
  if (process.platform !== 'darwin') throw new Error('The Mac app can only be made on a Mac.');
  execFileSync('make', [], { cwd: join(here, 'native/macos'), stdio: 'inherit' });
  resources.push({ from: join(here, 'native/macos/dist/xrra-helper'), to: 'xrra-helper' });
}
if (target === 'win') {
  const driver = join(here, 'native/windows/dist');
  if (existsSync(join(driver, 'install.ps1'))) resources.push({ from: driver, to: 'windows' });
  else
    console.warn(
      '\nWARNING: native/windows/dist does not exist, so this installer has no monitor driver.\n' +
        "The app will offer to download Parsec's instead.\n" +
        'See apps/desktop/native/windows/README.md.\n',
    );
  if (process.platform === 'linux') {
    // electron-builder runs a half-finished installer in Wine, only to get the uninstaller out of it. On a Mac it
    // reads that file instead, which works here too and needs no Wine.
    const inside = createRequire(installed('app-builder-lib/out/targets/nsis/NsisTarget.js'));
    const { UninstallerReader } = inside('./nsisUtil');
    inside('../../vm/WineVm').WineVmManager.prototype.exec = (file) =>
      UninstallerReader.exec(file, file.replace(/exe$/, '__uninstaller.exe'));
  }
}

const formats = {
  win: ['nsis'],
  mac: ['dmg', 'zip'],
  linux: ['AppImage', 'tar.gz'],
};
for (const arch of archs) {
  // A clean folder with exactly what ships. The workspace's own node_modules would drag everything along.
  const stage = join(here, 'stage', `${target}-${arch}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, 'dist'), { recursive: true });
  for (const f of ['main.cjs', 'preload.cjs']) copyFileSync(join(here, 'dist', f), join(stage, 'dist', f));
  const koffi = json(installed('koffi/package.json')).version;
  const { productName, version, description, author, license, main } = own;
  const name = 'xrra-display';
  writeFileSync(
    join(stage, 'package.json'),
    JSON.stringify(
      {
        ...{ name, productName, version, description, author, license, main },
        type: 'commonjs',
        desktopName: `${name}.desktop`,
        dependencies: { koffi },
      },
      null,
      2,
    ),
  );
  const npmOs = { win: 'win32', mac: 'darwin', linux: 'linux' }[target];
  npm(
    ['install', '--no-audit', '--no-fund', '--ignore-scripts', `--os=${npmOs}`, `--cpu=${arch}`, '--no-package-lock'],
    stage,
  );

  await build({
    targets: Platform[{ win: 'WINDOWS', mac: 'MAC', linux: 'LINUX' }[target]].createTarget(
      flag('dir') ? 'dir' : formats[target],
      Arch[arch],
    ),
    publish: 'never',
    projectDir: here,
    config: {
      appId: 'dev.xrra.display',
      productName,
      copyright: `Copyright © 2026 ${author}`,
      electronVersion: json(installed('electron/package.json')).version,
      // The same setting as Electron's own installer has, so that nothing is downloaded twice.
      electronDownload: { cache: process.env.electron_config_cache },
      directories: { app: stage, output: join(here, 'release'), buildResources: join(here, 'build') },
      files: ['**/*', '!node_modules/koffi/{doc,vendor,lib}/**', '!node_modules/koffi/**/*.{cc,hh,inc,asm,S}'],
      asar: true,
      // Native code has to be a real file to be loaded.
      asarUnpack: ['node_modules/**'],
      npmRebuild: false,
      publish: null,
      extraResources: resources,
      icon: join(here, '../web/public/icon-1024.png'),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder fills these in
      artifactName: 'xrra-display-${version}-${os}-${arch}.${ext}',
      electronLanguages: ['en-US'],
      win: { signAndEditExecutable: true },
      nsis: {
        oneClick: true,
        perMachine: true,
        include: join(here, 'build/installer.nsh'),
        deleteAppDataOnUninstall: false,
      },
      mac: {
        category: 'public.app-category.utilities',
        minimumSystemVersion: '13.0',
        // Signed with a Developer ID when one is installed on this Mac, for this Mac only otherwise.
        ...(process.env.CSC_LINK || process.env.CSC_NAME ? {} : { identity: '-', hardenedRuntime: false }),
        extendInfo: {
          NSLocalNetworkUsageDescription: LOCAL_NETWORK,
          NSAudioCaptureUsageDescription: 'Plays the sound of this Mac on a device, if you turn that on.',
          NSScreenCaptureUsageDescription: 'Shows the extra screens on your devices.',
          NSBonjourServices: ['_http._tcp'],
        },
      },
      linux: { category: 'Utility', synopsis: description, syncDesktopName: true },
      ...(target === 'mac' && { afterPack: explainHelpers }),
    },
  });
  if (target !== 'mac') proveNative(arch);
}

/** The pictures leave from a helper of Electron's, about which macOS asks separately. Runs before the app is signed. */
function explainHelpers({ appOutDir }) {
  const frameworks = join(appOutDir, `${own.productName}.app/Contents/Frameworks`);
  const helpers = readdirSync(frameworks).filter((name) => name.includes(' Helper') && name.endsWith('.app'));
  if (!helpers.length) throw new Error(`No helpers in ${frameworks}`);
  for (const name of helpers) {
    const plist = join(frameworks, name, 'Contents/Info.plist');
    execFileSync('plutil', ['-replace', 'NSLocalNetworkUsageDescription', '-string', LOCAL_NETWORK, plist]);
  }
}

/** Input and monitors depend on native code that is easily left out by mistake. Loads it from the packed app. */
function proveNative(arch) {
  if (process.platform !== { win: 'win32', linux: 'linux' }[target] || process.arch !== arch) return;
  const dir = join(here, 'release', `${target}${arch === 'x64' ? '' : `-${arch}`}-unpacked`);
  const exe = join(dir, target === 'win' ? `${own.productName}.exe` : 'xrra-display');
  const koffi = join(dir, 'resources/app.asar/node_modules/koffi');
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' };
  const load = `require(${JSON.stringify(koffi)}).sizeof('int')`;
  execFileSync(exe, ['-e', load], { env, stdio: 'inherit' });
  // The keepalive for Parsec's driver loads it again in a thread of its own.
  const thread = `new (require('node:worker_threads').Worker)(${JSON.stringify(load)}, { eval: true })`;
  execFileSync(exe, ['-e', thread], { env, stdio: 'inherit' });
  console.log('  • native code loads from the packed app');
}

function installed(id) {
  for (let dir = here; ; dir = join(dir, '..')) {
    const path = join(dir, 'node_modules', id);
    if (existsSync(path)) return path;
    if (dir === join(dir, '..')) throw new Error(`${id} is not installed. Run "npm install" first.`);
  }
}
