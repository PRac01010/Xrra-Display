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
  type PlacedDisplay,
} from './types.ts';
import {
  applyMode,
  applyPlaces,
  applyScale,
  extend,
  ModeMissing,
  MonitorLost,
  pixels,
  Queue,
  rectOf,
  sleep,
  unplugged,
} from './windows-desktop.ts';
import { closestMode, guidBytes, parsePaths, placement, same, sourceRect, type TargetId } from './windows-layout.ts';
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
const CONNECT_MS = 5_000;
const STOPPED = "Parsec's display driver is on this computer but not running.";
const RESTART = 'Restarting the computer usually helps.';
/** How often a monitor is added that the driver drops again while it is set up. */
const TRIES = 3;
/** Windows 10 21H2, the oldest that Parsec's current driver is made for. */
const OLDEST_BUILD = 19044;

export interface ParsecOptions {
  native?: () => Native;
  /**
   * Install the driver, each in another version. The next one is for computers on which the one before does not start.
   * Without any, the driver is only used where it already is.
   */
  setups?: readonly (() => Promise<void>)[];
  system?: { arch: string; build: number };
}

interface Monitor {
  request: MonitorRequest;
  index: number;
  target: TargetId;
}

const isHome = ({ request: { place } }: Monitor, rect: Rect): boolean =>
  !place || (rect.x === place.x && rect.y === place.y);

export class ParsecBackend implements DisplayBackend {
  readonly id = 'parsec-vdd';
  readonly scaling = 'percent';

  private readonly options: ParsecOptions;
  private loaded: Native | null = null;
  private device: Device | null = null;
  private endPulse: (() => void) | null = null;
  private readonly monitors = new Map<string, Monitor>();
  private readonly queue = new Queue();
  private lastChange = 0;

  constructor(options: ParsecOptions = {}) {
    this.options = options;
  }

