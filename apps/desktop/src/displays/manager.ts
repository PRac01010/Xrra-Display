import { type DisplayInfo, modeFor, type Rect } from '@xrra/core';
import type { OpenScreen, ScreenRequest } from '../../../web/src/host/platform.ts';
import type { Target } from '../input/router.ts';
import {
  type BackendStatus,
  type DisplayBackend,
  DisplayError,
  type MonitorRequest,
  type Place,
  type PlacedDisplay,
} from './types.ts';

/** A monitor as the running system reports it. */
export interface SystemDisplay {
  id: string;
  name: string;
  primary: boolean;
  /** In the units the system lays windows out in. */
  bounds: Rect;
  /** Size and place in real pixels. */
  pixels: Rect;
  scale: number;
}

export interface Desktop {
  displays(): SystemDisplay[];
  /** Input positions are points on macOS and pixels everywhere else. */
  readonly inputUnits: 'points' | 'pixels';
  /** A running capture finds its monitor by its position in the list, so any change of the list can redirect it. */
  readonly capturesByPosition?: boolean;
}

interface Screen {
  request: ScreenRequest;
  open: OpenScreen;
  /** Set while the device has a monitor of its own. */
  backend: DisplayBackend | null;
  wanted: MonitorRequest | null;
  /** What the current capture was started with. */
  shape: string;
  /** Its true size while the system describes it as `as`, and how far off the reported place is. */
  exact: { w: number; h: number; dx: number; dy: number; as: string } | null;
  /** Where it stands because its old place cannot be used. Not a place to remember. */
  makeshift: Place | null;
}

/** So that a monitor the system will not have is not tried again with every change of the desktop. */
interface Failure {
  wanted: string;
  note: string;
  until: number;
  tries: number;
}

const APPEAR_MS = 8000;
const POLL_MS = 60;
/** Between attempts to add a monitor that failed, doubling each time. */
const PAUSE_MS = 60_000;
const MAX_PAUSE_MS = 30 * 60_000;
/** For the device. What a backend says about its setup belongs to the button in the app's window. */
const SETUP_NOTE =
  'This shows a copy of a screen. To use it as an extra one, open Xrra Display on the computer and click Set it up.';
/** Same limits as monitors we create ourselves: beyond them hardware decoders give up. */
const MAX_PIXELS = 36864 * 256;
const MAX_SIDE = 4096;

const statusOf = (backend: DisplayBackend): Promise<BackendStatus> =>
  backend.status().catch((e) => ({ state: 'unavailable', detail: e instanceof Error ? e.message : String(e) }));

const shapeOf = (d: SystemDisplay): string => `${d.id}:${d.pixels.w}x${d.pixels.h}@${d.scale}`;
/** On Windows, Chromium converts pixels to its own units and back and rounds the size up both times. */
export const matches = (d: SystemDisplay, r: Rect): boolean => {
  const slack = 2 + 2 * d.scale;
  return (
    Math.abs(d.pixels.x - r.x) <= 2 &&
    Math.abs(d.pixels.y - r.y) <= 2 &&
    Math.abs(d.pixels.w - r.w) <= slack &&
    Math.abs(d.pixels.h - r.h) <= slack
  );
};

/** Capture size for a copy, and how much of it is useful on that device, in steps that encoders like. */
export function copySize(display: Rect, deviceLong: number): { w: number; h: number; maxPixels: number } {
  const fit = Math.min(1, MAX_SIDE / Math.max(display.w, display.h), Math.sqrt(MAX_PIXELS / (display.w * display.h)));
  const step = [0.5, 0.75].find((s) => Math.max(display.w, display.h) * s >= deviceLong) ?? 1;
  const even = (n: number, k: number): number => Math.floor((n * k) / 2) * 2;
  const k = Math.min(fit, step);
  return { w: even(display.w, fit), h: even(display.h, fit), maxPixels: even(display.w, k) * even(display.h, k) };
}

