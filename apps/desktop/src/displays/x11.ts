import { execFile } from 'node:child_process';
import type { Rect } from '@xrra/core';
import { near, overlaps, reachable } from './reach.ts';
import {
  type BackendStatus,
  type DisplayBackend,
  DisplayError,
  type MonitorRequest,
  type Place,
  type PlacedDisplay,
} from './types.ts';

/** Runs a program without a shell; resolves with stdout, rejects with what it printed. */
export type Runner = (command: string, args: string[]) => Promise<string>;

export const execRunner =
  (env: NodeJS.ProcessEnv): Runner =>
  (command, args) =>
    new Promise((resolve, reject) => {
      execFile(
        command,
        args,
        { env: { ...env, LC_ALL: 'C' }, timeout: 15_000, maxBuffer: 4 << 20 },
        (error, stdout, stderr) => {
          if (!error) resolve(stdout);
          else reject(Object.assign(new Error(stderr.trim() || error.message), { code: error.code }));
        },
      );
    });

export interface XrandrOutput {
  name: string;
  connected: boolean;
  primary: boolean;
  /** Null while the output is off. */
  rect: Rect | null;
  modes: string[];
  current: string | null;
}

export interface XrandrState {
  outputs: XrandrOutput[];
  maxW: number;
  maxH: number;
  /** Every mode name seen, including ones attached to no output (only listed by `--verbose`). */
  modeNames: string[];
}

const OUTPUT = /^(\S+) (connected|disconnected|unknown connection)( primary)?(?: (\d+)x(\d+)\+(-?\d+)\+(-?\d+))?/;
const VERBOSE_MODE = /^ {2}(\S+) \(0x[0-9a-f]+\)\s+[\d.]+MHz(.*)$/;
const QUERY_MODE = /^ {3}(\S+)\s+(\d+\.\d+.*)$/;

/** Reads `xrandr --query` or `xrandr --verbose`. */
export function parseXrandr(text: string): XrandrState {
  const state: XrandrState = { outputs: [], maxW: 32767, maxH: 32767, modeNames: [] };
  const names = new Set<string>();
  let output: XrandrOutput | undefined;
  for (const line of text.split(/\r?\n/)) {
    const max = /^Screen \d+:.*maximum (\d+) x (\d+)/.exec(line);
    if (max) {
      state.maxW = Number(max[1]);
      state.maxH = Number(max[2]);
      continue;
    }
    const head = OUTPUT.exec(line);
    if (head) {
      const [, name = '', connection, primary, w, h, x, y] = head;
      output = {
        name,
        connected: connection === 'connected',
        primary: !!primary,
        rect: w ? { x: Number(x), y: Number(y), w: Number(w), h: Number(h) } : null,
        modes: [],
        current: null,
      };
      state.outputs.push(output);
      continue;
    }
    const verbose = VERBOSE_MODE.exec(line);
    const mode = verbose ?? QUERY_MODE.exec(line);
    if (!mode || !output) continue;
    const [, name = '', flags = ''] = mode;
    names.add(name);
    if (!output.modes.includes(name)) output.modes.push(name);
    if (verbose ? flags.includes('*current') : flags.includes('*')) output.current = name;
  }
  state.modeNames = [...names];
  return state;
}

export interface XMonitor {
  name: string;
  primary: boolean;
  rect: Rect;
  outputs: string[];
}

/** Reads `xrandr --listmonitors`. */
export function parseListMonitors(text: string): XMonitor[] {
  const monitors: XMonitor[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*\d+:\s+\+?(\*?)(\S+)\s+(\d+)\/\d+x(\d+)\/\d+\+(-?\d+)\+(-?\d+)\s*(.*)$/.exec(line);
    if (!m) continue;
    const [, star, name = '', w, h, x, y, outputs = ''] = m;
    monitors.push({
      name,
      primary: star === '*',
      rect: { x: Number(x), y: Number(y), w: Number(w), h: Number(h) },
      outputs: outputs.split(/\s+/).filter(Boolean),
    });
  }
  return monitors;
}

export interface Modeline {
  clockMHz: number;
  /** Visible, sync start, sync end, total. */
  h: [number, number, number, number];
  v: [number, number, number, number];
}

/** VESA CVT with reduced blanking, except that any width is allowed (CVT rounds down to 8). */
export function cvtReducedBlanking(w: number, h: number, hz: number): Modeline {
  const lineUs = (1e6 / hz - 460) / h;
  const vsync = 6;
  const vblank = Math.max(Math.floor(460 / lineUs) + 1, 3 + vsync + 6);
  const htotal = w + 160;
  const vtotal = h + vblank;
  return {
    clockMHz: Math.round((htotal * vtotal * hz) / 1000) / 1000,
    h: [w, w + 48, w + 80, htotal],
    v: [h, h + 3, h + 3 + vsync, vtotal],
  };
}

