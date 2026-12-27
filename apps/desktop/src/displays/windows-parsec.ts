/**
 * Virtual monitors through Parsec's driver, for copies of the app that come without ours.
 * It only offers its own list of modes, so the picture may not fill the device.
 */
import { release } from 'node:os';
import {
  type BackendStatus,
  type DisplayBackend,
  DisplayError,
  type MonitorRequest,
  type PlacedDisplay,
} from './types.ts';
import { applyMode, applyScale, extend, pixels, Queue, rectOf, sleep } from './windows-desktop.ts';
import { closestMode, guidBytes, parsePaths, same, type TargetId } from './windows-layout.ts';
import { type Device, loadNative, type Native } from './windows-native.ts';

export const PARSEC = {
  INTERFACE: guidBytes('00b41627-04c4-429e-a26e-0265cf50c8fa'),
  ADD: 0x22e004,
  REMOVE: 0x22a008,
  KEEP_ALIVE: 0x22a00c,
  VERSION: 0x22e010,
} as const;

const FIRST_TARGET = 0x100;
const INPUT_SIZE = 32;
const KEEP_ALIVE_MS = 100;
/** Parsec's own app spaces these out; closer together the driver mixes monitors up. */
const SPACING_MS = 3_000;
const ANSWER_MS = 30_000;
/** Windows 10 21H2, the oldest that Parsec's current driver is made for. */
const OLDEST_BUILD = 19044;

export interface ParsecOptions {
  native?: () => Native;
  /** Installs the driver. Without it, the driver is only used where it already is. */
  setup?: () => Promise<void>;
  system?: { arch: string; build: number };
}

interface Monitor {
  request: MonitorRequest;
  index: number;
  target: TargetId;
}

export class ParsecBackend implements DisplayBackend {
  readonly id = 'parsec-vdd';
  readonly scaling = 'percent';

  private readonly options: ParsecOptions;
  private loaded: Native | null = null;
  private device: Device | null = null;
  /** Its own handle, so that a slow request cannot hold up the keepalive. */
  private pulse: Device | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly monitors = new Map<string, Monitor>();
  private readonly queue = new Queue();
  private lastChange = 0;

  constructor(options: ParsecOptions = {}) {
    this.options = options;
  }

  async status(): Promise<BackendStatus> {
    if (process.platform !== 'win32' && !this.options.native) return this.absent();
    try {
      const device = this.native.open(PARSEC.INTERFACE);
      if (!device) return this.absent();
      device.close();
      return { state: 'ready', detail: "Uses Parsec's display driver. Pictures may not fill the device exactly." };
    } catch {
      return { state: 'unavailable', detail: "Parsec's display driver does not respond." };
    }
  }

  install(): Promise<void> {
    return this.queue.run(async () => {
      this.monitors.clear();
      this.disconnect();
      await this.options.setup?.();
      await this.answer();
    });
  }

  create(request: MonitorRequest): Promise<PlacedDisplay> {
    return this.queue.run(() => this.show(request));
  }

  update(request: MonitorRequest): Promise<PlacedDisplay> {
    return this.queue.run(async () => {
      if (!this.monitors.has(request.key)) throw new DisplayError('This monitor no longer exists.');
      return this.show(request);
    });
  }

  destroy(key: string): Promise<void> {
    return this.queue.run(async () => {
      const known = this.monitors.get(key);
      if (!known) return;
      this.monitors.delete(key);
      await this.remove(known.index);
      if (this.monitors.size === 0) this.disconnect();
    });
  }

  dispose(): Promise<void> {
    return this.queue.run(async () => {
      // Without the keepalive the driver drops everything within a second or so.
      this.monitors.clear();
      this.disconnect();
    });
  }

  private get native(): Native {
    this.loaded ??= (this.options.native ?? loadNative)();
    return this.loaded;
  }

  private absent(): BackendStatus {
    const no = (detail: string): BackendStatus => ({ state: 'unavailable', detail });
    // Our own driver is there and has said what is wrong. This one is not needed.
    if (!this.options.setup) return no('');
    const { arch, build } = this.options.system ?? {
      arch: process.arch,
      build: Number(release().split('.')[2]),
    };
    if (arch !== 'x64') return no("Parsec's free driver does not work with the processor of this computer.");
    if (build < OLDEST_BUILD) return no("Parsec's free driver needs Windows 10 version 21H2 or newer.");
    return {
      state: 'installable',
      detail:
        'Windows needs a driver to add monitors. Another company, Parsec, offers one for free. ' +
        "This downloads it from Parsec's website and installs it. Windows asks for your permission first.",
    };
  }

