import { type DisplayInfo, modeFor, type Rect } from '@xrra/core';
import type { OpenScreen, ScreenRequest } from '../../../web/src/host/platform.ts';
import type { Target } from '../input/router.ts';
import {
  type BackendStatus,
  type DisplayBackend,
  DisplayError,
  type MonitorRequest,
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
}

interface Screen {
  request: ScreenRequest;
  open: OpenScreen;
  /** Set while the device has a monitor of its own. */
  backend: DisplayBackend | null;
  wanted: MonitorRequest | null;
  /** Size and scale the current capture was started with. */
  shape: string;
}

const APPEAR_MS = 8000;
const POLL_MS = 60;
/** Same limits as monitors we create ourselves: beyond them hardware decoders give up. */
const MAX_PIXELS = 36864 * 256;
const MAX_SIDE = 4096;

const shapeOf = (d: SystemDisplay): string => `${d.id}:${d.pixels.w}x${d.pixels.h}@${d.scale}`;
const near = (a: Rect, b: Rect): boolean =>
  Math.abs(a.x - b.x) <= 2 && Math.abs(a.y - b.y) <= 2 && Math.abs(a.w - b.w) <= 2 && Math.abs(a.h - b.h) <= 2;

/** Capture size for a copy: no larger than useful on that device, in steps so small changes do not restart it. */
export function copySize(display: Rect, deviceLong: number): { w: number; h: number } {
  const fit = Math.min(1, MAX_SIDE / Math.max(display.w, display.h), Math.sqrt(MAX_PIXELS / (display.w * display.h)));
  const step = [0.5, 0.75].find((s) => Math.max(display.w, display.h) * s >= deviceLong) ?? 1;
  const k = Math.min(fit, step);
  return { w: Math.floor((display.w * k) / 2) * 2, h: Math.floor((display.h * k) / 2) * 2 };
}

/** Gives every device the screen it asked for, and falls back to a copy when that is impossible. */
export class DisplayManager {
  private readonly screens = new Map<string, Screen>();
  private readonly turns = new Map<string, Promise<unknown>>();
  private statuses: BackendStatus[] = [];
  private rev = 0;

  constructor(
    private readonly backends: readonly DisplayBackend[],
    private readonly desktop: Desktop,
    private readonly changed: () => void,
  ) {}

  /** Asks every backend whether it can work now. */
  async check(): Promise<void> {
    this.statuses = await Promise.all(
      this.backends.map((b) =>
        b
          .status()
          .catch((e): BackendStatus => ({ state: 'unavailable', detail: e instanceof Error ? e.message : String(e) })),
      ),
    );
    this.changed();
  }

  /** The best news among the backends. */
  get status(): BackendStatus {
    const by = (state: BackendStatus['state']) => this.statuses.find((s) => s.state === state);
    return (
      by('ready') ??
      by('installable') ??
      this.statuses[0] ?? { state: 'unavailable', detail: 'Xrra Display is still looking at this computer.' }
    );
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
      if (request.prefs.mode === 'mirror') return this.copy(request);
      const i = this.statuses.findIndex((s) => s.state === 'ready');
      const backend = this.screens.get(request.key)?.backend ?? this.backends[i];
      if (!backend) return this.copy(request, this.status.detail);
      try {
        return await this.extend(request, backend);
      } catch (e) {
        await this.drop(request.key);
        const why = e instanceof DisplayError ? e.message : 'This computer would not add a monitor.';
        console.error('extend failed:', e);
        return this.copy(request, `${why} Showing a copy instead.`);
      }
    });
  }

  private async extend(request: ScreenRequest, backend: DisplayBackend): Promise<OpenScreen> {
    const wanted: MonitorRequest = {
      key: request.key,
      name: request.name,
      mode: modeFor(request.screen, request.prefs, backend.scaling),
    };
    const before = this.screens.get(request.key);
    let display: SystemDisplay | undefined;
    if (before?.backend && JSON.stringify(before.wanted) === JSON.stringify(wanted)) {
      // Unchanged, unless someone unplugged it in the system's settings. Another size chosen there is respected.
      display = this.find(before.open.displayId);
    }
    if (!display) {
      const placed = await (before?.backend ? backend.update(wanted) : backend.create(wanted)).catch((e) => {
        if (!before?.backend) throw e;
        // The old monitor may be beyond saving. A new one with the same identity gets the same place.
        return backend.destroy(request.key).then(() => backend.create(wanted));
      });
      display = await this.appear(placed);
    }
    return this.remember(request, display, backend, wanted, { w: display.pixels.w, h: display.pixels.h });
  }

  private async appear(placed: PlacedDisplay): Promise<SystemDisplay> {
    const end = Date.now() + APPEAR_MS;
    for (;;) {
      const found = this.desktop
        .displays()
        .find((d) =>
          placed.nativeId !== undefined ? d.id === String(placed.nativeId) : placed.rect && near(d.pixels, placed.rect),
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
    return this.remember(request, display, null, null, size, note);
  }

  private remember(
    request: ScreenRequest,
    display: SystemDisplay,
    backend: DisplayBackend | null,
    wanted: MonitorRequest | null,
    size: { w: number; h: number },
    note?: string,
  ): OpenScreen {
    const before = this.screens.get(request.key);
    const shape = shapeOf(display);
    const open: OpenScreen = {
      displayId: display.id,
      mode: backend ? 'extend' : 'mirror',
      ...size,
      fps: request.prefs.fps > 60 ? 120 : 60,
      rev: before?.shape === shape ? before.open.rev : ++this.rev,
      ...(note && { note }),
    };
    this.screens.set(request.key, { request, open, backend, wanted, shape });
    return open;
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
    return this.turn(key, () => this.drop(key));
  }

  /** Captures do not survive sleep or a locked screen on every system, so start them afresh. */
  refresh(): void {
    for (const s of this.screens.values()) s.shape = '';
    this.changed();
  }

  /** After the window crashed: devices that do not come back in time lose their monitor. */
  expire(ms: number): void {
    const old = [...this.screens];
    setTimeout(() => {
      for (const [key, s] of old) if (this.screens.get(key) === s) void this.close(key);
    }, ms).unref();
  }

  target(key: string): Target | null {
    const s = this.screens.get(key);
    const d = s && this.find(s.open.displayId);
    if (!d) return null;
    return this.desktop.inputUnits === 'points' ? { ...d.bounds, scale: 1 } : { ...d.pixels, scale: d.scale };
  }

  async dispose(): Promise<void> {
    this.screens.clear();
    await Promise.allSettled(this.backends.map((b) => b.dispose()));
  }
}