/** Where each device's monitor was last. */
export interface Places {
  get(key: string): Place | undefined;
  set(key: string, place: Place): void;
}

/** Gives every device the screen it asked for, and falls back to a copy when that is impossible. */
export class DisplayManager {
  private readonly screens = new Map<string, Screen>();
  private readonly turns = new Map<string, Promise<unknown>>();
  private readonly failures = new Map<string, Failure>();
  private statuses: BackendStatus[] = [];
  private rev = 0;
  /** How many monitors are being made or changed. Until that is done, their place may only be a makeshift one. */
  private placing = 0;
  private noteLater = false;
  /** The displays when the desktop was last looked at. */
  private seen: string[] = [];
  /** Where monitors went when another display left. The system closed the gap then, not the person. */
  private readonly pushed = new Map<string, Place>();

  constructor(
    private readonly backends: readonly DisplayBackend[],
    private readonly desktop: Desktop,
    private readonly changed: () => void,
    private readonly places: Places = new Map(),
  ) {}

  /** Asks every backend whether it can work now. */
  async check(): Promise<void> {
    this.failures.clear();
    this.statuses = await Promise.all(this.backends.map(statusOf));
    this.changed();
  }

  /** A driver can stop for good while the app runs. Then its setup has to be offered again. */
  private async doubt(backend: DisplayBackend): Promise<void> {
    const status = await statusOf(backend);
    if (status.state === 'ready') return;
    this.statuses = this.statuses.map((old, i) => (this.backends[i] === backend ? status : old));
    this.changed();
  }

  /** The best news among the backends. */
  get status(): BackendStatus {
    const by = (state: BackendStatus['state']) => this.statuses.find((s) => s.state === state);
    return (
      by('ready') ??
      by('installable') ?? {
        state: 'unavailable',
        detail:
          this.statuses
            .map((s) => s.detail)
            .filter(Boolean)
            .join(' ') || 'Xrra Display is still looking at this computer.',
      }
    );
  }

  /** Set when a better backend than the one in use only needs its setup. */
  get installable(): BackendStatus | undefined {
    const first = this.statuses.find((s) => s.state !== 'unavailable');
    return first?.state === 'installable' ? first : undefined;
  }

  async install(): Promise<void> {
    const i = this.statuses.findIndex((s) => s.state === 'installable');
    try {
      await this.backends[i]?.install?.();
    } finally {
      await this.check();
    }
  }

  get count(): number {
    return this.screens.size;
  }

  list(): DisplayInfo[] {
    return this.desktop.displays().map((d) => ({
      id: d.id,
      name: d.name.slice(0, 120),
      x: Math.round(d.bounds.x),
      y: Math.round(d.bounds.y),
      w: Math.round(d.bounds.w),
      h: Math.round(d.bounds.h),
      primary: d.primary,
    }));
  }

  /** One thing at a time per device; different devices do not wait for each other. */
  private turn<T>(key: string, work: () => Promise<T>): Promise<T> {
    const mine = (this.turns.get(key) ?? Promise.resolve()).then(work, work);
    const settled = mine.catch(() => {});
    this.turns.set(key, settled);
    settled.then(() => {
      if (this.turns.get(key) === settled) this.turns.delete(key);
    });
    return mine;
  }

