import { existsSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes, randomCode, toB64, toBase32 } from '@xrra/core';
import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  net,
  powerMonitor,
  powerSaveBlocker,
  protocol,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
} from 'electron';
import { securityHeaders } from '../../../../server/src/static.ts';
import type { HostState } from '../../../web/src/host/bridge.ts';
import type { HostData, HostSettings, NetworkInfo, Problem, ScreenRequest } from '../../../web/src/host/platform.ts';
import { type Desktop, DisplayManager, type SystemDisplay } from '../displays/manager.ts';
import type { DisplayBackend } from '../displays/types.ts';
import { InputRouter } from '../input/router.ts';
import type { Injector } from '../input/types.ts';
import { addressWatch, allAddresses, type LanAddress, lanAddresses, Places, withEarlier } from './addresses.ts';
import { APP_ORIGIN, DEFAULT_PORT, LanServer } from './lan.ts';
import { LocalName } from './mdns.ts';
import { NOTHING, readNetwork, settingsPage } from './network.ts';
import { pixelsOf } from './pixels.ts';
import { reportOf } from './report.ts';
import { JsonFile, SavedPlaces } from './store.ts';
import { UsbCable } from './usb.ts';

type Os = 'mac' | 'windows' | 'linux';
const os: Os = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'linux';
const x11 = os === 'linux' && !process.env.WAYLAND_DISPLAY;
const hidden = process.argv.includes('--hidden');
/** Often enough for a device to come back by itself after its cable was pulled. */
const USB_IN_BACKGROUND = 15_000;
/** Set by tests to keep away from the real profile and network. */
const profile = process.env.XRRA_PROFILE;
if (profile) app.setPath('userData', profile);

// Resources sit next to the app when installed, and in their build folders when run from source.
const root = join(__dirname, '..');
const resource = (installed: string, source: string): string =>
  app.isPackaged ? join(process.resourcesPath, installed) : join(root, source);
const webDir = resource('web', '../web/dist');

const switches = app.commandLine;
const features = {
  windows: ['PlatformH264CbpEncoding'],
  linux: ['AcceleratedVideoEncoder', 'PulseaudioLoopbackForScreenShare'],
  mac: ['MacLoopbackAudioForScreenShare'],
}[os];
switches.appendSwitch('enable-features', features.join(','));
// Devices could not resolve the made-up .local names WebRTC would otherwise send instead of addresses.
switches.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns,CalculateNativeWinOcclusion');
switches.appendSwitch('force-fieldtrials', 'WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:0/');
switches.appendSwitch('disable-renderer-backgrounding');
switches.appendSwitch('disable-backgrounding-occluded-windows');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

if (app.requestSingleInstanceLock()) main().catch(fatal);
else app.quit();

function fatal(e: unknown): void {
  console.error(e);
  // Tests wait for the end, not for somebody to press OK.
  if (!profile) dialog.showErrorBox('Xrra Display could not start', e instanceof Error ? e.message : String(e));
  app.exit(1);
}

/** Without a paid certificate, macOS takes every new version for a different app but goes on showing the old one. */
const MAC_UPDATED = 'If it is on already, remove it there with the minus button and come back here.';

function pickInjector(): { injector: Injector | null; why: string } {
  try {
    if (os === 'mac') {
      const { MacInjector } = require('../input/macos.ts') as typeof import('../input/macos.ts');
      return { injector: new MacInjector(macHelper), why: '' };
    }
    if (os === 'windows') {
      const { WindowsInjector } = require('../input/windows.ts') as typeof import('../input/windows.ts');
      return { injector: new WindowsInjector(), why: '' };
    }
    if (!x11)
      return { injector: null, why: 'Wayland does not let apps move the pointer. Log in with "Xorg" to use touch.' };
    const { X11Injector } = require('../input/x11.ts') as typeof import('../input/x11.ts');
    return { injector: new X11Injector(), why: '' };
  } catch (e) {
    console.error('input:', e);
    return { injector: null, why: 'Touch, mouse and keyboard from devices do not work on this computer.' };
  }
}

