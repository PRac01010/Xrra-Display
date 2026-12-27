/**
 * Virtual monitors through Parsec's driver, for copies of the app that come without ours.
 * It only offers its own list of modes, so the picture may not fill the device.
 */
import { release } from 'node:os';
import type { Rect } from '@xrra/core';
import {
  type BackendStatus,
  type DisplayBackend,
  DisplayError,
  type MonitorRequest,
  type Place,
  type PlacedDisplay,
} from './types.ts';
import {
  applyMode,
  applyPlaces,
  applyScale,
  extend,
  pixels,
  Queue,
  rectOf,
  sleep,
  type Wish,
} from './windows-desktop.ts';
import { closestMode, guidBytes, parsePaths, same, sourceRect, type TargetId } from './windows-layout.ts';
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
  /** Where it stands while the place in `request` cannot be used. */
  makeshift: Place | null;
}

const isAt = (rect: Rect, place: Place): boolean => rect.x === place.x && rect.y === place.y;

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
  /** Which devices have been there together since the app started, and with which numbers. */
  private readonly groups = new Set<string>();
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
      const asked = JSON.stringify(known.request.mode);
      known.request = request;
      // The same again only means that other monitors changed. Another size chosen in the settings is respected.
      if (asked === JSON.stringify(request.mode)) await extend(this.native, known.target);
      else await this.fit(known);
      return this.placed(known);
    }
    await this.restore([...this.monitors.values()].filter(gone), known);
    return this.add(request);
  }

  /**
   * The driver drops its monitors when the keepalive pauses, as it does in sleep, and gives the next one the lowest
   * free number. Windows and Electron tell them apart by that number alone, so nobody may get one that is still
   * another device's: that device's monitor comes back first.
   */
  private async restore(lost: Monitor[], next?: Monitor): Promise<void> {
    // If the driver has restarted, the old handle is useless.
    if (lost.length === this.monitors.size) this.disconnect();
    const there = [...this.monitors.values()].filter((m) => !lost.includes(m)).map((m) => m.index);
    for (let index = 0; ; index++) {
      if (there.includes(index)) continue;
      const owner = lost.find((m) => m.index === index);
      if (!owner || owner === next) return;
      this.monitors.delete(owner.request.key);
      // One that fails is made anew when its device asks.
      await this.add(owner.request).catch(() => {});
    }
  }

  private async add(request: MonitorRequest): Promise<PlacedDisplay> {
    const device = this.connect();
    const before = new Set((await this.targets()).map((target) => target.id));
    let others: { monitor: Monitor; rect: Rect }[] = [];
    const { status, output } = await this.spaced(async () => {
      others = await this.standing();
      return device.request(PARSEC.ADD, Buffer.alloc(INPUT_SIZE), 4);
    });
    if (status !== 0)
      throw new DisplayError(`Parsec's display driver refused a monitor (code ${status.toString(16)}).`);
    const index = output.readUInt32LE();
    try {
      const target = await this.find(FIRST_TARGET + index, before);
      const monitor: Monitor = { request, index, target, makeshift: null };
      this.monitors.set(request.key, monitor);
      await this.fit(monitor);
      await this.arrange(monitor, others);
      return await this.placed(monitor);
    } catch (e) {
      this.monitors.delete(request.key);
      await this.remove(index).catch(() => {});
      if (this.monitors.size === 0) this.disconnect();
      throw e;
    }
  }

  /** Our monitors that are part of the desktop. */
  private async standing(): Promise<{ monitor: Monitor; rect: Rect }[]> {
    const active = await this.native.topology('active');
    const paths = parsePaths(active.paths);
    return [...this.monitors.values()].flatMap((monitor) => {
      const path = paths.find((p) => same(p.target, monitor.target));
      const rect = path && sourceRect(active, path);
      return rect ? [{ monitor, rect }] : [];
    });
  }

  /**
   * When a monitor joins, Windows gives all of them the sizes and places it remembers for their numbers. The numbers
   * depend on the order in which devices connect, so those can be the ones of another device.
   */
  private async arrange(added: Monitor, before: { monitor: Monitor; rect: Rect }[]): Promise<void> {
    const now = await this.standing();
    for (const { monitor, rect } of before) {
      const other = now.find((n) => n.monitor === monitor)?.rect;
      if (other && (other.w !== rect.w || other.h !== rect.h)) await this.fit(monitor).catch(() => {});
    }
    const group = now
      .map(({ monitor: { index, request } }) => `${index} ${request.key}`)
      .sort()
      .join();
    // This group Windows puts back by itself, and better: while one was away, the others closed the gap.
    if (this.groups.has(group)) return;
    this.groups.add(group);
    const wishes: Wish[] = before.map(({ monitor: { target, request, makeshift }, rect }) => {
      // One that is not where we left it has been moved by the person.
      const waits = makeshift && isAt(rect, makeshift);
      return { target, home: waits ? request.place : rect, now: rect };
    });
    await applyPlaces(this.native, [...wishes, { target: added.target, home: added.request.place }]);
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

  private async fit({ request, target }: Monitor): Promise<void> {
    const { source } = await extend(this.native, target);
    const name = this.native.sourceName(source);
    const mode = closestMode(name ? this.native.modes(name) : [], pixels(request.mode));
    if (mode) await applyMode(this.native, target, mode);
    await applyScale(this.native, target, request.mode.scale);
  }

  private async placed(monitor: Monitor): Promise<PlacedDisplay> {
    const rect = await rectOf(this.native, monitor.target);
    const { place } = monitor.request;
    monitor.makeshift = place && !isAt(rect, place) ? { x: rect.x, y: rect.y } : null;
    return { rect, makeshift: !!monitor.makeshift };
  }
}
