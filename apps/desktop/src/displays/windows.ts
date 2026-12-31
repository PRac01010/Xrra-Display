/** Virtual monitors on Windows through our own driver, apps/desktop/native/windows. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  type BackendStatus,
  type DisplayBackend,
  DisplayError,
  type MonitorRequest,
  type PlacedDisplay,
} from './types.ts';
import { applyMode, applyScale, extend, ModeMissing, pixels, Queue, rectOf, sleep } from './windows-desktop.ts';
import {
  DRIVER,
  encodeAdd,
  encodeId,
  monitorId,
  offers,
  type PixelSize,
  parseQuery,
  parseTarget,
  parseVersion,
  QUERY_SIZE,
  TARGET_SIZE,
  type TargetId,
  VERSION_SIZE,
} from './windows-layout.ts';
import { type Device, ERROR_ACCESS_DENIED, loadNative, type Native } from './windows-native.ts';
import { ParsecBackend, type ParsecOptions } from './windows-parsec.ts';
import { runElevated } from './windows-setup.ts';

const NT = {
  DEVICE_NOT_READY: 0xc00000a3,
  NAME_COLLISION: 0xc0000035,
  TOO_MANY_NODES: 0xc000020e,
  NOT_FOUND: 0xc0000225,
} as const;

/** The driver restarted or was replaced: its old handle is useless and its monitors are gone. */
const GONE = new Set([
  0xc0000008, // INVALID_HANDLE
  0xc000000e, // NO_SUCH_DEVICE
  0xc0000010, // INVALID_DEVICE_REQUEST
  0xc0000056, // DELETE_PENDING
  0xc000009d, // DEVICE_NOT_CONNECTED
  0xc00000c0, // DEVICE_DOES_NOT_EXIST
  0xc00002b6, // DEVICE_REMOVED
  0xc0000450, // DRIVER_PROCESS_TERMINATED
]);

const READY_MS = 10_000;
const REPLUG_MS = 3_000;

export interface WindowsBackendOptions {
  /** Folder with install.ps1 and the built driver: `native/windows/dist`, shipped as `resources/windows`. */
  resources: string;
  /** The app's program file, let through the firewall during install. */
  appExe?: string;
  /** Gets Parsec's driver. Only offered by copies of the app that come without ours. */
  parsecSetups?: ParsecOptions['setups'];
  native?: () => Native;
}

const isWide = (size: PixelSize): boolean => size.width > size.height;
const bundled = (resources: string): boolean => existsSync(join(resources, 'install.ps1'));

interface Monitor {
  request: MonitorRequest;
  target: TargetId;
  session: number;
}

export class XrraIddBackend implements DisplayBackend {
  readonly id = 'xrra-idd';
  readonly scaling = 'percent';

  private readonly options: WindowsBackendOptions;
  private loaded: Native | null = null;
  private device: Device | null = null;
  private readonly monitors = new Map<string, Monitor>();
  /** How large each device was when it was last held upright, and sideways. */
  private readonly sizes = new Map<string, { upright?: PixelSize; sideways?: PixelSize }>();
  /** Counts how often the driver was opened. Monitors of an earlier session no longer exist. */
  private session = 0;
  private readonly queue = new Queue();

  constructor(options: WindowsBackendOptions) {
    this.options = options;
  }

  async status(): Promise<BackendStatus> {
    if (process.platform !== 'win32' && !this.options.native) {
      return { state: 'unavailable', detail: 'This is not a Windows computer.' };
    }
    const canInstall = bundled(this.options.resources);
    const missing = (detail: string): BackendStatus => ({ state: canInstall ? 'installable' : 'unavailable', detail });
    let device: Device | null;
    try {
      device = this.native.open(DRIVER.INTERFACE);
    } catch (error) {
      if ((error as { code?: number }).code === ERROR_ACCESS_DENIED) {
        return { state: 'unavailable', detail: 'Only someone signed in at this computer can add monitors.' };
      }
      return missing('The monitor driver does not respond. Installing it again repairs it.');
    }
    if (!device) {
      return missing(
        canInstall
          ? 'Windows needs a small driver to add monitors. Installing it takes one approval.'
          : 'This copy of Xrra Display was built without its monitor driver.',
      );
    }
    try {
      const { status, output } = await device.request(DRIVER.VERSION, undefined, VERSION_SIZE);
      const version = status === 0 ? parseVersion(output) : null;
      if (!version || version.protocol !== DRIVER.PROTOCOL) return missing('The monitor driver needs an update.');
      if (version.adapterStatus !== 0 && version.adapterStatus !== NT.DEVICE_NOT_READY) {
        return missing('The monitor driver did not start. Installing it again repairs it.');
      }
      return { state: 'ready', detail: 'Ready to add monitors.' };
    } finally {
      device.close();
    }
  }

  install(): Promise<void> {
    return this.queue.run(async () => {
      // An open handle would keep Windows from replacing an older driver.
      await this.release();
      const script = join(this.options.resources, 'install.ps1');
      await runElevated(script, this.options.appExe ? ['-AppExe', `"${this.options.appExe}"`] : []);
    });
  }

  create(request: MonitorRequest): Promise<PlacedDisplay> {
    return this.queue.run(async () => {
      this.remember(request);
      await this.connect();
      return this.healed(this.monitors.has(request.key) ? await this.change(request) : await this.add(request));
    });
  }

  update(request: MonitorRequest): Promise<PlacedDisplay> {
    return this.queue.run(async () => {
      if (!this.monitors.has(request.key)) throw new DisplayError('This monitor no longer exists.');
      this.remember(request);
      await this.connect();
      return this.healed(await this.change(request));
    });
  }