  open(request: ScreenRequest): Promise<OpenScreen> {
    return this.turn(request.key, async () => {
      const { key } = request;
      if (request.prefs.mode === 'mirror') {
        this.failures.delete(key);
        return this.copy(request);
      }
      const i = this.statuses.findIndex((s) => s.state === 'ready');
      const current = this.screens.get(key)?.backend;
      const backend = current ?? this.backends[i];
      if (!backend) {
        const { state, detail } = this.status;
        return this.copy(request, state === 'installable' ? SETUP_NOTE : detail);
      }
      const wanted: MonitorRequest = {
        key,
        name: request.name,
        mode: modeFor(request.screen, request.prefs, backend.scaling),
      };
      const text = JSON.stringify(wanted);
      const failure = this.failures.get(key);
      const again = failure?.wanted === text ? failure : undefined;
      if (!current && again && Date.now() < again.until) return this.copy(request, again.note);
      this.placing++;
      try {
        const open = await this.extend(request, backend, wanted);
        this.failures.delete(key);
        return open;
      } catch (e) {
        console.error('extend failed:', e);
        // It may exist all the same, just not where it was expected.
        await this.drop(key).catch(() => {});
        await backend.destroy(key).catch(() => {});
        await this.doubt(backend);
        const why = e instanceof DisplayError ? e.message : 'This computer would not add a monitor.';
        const note = `${why} Showing a copy instead.`;
        const tries = (again?.tries ?? 0) + 1;
        const until = Date.now() + Math.min(MAX_PAUSE_MS, PAUSE_MS * 2 ** (tries - 1));
        this.failures.set(key, { wanted: text, note, until, tries });
        return this.copy(request, note);
      } finally {
        this.placing--;
        if (this.noteLater) this.notePlaces();
      }
    });
  }

  private async extend(request: ScreenRequest, backend: DisplayBackend, wanted: MonitorRequest): Promise<OpenScreen> {
    const before = this.screens.get(request.key);
    let exact = before?.exact ?? null;
    let makeshift = before?.makeshift ?? null;
    const stands = (d: SystemDisplay): boolean => d.pixels.x === makeshift?.x && d.pixels.y === makeshift.y;
    let display: SystemDisplay | undefined;
    if (before?.backend && JSON.stringify(before.wanted) === JSON.stringify(wanted)) {
      // Unchanged, unless someone unplugged it in the system's settings. Another size chosen there is respected.
      display = this.find(before.open.displayId);
    }
    // With other displays around, its own place may be of use again.
    if (!display || stands(display)) {
      const { places } = this;
      const asked: MonitorRequest = {
        ...wanted,
        // Always the latest: a backend may arrange this monitor again when others come or go.
        get place() {
          return places.get(request.key);
        },
      };
      const create = () => backend.create(asked);
      const placed = await (before?.backend ? backend.update(asked) : create()).catch((e) => {
        if (!before?.backend) throw e;
        // The old monitor may be beyond saving. A new one with the same identity gets the same place.
        return backend.destroy(request.key).then(create);
      });
      for (const { key, place } of placed.others ?? []) {
        const other = this.screens.get(key);
        if (other) other.makeshift = place;
      }
      display = await this.appear(placed);
      const { rect } = placed;
      const { x, y } = display.pixels;
      exact = rect ? { w: rect.w, h: rect.h, dx: rect.x - x, dy: rect.y - y, as: shapeOf(display) } : null;
      makeshift = placed.makeshift ? { x, y } : null;
    }
    const { w, h } = exact?.as === shapeOf(display) ? exact : display.pixels;
    return this.remember(request, display, { backend, wanted, exact, makeshift }, { w, h });
  }