const VIRTUAL = /^(dummy|virtual)/i;

/** Outputs that could become a new monitor, best first. */
export function spareOutputs(state: XrandrState): XrandrOutput[] {
  const virtual = (o: XrandrOutput): number => (VIRTUAL.test(o.name) ? 0 : 1);
  return (
    state.outputs
      // The dummy driver keeps reporting "connected" for an output that was used once and turned off.
      .filter((o) => !o.rect && (!o.connected || VIRTUAL.test(o.name)))
      .sort((a, b) => virtual(a) - virtual(b) || Number(a.connected) - Number(b.connected))
  );
}

const PREFIX = 'xrra-';

const same = (a: Place, b: Place): boolean => a.x === b.x && a.y === b.y;

/** A monitor of ours that needs a place. */
export interface Piece {
  w: number;
  h: number;
  /** Where it was the last time all was well. */
  home?: Place | undefined;
  now?: Place | undefined;
}

const fits = (r: Rect, max: XrandrState): boolean => r.x + r.w <= max.maxW && r.y + r.h <= max.maxH;

/** Sends each one home if that is free and next to another display. If not, it goes to the right edge, unless it is next to one already. */
export function arrange(displays: readonly Rect[], pieces: readonly Piece[], state: XrandrState): Rect[] {
  const taken = [...displays];
  const done = new Map<Piece, Rect>();
  const put = (p: Piece, r: Rect): void => {
    done.set(p, r);
    taken.push(r);
  };
  const at = (p: Piece, place: Place | undefined): Rect | undefined => {
    const r = place && { x: place.x, y: place.y, w: p.w, h: p.h };
    return r && fits(r, state) && !taken.some((t) => overlaps(t, r)) ? r : undefined;
  };
  const touches = (r: Rect): boolean => !taken.length || taken.some((t) => near(t, r));
  // Every one that is home may be the neighbour that another needs, so ask again.
  for (let more = true; more; ) {
    more = false;
    for (const p of pieces) {
      const home = done.has(p) ? undefined : at(p, p.home);
      if (!home || !touches(home)) continue;
      put(p, home);
      more = true;
    }
  }
  // From left to right, then from top to bottom, so that they keep their order. A new one comes last.
  const from = (p: Piece): Place => p.now ?? { x: state.maxW, y: 0 };
  for (const p of pieces.toSorted((a, b) => from(a).x - from(b).x || from(a).y - from(b).y)) {
    if (done.has(p)) continue;
    const last = taken.reduce((a, b) => (b.x + b.w > a.x + a.w ? b : a), { x: 0, y: 0, w: 0, h: 0 });
    const edge = { x: last.x + last.w, y: last.y, w: p.w, h: p.h };
    const now = at(p, p.now);
    put(p, now && (touches(now) || !fits(edge, state)) ? now : edge);
  }
  return pieces.map((p) => done.get(p) as Rect);
}

interface Owned {
  key: string;
  output: string;
  mode: string;
  w: number;
  h: number;
  hz: number;
  /** Where it belongs. */
  home: Place;
  /** Where we put it. When it is no longer there, the person has moved it. */
  put: Place;
}

const isAway = (m: Owned): boolean => !same(m.home, m.put);

/** A place for a new or changed monitor, and for others of ours that are not where they belong or are cut off. */
interface Plan {
  spot: Rect;
  others: { monitor: Owned; home: Place; now: Rect; to: Rect }[];
}

export interface X11BackendOptions {
  env?: NodeJS.ProcessEnv;
  run?: Runner;
}