  async status(): Promise<BackendStatus> {
    if (process.platform !== 'win32' && !this.options.native) return this.absent(() => false);
    try {
      const device = this.native.open(PARSEC.INTERFACE);
      if (!device) return this.absent(() => this.native.known(PARSEC.INTERFACE));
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
      for (const [index, setup] of (this.options.setups ?? []).entries()) {
        try {
          await setup();
        } catch (error) {
          if (index === 0 || !(error instanceof DisplayError)) throw error;
          // The one before may only have been slow.
          if (await this.answers(0)) return;
          const reason = error.message.replace(' Nothing was changed.', '');
          throw new DisplayError(
            `Parsec's current driver did not start on this computer, so an older one was tried. ${reason}`,
          );
        }
        if (await this.answers(ANSWER_MS)) return;
      }
      throw new DisplayError(
        "Parsec's driver is installed but does not answer. Restart the computer, then open Xrra Display again.",
      );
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
      const before = await this.standing().catch(() => undefined);
      await this.remove(known.index);
      if (this.monitors.size === 0) return this.disconnect();
      // The monitor is gone, even if Windows does not let us look after the others.
      await unplugged(this.native, known.target)
        .then(() => this.arrange(before))
        .catch(() => {});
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

  private absent(known: () => boolean): BackendStatus {
    const no = (detail: string): BackendStatus => ({ state: 'unavailable', detail });
    // Our own driver is there and has said what is wrong. This one is not needed.
    if (!this.options.setups) return no('');
    const { arch, build } = this.options.system ?? {
      arch: process.arch,
      build: Number(release().split('.')[2]),
    };
    if (arch !== 'x64') return no("Parsec's free driver does not work with the processor of this computer.");
    if (build < OLDEST_BUILD) return no("Parsec's free driver needs Windows 10 version 21H2 or newer.");
    if (known())
      return {
        state: 'installable',
        detail:
          `${STOPPED} ${RESTART} You can also set it up again here: this downloads it from Parsec's website, ` +
          'and Windows asks for your permission first.',
      };
    return {
      state: 'installable',
      detail:
        'Windows needs a driver to add monitors. Another company, Parsec, offers one for free. ' +
        "This downloads it from Parsec's website and installs it. Windows asks for your permission first. " +
        'If that version does not start on this computer, an older one follows and Windows asks again.',
    };
  }

  private async show(request: MonitorRequest): Promise<PlacedDisplay> {
    for (let tries = 1; ; tries++) {
      try {
        return await this.showOnce(request);
      } catch (e) {
        if (!(e instanceof MonitorLost) || tries === TRIES) throw e;
      }
    }
  }

  private async showOnce(request: MonitorRequest): Promise<PlacedDisplay> {
    const known = this.monitors.get(request.key);
    const there = await this.targets();
    const gone = (monitor: Monitor) => !there.some((target) => same(target, monitor.target));
    if (known && !gone(known)) {
      const rect = (await this.standing()).get(known);
      const asked = JSON.stringify(known.request.mode);
      known.request = request;
      const home = rect && isHome(known, rect);
      // The same again only means that other monitors changed. Another size chosen in the settings is respected.
      if (!rect || asked !== JSON.stringify(request.mode)) {
        await this.fit(known);
        if (!home) await this.arrange();
      }
      // When one turns that is home, Windows moves it as needed, and that is its new home.
      return home ? { rect: await rectOf(this.native, known.target) } : this.placed(known);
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
      // Without a driver there is nothing to bring back, and no reason to wait for it again and again.
      await this.connect();
      this.monitors.delete(owner.request.key);
      // One that fails is made anew when its device asks.
      await this.add(owner.request).catch(() => {});
    }
  }

  private async add(request: MonitorRequest): Promise<PlacedDisplay> {
    const device = await this.connect();
    const before = new Set((await this.targets()).map((target) => target.id));
    let others = new Map<Monitor, Rect>();
    const { status, output } = await this.spaced(async () => {
      others = await this.standing();
      return device.request(PARSEC.ADD, Buffer.alloc(INPUT_SIZE), 4);
    });
    if (status !== 0) {
      if (this.monitors.size === 0) this.disconnect();
      throw new DisplayError(`Parsec's display driver refused a monitor (code ${status.toString(16)}).`);
    }
    const index = output.readUInt32LE();
    try {
      const target = await this.find(FIRST_TARGET + index, before);
      const monitor: Monitor = { request, index, target };
      this.monitors.set(request.key, monitor);
      await this.fit(monitor);
      await this.arrange(others, true);
      return await this.placed(monitor);
    } catch (e) {
      this.monitors.delete(request.key);
      await this.remove(index).catch(() => {});
      if (this.monitors.size === 0) this.disconnect();
      throw e;
    }
  }

  /** Our monitors that have their own part of the desktop. */
  private async standing(): Promise<Map<Monitor, Rect>> {
    const active = await this.native.topology('active');
    const paths = parsePaths(active.paths);
    const found = new Map<Monitor, Rect>();
    for (const monitor of this.monitors.values()) {
      const path = paths.find((p) => same(p.target, monitor.target));
      const rect = path && placement(paths, monitor.target) === 'extended' && sourceRect(active, path);
      if (rect) found.set(monitor, rect);
    }
    return found;
  }

  /**
   * When a monitor comes or goes, Windows gives the others the sizes and places it remembers for their numbers. The
   * numbers depend on the order in which devices connect, so those can be the ones of another device.
   */
  private async arrange(before = new Map<Monitor, Rect>(), joined = false): Promise<void> {
    for (const [monitor, { w, h }] of await this.standing()) {
      const was = before.get(monitor);
      if (was && (was.w !== w || was.h !== h)) await this.fit(monitor).catch(() => {});
    }
    const wishes = [...this.monitors.values()].map((monitor) => ({
      target: monitor.target,
      home: monitor.request.place,
      // One that waits for its place stays where it was when another comes. When one goes, that may be a gap.
      now: joined ? before.get(monitor) : undefined,
    }));
    await applyPlaces(this.native, wishes);
  }

  /** A driver that was just installed takes a moment to start. */
  private async answers(patienceMs: number): Promise<boolean> {
    for (const deadline = Date.now() + patienceMs; ; await sleep(250)) {
      try {
        const device = this.native.open(PARSEC.INTERFACE);
        const request = device?.request(PARSEC.VERSION, Buffer.alloc(INPUT_SIZE), 4).finally(() => device.close());
        const answer = await Promise.race([request, sleep(ANSWER_MS / 6)]);
        if (answer?.status === 0) return true;
      } catch {
        // Still starting.
      }
      if (Date.now() >= deadline) return false;
    }
  }

  private async connect(): Promise<Device> {
    if (this.device) return this.device;
    // Windows sometimes restarts the driver after sleep, and then lets nobody in for a moment.
    for (const deadline = Date.now() + CONNECT_MS; ; await sleep(250)) {
      try {
        this.device = await this.open();
        return this.device;
      } catch (e) {
        if (Date.now() >= deadline) throw e;
      }
    }
  }

  private async open(): Promise<Device> {
    const device = this.native.open(PARSEC.INTERFACE);
    if (!device)
      throw new DisplayError(
        this.native.known(PARSEC.INTERFACE) ? `${STOPPED} ${RESTART}` : "Parsec's display driver is not installed.",
      );
    try {
      const input = Buffer.alloc(INPUT_SIZE);
      this.endPulse = await this.native.repeat(PARSEC.INTERFACE, PARSEC.KEEP_ALIVE, input, KEEP_ALIVE_MS);
    } catch (e) {
      device.close();
      throw e;
    }
    return device;
  }

  private disconnect(): void {
    this.endPulse?.();
    this.device?.close();
    this.endPulse = null;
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
    // Better in another size than no monitor at all.
    const kept = (e: unknown) => {
      if (!(e instanceof ModeMissing)) throw e;
    };
    if (mode) await applyMode(this.native, target, mode).catch(kept);
    await applyScale(this.native, target, request.mode.scale);
  }

  private async placed(monitor: Monitor): Promise<PlacedDisplay> {
    const rect = await rectOf(this.native, monitor.target);
    const others = [...(await this.standing())].filter(([other, at]) => other !== monitor && !isHome(other, at));
    return {
      rect,
      makeshift: !isHome(monitor, rect),
      others: others.map(([{ request }, { x, y }]) => ({ key: request.key, place: { x, y } })),
    };
  }
}