  private async appear(placed: PlacedDisplay): Promise<SystemDisplay> {
    const end = Date.now() + APPEAR_MS;
    for (;;) {
      const found = this.desktop
        .displays()
        .find((d) =>
          placed.nativeId !== undefined ? d.id === String(placed.nativeId) : placed.rect && matches(d, placed.rect),
        );
      if (found) return found;
      if (Date.now() > end) throw new DisplayError('The new monitor did not show up.');
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }

  private async copy(request: ScreenRequest, note?: string): Promise<OpenScreen> {
    if (this.screens.get(request.key)?.backend) await this.drop(request.key);
    const own = new Set([...this.screens.values()].filter((s) => s.backend).map((s) => s.open.displayId));
    const all = this.desktop.displays();
    const display =
      all.find((d) => d.id === request.prefs.source) ??
      all.find((d) => d.primary) ??
      all.find((d) => !own.has(d.id)) ??
      all[0];
    if (!display) throw new DisplayError('There is no display to copy.');
    const { screen } = request;
    const size = copySize(display.pixels, Math.max(screen.w, screen.h) * screen.dpr);
    return this.remember(request, display, { backend: null, wanted: null, exact: null, makeshift: null }, size, note);
  }

  private remember(
    request: ScreenRequest,
    display: SystemDisplay,
    own: Pick<Screen, 'backend' | 'wanted' | 'exact' | 'makeshift'>,
    size: Pick<OpenScreen, 'w' | 'h' | 'maxPixels'>,
    note?: string,
  ): OpenScreen {
    const before = this.screens.get(request.key);
    const all = this.desktop.capturesByPosition ? this.desktop.displays() : [];
    const shape = [shapeOf(display), ...all.map((d) => (d.primary ? `(${d.id})` : d.id))].join(' ');
    // Two copies of the same display can share one capture.
    const same = before?.shape === shape ? before : [...this.screens.values()].find((s) => s.shape === shape);
    const open: OpenScreen = {
      displayId: display.id,
      mode: own.backend ? 'extend' : 'mirror',
      ...size,
      fps: request.prefs.fps > 60 ? 120 : 60,
      rev: same?.open.rev ?? ++this.rev,
      ...(note && { note }),
    };
    this.screens.set(request.key, { request, open, shape, ...own });
    return open;
  }

  /** Call when the desktop has settled after a change: the person may have moved a monitor. */
  notePlaces(): void {
    this.noteLater = this.placing > 0;
    if (this.noteLater) return;
    const ids = this.desktop.displays().map((d) => d.id);
    const left = this.seen.some((id) => !ids.includes(id));
    this.seen = ids;
    for (const [key, s] of this.screens) {
      const d = s.backend && this.find(s.open.displayId);
      if (!d) continue;
      if (left && this.places.get(key)) this.pushed.set(key, d.pixels);
      const pushed = this.pushed.get(key);
      if (pushed?.x === d.pixels.x && pushed.y === d.pixels.y) continue;
      this.pushed.delete(key);
      const { x, y } = d.pixels;
      if (s.makeshift?.x !== x || s.makeshift.y !== y) this.places.set(key, { x, y });
    }
  }

  private find(id: string): SystemDisplay | undefined {
    return this.desktop.displays().find((d) => d.id === id);
  }

  private async drop(key: string): Promise<void> {
    const s = this.screens.get(key);
    this.screens.delete(key);
    await s?.backend?.destroy(key);
  }

  close(key: string): Promise<void> {
    return this.turn(key, () => {
      this.failures.delete(key);
      return this.drop(key);
    });
  }

  /** Captures do not survive sleep or a locked screen on every system, so start them afresh. */
  refresh(): void {
    this.failures.clear();
    for (const s of this.screens.values()) s.shape = '';
    this.changed();
  }

  /** After the window crashed: devices that do not come back in time lose their monitor. */
  expire(ms: number): void {
    const old = [...this.screens];
    setTimeout(() => {
      for (const [key, s] of old) if (this.screens.get(key) === s) void this.close(key).then(this.changed);
    }, ms).unref();
  }

  target(key: string): Target | null {
    const s = this.screens.get(key);
    const d = s && this.find(s.open.displayId);
    if (!d) return null;
    if (this.desktop.inputUnits === 'points') return { ...d.bounds, scale: 1 };
    const { x, y, w, h } = d.pixels;
    const e = s.exact?.as === shapeOf(d) ? s.exact : { w, h, dx: 0, dy: 0 };
    return { x: x + e.dx, y: y + e.dy, w: e.w, h: e.h, scale: d.scale };
  }

  async dispose(): Promise<void> {
    this.screens.clear();
    await Promise.allSettled(this.backends.map((b) => b.dispose()));
  }
}