export class X11DisplayBackend implements DisplayBackend {
  readonly id = 'xrandr';
  readonly scaling = 'none' as const;
  readonly arranges = true;
  private readonly env: NodeJS.ProcessEnv;
  private readonly run: Runner;
  private readonly owned = new Map<string, Owned>();
  private cleaned = false;
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: X11BackendOptions = {}) {
    this.env = options.env ?? process.env;
    this.run = options.run ?? execRunner(this.env);
  }

  status(): Promise<BackendStatus> {
    return this.serial(async () => {
      const no = (detail: string): BackendStatus => ({ state: 'unavailable', detail });
      if (this.env.XDG_SESSION_TYPE === 'wayland' || this.env.WAYLAND_DISPLAY)
        return no('This is a Wayland session, where X11 tools cannot add a screen; log in with "Xorg" to use this.');
      if (!this.env.DISPLAY) return no('There is no X11 desktop to add a screen to.');
      try {
        const state = await this.ready();
        if (!spareOutputs(state).length)
          return no(
            'The graphics driver has no spare video output to use as an extra screen; a dummy display plug or a virtual output is needed.',
          );
        return { state: 'ready', detail: 'A spare video output can be used as an extra screen.' };
      } catch (error) {
        if ((error as { code?: unknown }).code === 'ENOENT')
          return no('The "xrandr" program is missing; install it (package x11-xserver-utils).');
        return no(`The X server could not be asked about its screens: ${(error as Error).message.split('\n')[0]}`);
      }
    });
  }

  create(request: MonitorRequest): Promise<PlacedDisplay> {
    return this.serial(async () => {
      if (this.owned.has(request.key)) return this.change(request);
      const state = await this.ready();
      const candidates = spareOutputs(state).filter((o) => ![...this.owned.values()].some((m) => m.output === o.name));
      if (!candidates.length) throw new DisplayError('There is no spare video output left for another screen.');
      const { pxW: w, pxH: h, hz } = request.mode;
      const plan = await this.plan(state, request);

      let failure = '';
      for (const { name: output } of candidates) {
        const mode = this.modeName(w, h, hz);
        try {
          await this.addMode(output, mode, w, h, hz);
          const rect = await this.enable(output, mode, plan);
          const { key, place: home = plan.spot } = request;
          const monitor = { key, output, mode, w, h, hz, home, put: plan.spot };
          this.owned.set(key, monitor);
          return this.placed(monitor, rect, plan);
        } catch (error) {
          failure = (error as Error).message.split('\n')[0] ?? '';
          await this.attempt(['--output', output, '--off']);
          await this.removeMode(output, mode);
        }
      }
      throw new DisplayError(`The graphics driver refused to switch on a ${w}x${h} screen: ${failure}`);
    });
  }

  update(request: MonitorRequest): Promise<PlacedDisplay> {
    return this.serial(() => this.change(request));
  }

  destroy(key: string): Promise<void> {
    return this.serial(async () => {
      const monitor = this.owned.get(key);
      if (!monitor) return;
      try {
        await this.run('xrandr', ['--output', monitor.output, '--off']);
      } catch (error) {
        throw new DisplayError(`The extra screen could not be switched off: ${(error as Error).message}`);
      }
      await this.removeMode(monitor.output, monitor.mode);
      this.owned.delete(key);
    });
  }

  async dispose(): Promise<void> {
    for (const key of [...this.owned.keys()]) await this.destroy(key).catch(() => {});
  }

  private async change(request: MonitorRequest): Promise<PlacedDisplay> {
    const monitor = this.owned.get(request.key);
    if (!monitor) throw new DisplayError('That screen does not exist.');
    const state = await this.query();
    const now = state.outputs.find((o) => o.name === monitor.output)?.rect;
    const { pxW: w, pxH: h, hz } = request.mode;
    const plan = await this.plan(state, request, monitor);
    const { place: home = plan.spot } = request;
    if (now && w === monitor.w && h === monitor.h && hz === monitor.hz) {
      const stays = same(now, plan.spot) && plan.others.every((o) => same(o.now, o.to));
      const rect = stays ? now : await this.enable(monitor.output, monitor.mode, plan);
      Object.assign(monitor, { home, put: plan.spot });
      return this.placed(monitor, rect, plan);
    }
    const mode = this.modeName(w, h, hz);
    try {
      await this.addMode(monitor.output, mode, w, h, hz);
      const rect = await this.enable(monitor.output, mode, plan);
      await this.removeMode(monitor.output, monitor.mode);
      Object.assign(monitor, { mode, w, h, hz, home, put: plan.spot });
      return this.placed(monitor, rect, plan);
    } catch (error) {
      if (now) await this.attempt(['--output', monitor.output, '--mode', monitor.mode, '--pos', `${now.x}x${now.y}`]);
      await this.removeMode(monitor.output, mode);
      throw new DisplayError(`The screen could not be resized to ${w}x${h}: ${(error as Error).message}`);
    }
  }

  private placed(monitor: Owned, rect: Rect, { others }: Plan): PlacedDisplay {
    const away = others.filter(({ home, to }) => !same(home, to));
    return {
      rect,
      makeshift: isAway(monitor),
      others: away.map((o) => ({ key: o.monitor.key, place: { x: o.to.x, y: o.to.y } })),
    };
  }

  private async plan(state: XrandrState, request: MonitorRequest, monitor?: Owned): Promise<Plan> {
    const all = [...this.owned.values()];
    const where = (m: Owned | undefined): Rect | undefined =>
      state.outputs.find((o) => o.name === m?.output)?.rect ?? undefined;
    const { pxW: w, pxH: h } = request.mode;
    const outputs = all.map((m) => m.output);
    const displays = await this.activeRects(state, outputs);
    // One that may move is no neighbour to count on, or two of them could chase each other forever. One that only
    // turns counts, so that the others can stay.
    const turns = !!monitor && (monitor.w !== w || monitor.h !== h);
    const loose: Omit<Plan['others'][number], 'to'>[] = [];
    const settled: typeof loose = [];
    for (const m of all) {
      const now = where(m);
      if (!now || (m === monitor && !turns)) continue;
      const stayed = same(now, m.put);
      const away = stayed && isAway(m) && m !== monitor;
      (away ? loose : settled).push({ monitor: m, home: stayed ? m.home : now, now });
    }
    const reached = reachable(displays, [...displays, ...settled.map((m) => m.now)]);
    for (const other of settled) {
      if (other.monitor === monitor) continue;
      if (reached.has(other.now)) displays.push(other.now);
      else loose.push(other);
    }
    const pieces: Piece[] = loose.map(({ home, now }) => ({ w: now.w, h: now.h, home, now }));
    pieces.push({ w, h, home: request.place, now: where(monitor) });
    const rects = arrange(displays, pieces, state);
    if (!rects.every((r) => fits(r, state)))
      throw new DisplayError(`The desktop would grow past the graphics driver's limit of ${state.maxW}x${state.maxH}.`);
    const spot = rects.pop() as Rect;
    return { spot, others: loose.map((o, i) => ({ ...o, to: rects[i] as Rect })) };
  }

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const result = this.queue.then(job);
    this.queue = result.catch(() => {});
    return result;
  }

  private async query(): Promise<XrandrState> {
    return parseXrandr(await this.run('xrandr', ['--verbose']));
  }

  /** The current state, after removing anything a killed run left behind. */
  private async ready(): Promise<XrandrState> {
    const state = await this.query();
    if (this.cleaned) return state;
    this.cleaned = true;
    const stale = state.modeNames.filter((n) => n.startsWith(PREFIX));
    if (!stale.length) return state;
    for (const output of state.outputs) {
      if (output.current?.startsWith(PREFIX)) await this.attempt(['--output', output.name, '--off']);
      for (const mode of output.modes)
        if (mode.startsWith(PREFIX)) await this.attempt(['--delmode', output.name, mode]);
    }
    for (const mode of stale) await this.attempt(['--rmmode', mode]);
    return this.query();
  }

  private async activeRects(state: XrandrState, except: string[]): Promise<Rect[]> {
    const rects = state.outputs.flatMap((o) => (o.rect && !except.includes(o.name) ? [o.rect] : []));
    // Monitors defined by the user (split or virtual ones) need not match any output.
    const monitors = parseListMonitors(await this.run('xrandr', ['--listmonitors']).catch(() => ''));
    for (const m of monitors) if (!m.outputs.some((o) => except.includes(o))) rects.push(m.rect);
    return rects;
  }

  private modeName(w: number, h: number, hz: number): string {
    return `${PREFIX}${w}x${h}-${hz}-${process.pid}-${++this.seq}`;
  }

  private async addMode(output: string, name: string, w: number, h: number, hz: number): Promise<void> {
    const line = cvtReducedBlanking(w, h, hz);
    const timings = [line.clockMHz.toFixed(3), ...line.h.map(String), ...line.v.map(String)];
    await this.run('xrandr', ['--newmode', name, ...timings, '+hsync', '-vsync']);
    await this.run('xrandr', ['--addmode', output, name]);
  }

  private async enable(output: string, mode: string, { spot, others }: Plan): Promise<Rect> {
    const pos = ({ x, y }: Place): string => `${x}x${y}`;
    // All in one call, so that nothing overlaps in between.
    const moves = others.flatMap((o) => (same(o.now, o.to) ? [] : ['--output', o.monitor.output, '--pos', pos(o.to)]));
    await this.run('xrandr', [...moves, '--output', output, '--mode', mode, '--pos', pos(spot), '--rotate', 'normal']);
    for (const { monitor, home, to } of others) Object.assign(monitor, { home, put: to });
    const rect = (await this.query()).outputs.find((o) => o.name === output)?.rect;
    if (rect?.w !== spot.w || rect.h !== spot.h) throw new Error('the screen did not come on at the requested size');
    return rect;
  }

  private async removeMode(output: string, mode: string): Promise<void> {
    await this.attempt(['--delmode', output, mode]);
    await this.attempt(['--rmmode', mode]);
  }

  private async attempt(args: string[]): Promise<void> {
    await this.run('xrandr', args).catch(() => {});
  }
}