const macHelper = resource('xrra-helper', 'native/macos/dist/xrra-helper');
const windowsSetup = resource('windows', 'native/windows/dist');

function pickBackends(): DisplayBackend[] {
  if (os === 'mac') {
    const { MacDisplayBackend } = require('../displays/macos.ts') as typeof import('../displays/macos.ts');
    return [new MacDisplayBackend(macHelper)];
  }
  if (os === 'windows') {
    const { createWindowsBackends } = require('../displays/windows.ts') as typeof import('../displays/windows.ts');
    const { parsecSetups } =
      require('../displays/windows-parsec-setup.ts') as typeof import('../displays/windows-parsec-setup.ts');
    return createWindowsBackends({
      resources: windowsSetup,
      appExe: app.getPath('exe'),
      // Chromium's download, because it knows the proxy and the certificates of this computer.
      parsecSetups: parsecSetups((url, init) => net.fetch(url, init)),
    });
  }
  const { X11DisplayBackend } = require('../displays/x11.ts') as typeof import('../displays/x11.ts');
  const { WlrootsDisplayBackend } = require('../displays/wlroots.ts') as typeof import('../displays/wlroots.ts');
  return x11 ? [new X11DisplayBackend()] : [new WlrootsDisplayBackend()];
}

const desktop: Desktop = {
  inputUnits: os === 'mac' ? 'points' : 'pixels',
  // From Windows 11 24H2 on, Chromium captures in a way that stays with its monitor.
  capturesByPosition: os === 'windows' && Number(release().split('.')[2]) < 26100,
  displays: () => {
    const primary = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((d, i): SystemDisplay => {
      const { x, y, width: w, height: h } = d.bounds;
      let pixels = pixelsOf(d, x11);
      if (os === 'windows') {
        const r = screen.dipToScreenRect(null, d.bounds);
        pixels = { x: r.x, y: r.y, w: r.width, h: r.height };
      }
      return {
        id: String(d.id),
        name: d.label || `Display ${i + 1}`,
        primary: d.id === primary,
        bounds: { x, y, w, h },
        pixels,
        scale: d.scaleFactor,
      };
    });
  },
};

/** Chromium's list of displays can have gaps on Windows. */
async function unlisted(displayId: string): Promise<Electron.Video | undefined> {
  const display = os === 'windows' ? desktop.displays().find((d) => d.id === displayId) : undefined;
  if (!display) return undefined;
  const { captureId } = require('../displays/windows-capture.ts') as typeof import('../displays/windows-capture.ts');
  const id = await captureId(display);
  return id ? { id, name: display.name } : undefined;
}

type Answer = Parameters<Parameters<Electron.Session['setDisplayMediaRequestHandler']>[0] & object>[1];
/** Anything but `null` counts as a mistake of ours, and Electron then answers a second time. */
const refuse = (answer: Answer): void => answer(null as unknown as Electron.Streams);