  destroy(key: string): Promise<void> {
    return this.queue.run(async () => {
      if (!this.monitors.delete(key) || !this.device) return;
      const { status } = await this.send(DRIVER.REMOVE, encodeId(monitorId(key)));
      if (status !== 0 && status !== NT.NOT_FOUND && this.device) throw failed('remove the monitor', status);
    });
  }

  dispose(): Promise<void> {
    return this.queue.run(() => this.release());
  }

  private get native(): Native {
    this.loaded ??= (this.options.native ?? loadNative)();
    return this.loaded;
  }

  private remember({ key, mode }: MonitorRequest): void {
    const size = pixels(mode);
    const side = isWide(size) ? 'sideways' : 'upright';
    const known = this.sizes.get(key);
    const before = known?.[side];
    // With another resolution or without the browser's bars, the size the other way round is another one too.
    const outdated = before && (before.width !== size.width || before.height !== size.height);
    this.sizes.set(key, { ...(outdated ? {} : known), [side]: size });
  }

  /** The driver removes every monitor of a handle that closes. */
  private async release(): Promise<void> {
    this.monitors.clear();
    this.device?.close();
    this.device = null;
  }

  /** Puts back the other monitors if the driver restarted and lost them. */
  private async healed(placed: PlacedDisplay): Promise<PlacedDisplay> {
    for (const { request, session } of [...this.monitors.values()]) {
      // One that fails stays known, and is tried again with the next change.
      if (session !== this.session) await this.add(request).catch(() => {});
    }
    return placed;
  }

  private async connect(): Promise<void> {
    if (this.device) return;
    const deadline = Date.now() + READY_MS;
    let state = 'is not installed';
    while (!this.device) {
      const device = this.native.open(DRIVER.INTERFACE);
      const answer = await device?.request(DRIVER.VERSION, undefined, VERSION_SIZE);
      if (device && answer?.status === 0) {
        const version = parseVersion(answer.output);
        if (version.protocol !== DRIVER.PROTOCOL) {
          device.close();
          throw new DisplayError('The monitor driver needs an update. Install it again.');
        }
        if (version.adapterStatus === 0) {
          this.device = device;
          this.session++;
          break;
        }
        state = `did not start (code ${version.adapterStatus.toString(16)})`;
      }
      device?.close();
      // A missing driver stays missing. One that is restarting is back within a moment.
      if (Date.now() >= deadline || (!device && this.monitors.size === 0)) {
        throw new DisplayError(`The monitor driver ${state}.`);
      }
      await sleep(100);
    }
  }

  private async add(request: MonitorRequest): Promise<PlacedDisplay> {
    const target = await this.plugIn(request);
    try {
      const placed = await this.settle(request, target);
      this.monitors.set(request.key, { request, target, session: this.session });
      return placed;
    } catch (error) {
      await this.send(DRIVER.REMOVE, encodeId(monitorId(request.key)));
      throw error;
    }
  }

  private async plugIn(request: MonitorRequest): Promise<TargetId> {
    const mode = pixels(request.mode);
    const { upright, sideways } = this.sizes.get(request.key) ?? {};
    const input = encodeAdd(monitorId(request.key), mode, request.name, isWide(mode) ? upright : sideways);
    const deadline = Date.now() + REPLUG_MS;
    for (;;) {
      if (!this.device) await this.connect();
      const device = this.device;
      if (!device) throw new DisplayError('The monitor driver is not running.');
      const { status, output } = await device.request(DRIVER.ADD, input, TARGET_SIZE);
      if (status === 0) return parseTarget(output);
      if (GONE.has(status)) {
        device.close();
        this.device = null;
      }
      if (status === NT.NAME_COLLISION)
        throw new DisplayError('Another copy of Xrra Display already shows this device.');
      if (status === NT.TOO_MANY_NODES) throw new DisplayError('Windows cannot take more monitors than there are now.');
      if (Date.now() >= deadline) throw failed('add a monitor', status);
      await sleep(100);
    }
  }

  private async change(request: MonitorRequest): Promise<PlacedDisplay> {
    const id = monitorId(request.key);
    const known = this.monitors.get(request.key);
    if (known?.session === this.session) {
      const { status, output } = await this.send(DRIVER.QUERY, encodeId(id), QUERY_SIZE);
      if (status === 0 && offers(parseQuery(output), pixels(request.mode))) {
        try {
          const placed = await this.settle(request, known.target);
          known.request = request;
          return placed;
        } catch (error) {
          if (!(error instanceof ModeMissing)) throw error;
        }
      }
      // Windows takes a size the monitor did not come with only when it is plugged in again.
      await this.send(DRIVER.REMOVE, encodeId(id));
    }
    return this.add(request);
  }

  private async settle(request: MonitorRequest, target: TargetId): Promise<PlacedDisplay> {
    await extend(this.native, target, true);
    await applyMode(this.native, target, pixels(request.mode));
    await applyScale(this.native, target, request.mode.scale);
    return { rect: await rectOf(this.native, target) };
  }

  /** Lets go of the handle if the driver behind it is gone. */
  private async send(code: number, input: Buffer, size = 0): Promise<{ status: number; output: Buffer }> {
    if (!this.device) return { status: NT.NOT_FOUND, output: Buffer.alloc(0) };
    const answer = await this.device.request(code, input, size);
    if (GONE.has(answer.status)) {
      this.device.close();
      this.device = null;
    }
    return answer;
  }
}

const failed = (action: string, status: number) =>
  new DisplayError(`The monitor driver could not ${action} (code ${status.toString(16)}).`);

/** In order of preference. */
export function createWindowsBackends(options: WindowsBackendOptions): DisplayBackend[] {
  const { native, resources, parsecSetups } = options;
  const parsec = new ParsecBackend({ native, setups: bundled(resources) ? undefined : parsecSetups });
  return [new XrraIddBackend(options), parsec];
}