  private async show(request: MonitorRequest): Promise<PlacedDisplay> {
    const known = this.monitors.get(request.key);
    const there = await this.targets();
    const gone = (monitor: Monitor) => !there.some((target) => same(target, monitor.target));
    if (known && !gone(known)) {
      known.request = request;
      return this.settle(request, known.target);
    }
    await this.restore([...this.monitors.values()].filter(gone), known);
    return this.add(request);
  }

  /**
   * The driver drops its monitors when the keepalive pauses, as it does in sleep, and gives new ones the lowest free
   * number. Windows and Electron tell them apart by that number alone, so all must come back in the old order.
   */
  private async restore(lost: Monitor[], next?: Monitor): Promise<void> {
    // If the driver has restarted, the old handle is useless.
    if (lost.length === this.monitors.size) this.disconnect();
    const due = lost.filter((m) => !next || m.index <= next.index).sort((a, b) => a.index - b.index);
    for (const { request } of due) this.monitors.delete(request.key);
    for (const monitor of due) {
      // One that fails is made anew when its device asks.
      if (monitor !== next) await this.add(monitor.request).catch(() => {});
    }
  }

  private async add(request: MonitorRequest): Promise<PlacedDisplay> {
    const device = this.connect();
    const before = new Set((await this.targets()).map((target) => target.id));
    const { status, output } = await this.spaced(() => device.request(PARSEC.ADD, Buffer.alloc(INPUT_SIZE), 4));
    if (status !== 0)
      throw new DisplayError(`Parsec's display driver refused a monitor (code ${status.toString(16)}).`);
    const index = output.readUInt32LE();
    try {
      const target = await this.find(FIRST_TARGET + index, before);
      this.monitors.set(request.key, { request, index, target });
      return await this.settle(request, target);
    } catch (e) {
      this.monitors.delete(request.key);
      await this.remove(index).catch(() => {});
      if (this.monitors.size === 0) this.disconnect();
      throw e;
    }
  }

  /** A driver that was just installed takes a moment to start. */
  private async answer(): Promise<void> {
    const deadline = Date.now() + ANSWER_MS;
    while (Date.now() < deadline) {
      try {
        const device = this.native.open(PARSEC.INTERFACE);
        const request = device?.request(PARSEC.VERSION, Buffer.alloc(INPUT_SIZE), 4).finally(() => device.close());
        const answer = await Promise.race([request, sleep(ANSWER_MS / 6)]);
        if (answer?.status === 0) return;
      } catch {
        // Still starting.
      }
      await sleep(250);
    }
    throw new DisplayError(
      "Parsec's driver is installed but does not answer. Restart the computer, then open Xrra Display again.",
    );
  }

  private connect(): Device {
    if (this.device) return this.device;
    const device = this.native.open(PARSEC.INTERFACE);
    const pulse = this.native.open(PARSEC.INTERFACE);
    if (!device || !pulse) throw new DisplayError("Parsec's display driver is not installed.");
    this.device = device;
    this.pulse = pulse;
    const beat = () => void pulse.request(PARSEC.KEEP_ALIVE, Buffer.alloc(INPUT_SIZE), 4).catch(() => {});
    beat();
    this.timer = setInterval(beat, KEEP_ALIVE_MS);
    return device;
  }

  private disconnect(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.pulse?.close();
    this.device?.close();
    this.pulse = null;
    this.device = null;
  }

  private async remove(index: number): Promise<void> {
    const input = Buffer.alloc(INPUT_SIZE);
    input.writeUInt16BE(index);
    await this.spaced(async () => this.device?.request(PARSEC.REMOVE, input, 4));
  }

  private async spaced<T>(change: () => Promise<T>): Promise<T> {
    await sleep(Math.max(0, this.lastChange + SPACING_MS - performance.now()));
    try {
      return await change();
    } finally {
      this.lastChange = performance.now();
    }
  }

  private async targets(): Promise<TargetId[]> {
    return parsePaths((await this.native.topology('all')).paths)
      .filter((path) => path.available)
      .map((path) => path.target);
  }

  private async find(id: number, before: ReadonlySet<number>): Promise<TargetId> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const target = (await this.targets()).find((t) => t.id === id && !before.has(t.id));
      if (target) return target;
      await sleep(100);
    }
    throw new DisplayError("Parsec's display driver added a monitor, but Windows does not show it.");
  }

  private async settle(request: MonitorRequest, target: TargetId): Promise<PlacedDisplay> {
    const { source } = await extend(this.native, target);
    const name = this.native.sourceName(source);
    const mode = closestMode(name ? this.native.modes(name) : [], pixels(request.mode));
    if (mode) await applyMode(this.native, target, mode);
    await applyScale(this.native, target, request.mode.scale);
    return { rect: await rectOf(this.native, target) };
  }
}