function hostName(): string {
  const name = hostname()
    .replace(/\.(local|lan|home|fritz\.box)$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return name.slice(0, 80) || 'This computer';
}

async function main(): Promise<void> {
  const settingsFile = new JsonFile<
    HostSettings & { port: number; localName?: string; proven?: string[]; lately: string[] }
  >(join(app.getPath('userData'), 'settings.json'), () => ({
    openAtLogin: false,
    grace: 30,
    relay: '',
    relayAlways: false,
    port: DEFAULT_PORT,
    lately: [],
  }));
  const dataFile = new JsonFile<HostData>(join(app.getPath('userData'), 'devices.json'), () => ({
    key: toB64(randomBytes(32)),
    id: toBase32(randomBytes(10)),
    devices: [],
  }));
  const settings = settingsFile.read();
  let data = dataFile.read();
  dataFile.write(data);

  await app.whenReady();
  const code = randomCode(8);
  let window: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let quitting = false;
  let epoch = 0;

  const { injector, why: noInput } = pickInjector();
  const placesFile = new JsonFile<Record<string, { x: number; y: number }>>(
    join(app.getPath('userData'), 'places.json'),
    () => ({}),
  );
  const monitorPlaces = new SavedPlaces(placesFile);
  /** Nothing about a device stays when the person has removed it. */
  const forgetRemoved = (): void => monitorPlaces.keep(data.devices.map((d) => d.id));
  const manager = new DisplayManager(
    pickBackends(),
    desktop,
    () => {
      keepAwake();
      push();
    },
    monitorPlaces,
  );
  const router = injector && new InputRouter(injector, os, (key) => manager.target(key));

  let facts = NOTHING;
  /** Addresses at which this app could open its own page. */
  const answering = new Map<string, boolean>();
  const places = new Places(settings.proven ?? [], (proven) => {
    settings.proven = proven;
    settingsFile.write(settings);
  });
  const addresses = (): LanAddress[] => lanAddresses(undefined, facts.about, places.order);
  /** A page that came from an earlier address still looks for this computer, also after a restart. */
  const noteAddresses = (): void => {
    const ips = addresses().map((a) => a.ip);
    const all = withEarlier(settings.lately, ips.sort());
    if (all.join() === settings.lately.join()) return;
    settings.lately = all;
    settingsFile.write(settings);
  };
  noteAddresses();
  const lan = new LanServer({
    webDir,
    port: settings.port,
    key: data.key,
    hosts: () => [
      ...['localhost', ...settings.lately, ...allAddresses().map((a) => a.ip)],
      ...(local.name ? [local.name] : []),
    ],
    visited: () => push(),
    ...(process.env.XRRA_LISTEN && { host: process.env.XRRA_LISTEN }),
  });
  const local = new LocalName(
    () => addresses().map((a) => a.ip),
    () => {
      if (local.name && local.name !== settings.localName) {
        settings.localName = local.name;
        settingsFile.write(settings);
      }
      push();
    },
    settings.localName,
  );
  const usb = new UsbCable(
    () => lan.port,
    () => push(),
  );
  await lan.start();
  if (lan.port !== settings.port) {
    settings.port = lan.port;
    settingsFile.write(settings);
  }
  if (!process.env.XRRA_LISTEN) void local.start();
  usb.watch(USB_IN_BACKGROUND);

  let looking: Promise<void> | null = null;
  let looked = 0;
  /** Asks the system about its networks and firewall, and whether this app answers at its own addresses. */
  const look = (): Promise<void> => {
    looking ??= (async () => {
      facts = await readNetwork(app.getPath('exe'), lan.port).catch(() => NOTHING);
      const now = addresses();
      const open = await Promise.all(now.map((a) => lan.answers(a.ip)));
      answering.clear();
      now.forEach((a, i) => {
        answering.set(a.ip, open[i] as boolean);
      });
      looked = Date.now();
      looking = null;
      push();
    })();
    return looking;
  };
  // The person may be back from changing something in the settings of the system.
  app.on('browser-window-focus', () => {
    const wrong = network().adapters.some((a) => a.gate && a.gate !== 'open');
    if (Date.now() - looked > (wrong ? 5000 : 60_000)) void look();
  });

  const network = (): NetworkInfo => {
    const all = allAddresses(undefined, facts.about, places.order);
    // This computer can reach every address of its own, which says nothing about devices.
    const outside = lan.visits.filter((v) => !all.some((a) => a.ip === v.from));
    return {
      port: lan.port,
      adapters: all.map((a) => {
        const about = facts.about[a.name];
        const on = facts.names[a.name];
        const gate = facts.gate(a.name);
        const answers = answering.get(a.ip);
        return {
          ...a,
          ...(about && { about }),
          ...(on && { network: on }),
          ...(gate && { gate }),
          ...(answers !== undefined && { answers }),
          proven: places.has(a) || outside.some((v) => v.to === a.ip),
        };
      }),
      visits: lan.visits,
      ...(facts.guard && { guard: facts.guard }),
      usb: usb.connected,
      canOpen: os === 'windows' && existsSync(join(windowsSetup, 'install.ps1')),
    };
  };

  // What the window needs to know

  // This process keeps the answer it got at its start, so a permission given since then needs a restart.
  const blind = (): boolean => os === 'mac' && systemPreferences.getMediaAccessStatus('screen') !== 'granted';
  let allowedSince = false;
  const lookForPermission = async (): Promise<void> => {
    if (!blind() || allowedSince) return;
    const { macPermissions } = await import('../displays/macos-helper.ts');
    allowedSince = (await macPermissions(macHelper).catch(() => null))?.screen ?? false;
  };

  const problems = (): Problem[] => {
    const list: Problem[] = [];
    if (blind())
      list.push(
        allowedSince
          ? {
              id: 'capture',
              level: 'blocking',
              title: 'Reopen Xrra Display to finish',
              detail: 'macOS now lets it see the screen, but only after a restart of the app.',
              action: 'Reopen',
            }
          : {
              id: 'capture',
              level: 'blocking',
              title: 'macOS does not let Xrra Display see the screen yet',
              detail: `Turn on Xrra Display under Screen & System Audio Recording. Without this, devices stay dark. ${MAC_UPDATED}`,
              action: 'Open System Settings',
            },
      );
    const { state, detail } = manager.status;
    const { installable } = manager;
    if (installable)
      list.push({
        id: 'driver',
        level: 'limited',
        title: 'One step left before devices can add space',
        detail: `${installable.detail} ${
          state === 'ready'
            ? 'Until then, another monitor driver is used, and pictures may not fill the device.'
            : 'Until then, devices show a copy of a display.'
        }`,
        action: 'Set it up',
      });
    else if (state === 'unavailable')
      list.push({ id: 'extend', level: 'limited', title: 'Devices can only copy a display here', detail });
    const input = injector ? injector.problem() : noInput;
    if (input)
      list.push({
        id: 'input',
        level: 'limited',
        title: 'Touch, mouse and keyboard from devices are off',
        detail: input,
        ...(injector?.requestPermission && { action: 'Ask for permission' }),
      });
    return list;
  };

  const relayUrl = (): URL | null => {
    try {
      const u = new URL(settings.relay);
      return u.protocol === 'https:' || u.protocol === 'http:' ? u : null;
    } catch {
      return null;
    }
  };

  const snapshot = (): HostState & { epoch: number } => {
    const web = relayUrl();
    const { port, localName: _, proven: _p, lately: _l, ...visible } = settings;
    return {
      epoch,
      os,
      name: hostName(),
      caps: {
        extend: manager.status.state === 'ready',
        input: !!injector && !injector.problem(),
        touch: injector?.touchable ?? false,
        pen: injector?.pennable ?? false,
        audio: os !== 'mac' || Number(release().split('.')[0]) >= 23,
      },
      relays: [
        { id: 'lan', url: `ws://127.0.0.1:${lan.port}/api/ws`, onDemand: false },
        ...(web
          ? [
              {
                id: 'web' as const,
                url: `${web.protocol === 'https:' ? 'wss' : 'ws'}://${web.host}/api/ws`,
                code,
                onDemand: !settings.relayAlways,
              },
            ]
          : []),
      ],
      addresses: [
        ...addresses().map((a) => ({ relay: 'lan' as const, url: `http://${a.ip}:${port}/`, label: a.label })),
        ...(usb.connected
          ? [{ relay: 'lan' as const, url: `http://localhost:${port}/`, label: 'Android on USB' }]
          : []),
        ...(web ? [{ relay: 'web' as const, url: `${web.origin}/`, label: 'Web relay' }] : []),
      ],
      displays: manager.list(),
      problems: problems(),
      stable: local.name ? `${local.name}:${port}` : undefined,
      grace: settings.grace,
      shown: window?.isVisible() ?? false,
      settings: visible,
      network: network(),
    };
  };

  let sent = '';
  function push(): void {
    if (!window || window.isDestroyed()) return;
    const s = snapshot();
    const text = JSON.stringify(s);
    if (text === sent) return;
    sent = text;
    window.webContents.send('state', s);
  }

  // The window

  protocol.handle('app', async (request) => {
    const path = decodeURIComponent(new URL(request.url).pathname);
    if (request.method !== 'GET' || /(^|\/)\.|\\|:|\0/.test(path)) return new Response('Not found', { status: 404 });
    const file = join(webDir, path);
    if (!existsSync(file)) return new Response('Not found', { status: 404 });
    const answer = await net.fetch(pathToFileURL(file).href);
    const headers = new Headers(answer.headers);
    for (const [k, v] of Object.entries(securityHeaders(false))) headers.set(k, v);
    return new Response(answer.body, { status: answer.status, headers });
  });

  const trusted = (url: string): boolean => url.startsWith(`${APP_ORIGIN}/`);
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, permission, answer) =>
    answer(trusted(wc.getURL()) && ['display-capture', 'media', 'clipboard-sanitized-write'].includes(permission)),
  );
  let aimed = '';
  ses.setDisplayMediaRequestHandler((request, answer) => {
    void (async () => {
      const wanted = aimed;
      aimed = '';
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      const [only, ...others] = sources;
      // Never settle for another display: it may show something private. A lone one without a name is the right one.
      const source =
        sources.find((s) => s.display_id === wanted) ??
        (await unlisted(wanted)) ??
        (others.length || only?.display_id ? undefined : only);
      // Refusing makes the page's request fail, which it knows how to handle.
      if (!source || !wanted) return refuse(answer);
      answer({ video: source, ...(request.audioRequested && { audio: 'loopback' as const }) });
    })().catch(() => refuse(answer));
  });

  let crashes = 0;
  let crashedAt = Number.NEGATIVE_INFINITY;
  function openWindow(show = true): void {
    if (window && !window.isDestroyed()) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      return;
    }
    const w = new BrowserWindow({
      width: 1080,
      height: 780,
      minWidth: 420,
      minHeight: 480,
      show: false,
      title: 'Xrra Display',
      backgroundColor: '#c8d2d4',
      autoHideMenuBar: true,
      icon: join(webDir, 'icon-512.png'),
      webPreferences: {
        preload: join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        sandbox: true,
        // Streaming happens in this window, also while it is closed to the tray.
        backgroundThrottling: false,
        autoplayPolicy: 'no-user-gesture-required',
      },
    });
    window = w;
    sent = '';
    w.webContents.setWebRTCIPHandlingPolicy('default');
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    w.webContents.on('render-process-gone', (_e, details) => {
      if (quitting) return;
      console.error('window crashed:', details.reason);
      router?.releaseAll();
      manager.expire(settings.grace * 1000);
      // Something that makes it crash every time must not keep the whole computer busy.
      crashes = performance.now() - crashedAt < 60_000 ? crashes + 1 : 0;
      crashedAt = performance.now();
      setTimeout(() => w.isDestroyed() || w.reload(), Math.min(30_000, 500 * 2 ** crashes));
    });
    w.once('ready-to-show', () => show && w.show());
    w.on('close', (e) => {
      if (quitting) return;
      e.preventDefault();
      if (os === 'mac' && w.isFullScreen()) {
        // Hiding it straight away would leave an empty black space behind.
        w.once('leave-full-screen', () => w.hide());
        w.setFullScreen(false);
      } else w.hide();
    });
    w.on('closed', () => {
      if (window === w) window = null;
    });
    w.on('show', () => {
      usb.watch(4000);
      void look();
      push();
    });
    w.on('hide', () => {
      usb.watch(USB_IN_BACKGROUND);
      push();
    });
    void w.loadURL(`${APP_ORIGIN}/host.html`);
  }

  // Requests from the window

  const mine = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): void => {
    if (e.sender !== window?.webContents || !trusted(e.senderFrame?.url ?? '')) throw new Error('not allowed');
  };
  const answer = <A extends unknown[], R>(name: string, fn: (...args: A) => R | Promise<R>): void =>
    ipcMain.handle(name, (e, ...args) => {
      mine(e);
      return fn(...(args as A));
    });
  const listen = <A extends unknown[]>(name: string, fn: (...args: A) => void): void => {
    ipcMain.on(name, (e, ...args) => {
      mine(e);
      fn(...(args as A));
    });
  };

  let blocker: number | null = null;
  const keepAwake = (): void => {
    if (manager.count && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension');
    else if (!manager.count && blocker !== null) {
      powerSaveBlocker.stop(blocker);
      blocker = null;
    }
  };

  answer('state', snapshot);
  answer('load', () => data);
  listen('save', (next: HostData) => {
    data = next;
    dataFile.write(next);
    forgetRemoved();
  });
  answer('open', async (request: ScreenRequest) => {
    const opened = await manager.open(request);
    keepAwake();
    push();
    return opened;
  });
  answer('close', async (key: string) => {
    router?.release(key);
    await manager.close(key);
    // Its place may have been noted once more in the meantime.
    forgetRemoved();
    keepAwake();
    push();
  });
  answer('aim', (displayId: string) => {
    aimed = displayId;
  });
  answer('worked', () => {
    const pid = window?.webContents.getOSProcessId();
    return app.getAppMetrics().find((p) => p.pid === pid)?.cpu.cumulativeCPUUsage;
  });
  listen('input', (key: string, events: Parameters<InputRouter['handle']>[1]) => router?.handle(key, events));
  listen('release', (key: string) => router?.release(key));
  listen('settings', (patch: Partial<HostSettings>) => {
    if (typeof patch.openAtLogin === 'boolean') {
      settings.openAtLogin = patch.openAtLogin;
      app.setLoginItemSettings({ openAtLogin: patch.openAtLogin, args: ['--hidden'] });
    }
    if (typeof patch.grace === 'number') settings.grace = Math.min(3600, Math.max(5, patch.grace));
    if (typeof patch.relayAlways === 'boolean') settings.relayAlways = patch.relayAlways;
    if (typeof patch.relay === 'string') {
      const text = patch.relay.trim();
      settings.relay = text && !/^https?:\/\//i.test(text) ? `https://${text}` : text;
    }
    settingsFile.write(settings);
    push();
  });
  listen('arrange', () => {
    const page = {
      mac: 'x-apple.systempreferences:com.apple.Displays-Settings.extension',
      windows: 'ms-settings:display',
      linux: '',
    }[os];
    if (page) void shell.openExternal(page);
  });
  answer('fix', async (id: string) => {
    if (id === 'driver') await manager.install().finally(() => void look());
    else if (id === 'input') injector?.requestPermission?.();
    else if (id === 'capture' && allowedSince) {
      app.relaunch();
      app.quit();
    } else if (id === 'capture') {
      // Asking puts the app on the list that System Settings shows.
      const { macPermissions } = await import('../displays/macos-helper.ts');
      await macPermissions(macHelper, true).catch(() => {});
      await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
    } else if (id === 'let-in') {
      const { runElevated } = await import('../displays/windows-setup.ts');
      const args = ['-AppExe', `"${app.getPath('exe')}"`, '-FirewallOnly'];
      await runElevated(join(windowsSetup, 'install.ps1'), args).finally(look);
    } else if (id === 'firewall' || id === 'network') {
      const page = settingsPage(os, id);
      if (page) await shell.openExternal(page);
    }
    push();
  });
  answer('check', look);
  listen('newcomer', (peer: string) => {
    const call = lan.callOf(peer);
    const all = allAddresses(undefined, facts.about);
    const at = all.find((a) => a.ip === call?.to);
    if (at && !all.some((a) => a.ip === call?.from)) places.learn(at);
  });
  listen('settle', () => {
    places.settle();
    push();
  });
  answer('report', (seen: Record<string, unknown>) =>
    reportOf(
      snapshot(),
      {
        app: app.getVersion(),
        system: `${process.platform} ${release()} ${process.arch}`,
        chromium: process.versions.chrome,
        gpu: app.getGPUFeatureStatus(),
        monitors: manager.status,
      },
      seen,
    ),
  );

  // The world around us

  let settle: NodeJS.Timeout | undefined;
  const displaysChanged = (): void => {
    clearTimeout(settle);
    // A change arrives as a burst of events, with half-finished layouts in between.
    settle = setTimeout(() => {
      (injector as { refreshMetrics?(): void } | null)?.refreshMetrics?.();
      manager.notePlaces();
      epoch++;
      push();
    }, 250);
  };
  screen.on('display-added', displaysChanged);
  screen.on('display-removed', displaysChanged);
  screen.on('display-metrics-changed', displaysChanged);
  let checking = false;
  /** A driver may have been installed by hand, or was not ready yet when we asked. */
  const lookAgain = (): void => {
    if (checking || manager.status.state === 'ready') return;
    checking = true;
    void manager.check().finally(() => {
      checking = false;
    });
  };
  const woke = (): void => {
    epoch++;
    manager.refresh();
    lookAgain();
    void local.check();
  };
  powerMonitor.on('resume', woke);
  powerMonitor.on('unlock-screen', woke);
  // Permissions, networks and cables change without telling us.
  let ticks = 0;
  const moved = addressWatch();
  let onceMore: NodeJS.Timeout | undefined;
  setInterval(() => {
    if (moved()) {
      noteAddresses();
      void local.check();
      if (window?.isVisible()) {
        void Promise.resolve(looking).then(look);
        clearTimeout(onceMore);
        // It takes a moment to recognise a network it has just joined, and calls it public until then.
        if (os === 'windows') onceMore = setTimeout(look, 10_000);
      }
    }
    // Devices wait for a driver that stopped, even while the window is closed.
    if (++ticks % 3 === 0 && (window?.isVisible() || manager.count)) lookAgain();
    if (!window?.isVisible()) return push();
    void lookForPermission().then(push);
  }, 3000).unref();

  const icon = nativeImage.createFromPath(join(webDir, os === 'mac' ? 'trayTemplate.png' : 'icon-32.png'));
  try {
    tray = new Tray(icon);
    tray.setToolTip('Xrra Display');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Open Xrra Display', click: () => openWindow() },
        { type: 'separator' },
        { label: 'Quit', click: () => app.quit() },
      ]),
    );
    tray.on('click', () => os !== 'mac' && openWindow());
  } catch (e) {
    console.error('no tray:', e);
  }
  if (os !== 'mac') Menu.setApplicationMenu(null);

  app.on('second-instance', () => openWindow());
  app.on('activate', () => openWindow());
  app.on('window-all-closed', () => {});
  app.on('before-quit', (e) => {
    if (quitting) return;
    e.preventDefault();
    quitting = true;
    void (async () => {
      const w = window;
      if (w && !w.isDestroyed() && !w.webContents.isCrashed())
        await new Promise<void>((resolve) => {
          ipcMain.once('quit-ready', () => resolve());
          setTimeout(resolve, 1500);
          w.webContents.send('quit');
        });
      router?.releaseAll();
      usb.watch(null);
      local.stop();
      await Promise.race([
        Promise.allSettled([manager.dispose(), lan.stop()]),
        new Promise((resolve) => setTimeout(resolve, 4000)),
      ]);
      injector?.dispose();
      tray?.destroy();
      app.exit(0);
    })();
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => app.quit());

  await manager.check();
  // macOS does not pass our argument on when it starts the app after signing in.
  const atLogin = os === 'mac' && app.getLoginItemSettings().wasOpenedAtLogin;
  openWindow(!hidden && !atLogin);
}
