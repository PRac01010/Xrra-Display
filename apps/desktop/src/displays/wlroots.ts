import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Rect } from '@xrra/core';
import {
  type BackendStatus,
  type DisplayBackend,
  DisplayError,
  type MonitorRequest,
  type PlacedDisplay,
} from './types.ts';
import { execRunner, type Runner } from './x11.ts';

export interface WlOutput {
  name: string;
  /** x and y in the compositor's layout; w and h are the mode's pixels. */
  rect: Rect;
  scale: number;
}

export function parseSwayOutputs(json: string): WlOutput[] {
  const list = JSON.parse(json) as {
    name: string;
    rect?: { x: number; y: number; width: number; height: number };
    current_mode?: { width: number; height: number };
    scale?: number;
  }[];
  return list.map((o) => ({
    name: o.name,
    rect: {
      x: o.rect?.x ?? 0,
      y: o.rect?.y ?? 0,
      w: o.current_mode?.width ?? o.rect?.width ?? 0,
      h: o.current_mode?.height ?? o.rect?.height ?? 0,
    },
    scale: o.scale ?? 1,
  }));
}

export function parseHyprMonitors(json: string): WlOutput[] {
  const list = JSON.parse(json) as {
    name: string;
    x: number;
    y: number;
    width: number;
    height: number;
    scale?: number;
  }[];
  return list.map((o) => ({
    name: o.name,
    rect: { x: o.x, y: o.y, w: o.width, h: o.height },
    scale: o.scale ?? 1,
  }));
}

export type Compositor = 'sway' | 'hyprland';

export interface WlrootsBackendOptions {
  env?: NodeJS.ProcessEnv;
  run?: Runner;
}

const HYPR_PREFIX = 'XRRA-';

/** Headless outputs on Sway and Hyprland. */
export class WlrootsDisplayBackend implements DisplayBackend {
  readonly id = 'headless-output';
  readonly scaling = 'percent' as const;
  private readonly run: Runner;
  private readonly compositor: Compositor | null;
  /** Sway cannot name its outputs, so their names are written down to survive a crash. */
  private readonly stateFile: string | null;
  private readonly owned = new Map<string, string>();
  private cleaned = false;
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: WlrootsBackendOptions = {}) {
    const env = options.env ?? process.env;
    this.run = options.run ?? execRunner(env);
    this.compositor = env.SWAYSOCK ? 'sway' : env.HYPRLAND_INSTANCE_SIGNATURE ? 'hyprland' : null;
    this.stateFile =
      this.compositor === 'sway' && env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, 'xrra-sway-outputs') : null;
  }

  status(): Promise<BackendStatus> {
    return this.serial(async () => {
      if (!this.compositor)
        return { state: 'unavailable', detail: 'Extra screens on Wayland are only possible with Sway or Hyprland.' };
      try {
        await this.cleanup();
        await this.outputs();
      } catch (error) {
        return {
          state: 'unavailable',
          detail: `${this.compositor} did not answer: ${(error as Error).message.split('\n')[0]}`,
        };
      }
      const name = this.compositor === 'sway' ? 'Sway' : 'Hyprland';
      return { state: 'ready', detail: `Extra screens through ${name} are experimental.` };
    });
  }

  create(request: MonitorRequest): Promise<PlacedDisplay> {
    return this.serial(async () => {
      if (!this.compositor) throw new DisplayError('Sway or Hyprland is not running.');
      await this.cleanup();
      const existing = this.owned.get(request.key);
      if (existing) return this.configure(existing, request);
      const before = new Set((await this.outputs()).map((o) => o.name));
      if (this.compositor === 'sway') await this.sway('create_output');
      else await this.hypr('output', 'create', 'headless', `${HYPR_PREFIX}${++this.seq}`);
      const name = (await this.outputs()).find((o) => !before.has(o.name))?.name;
      if (!name) throw new DisplayError('The compositor did not create a new screen.');
      this.owned.set(request.key, name);
      try {
        await this.remember();
        return await this.configure(name, request);
      } catch (error) {
        await this.remove(name).catch(() => {});
        this.owned.delete(request.key);
        await this.remember();
        throw error;
      }
    });
  }

  update(request: MonitorRequest): Promise<PlacedDisplay> {
    return this.serial(async () => {
      const name = this.owned.get(request.key);
      if (!name) throw new DisplayError('That screen does not exist.');
      return this.configure(name, request);
    });
  }

  destroy(key: string): Promise<void> {
    return this.serial(async () => {
      const name = this.owned.get(key);
      if (!name) return;
      await this.remove(name);
      this.owned.delete(key);
      await this.remember();
    });
  }

  async dispose(): Promise<void> {
    for (const key of [...this.owned.keys()]) await this.destroy(key).catch(() => {});
  }

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const result = this.queue.then(job);
    this.queue = result.catch(() => {});
    return result;
  }

  private async cleanup(): Promise<void> {
    if (this.cleaned) return;
    const present = (await this.outputs()).map((o) => o.name);
    let stale: string[] = [];
    if (this.compositor === 'hyprland') stale = present.filter((n) => n.startsWith(HYPR_PREFIX));
    else if (this.stateFile) {
      const saved = await readFile(this.stateFile, 'utf8').catch(() => '');
      stale = saved.split('\n').filter((n) => n.startsWith('HEADLESS-') && present.includes(n));
    }
    for (const name of stale) await this.remove(name).catch(() => {});
    this.cleaned = true;
  }

  private async remember(): Promise<void> {
    if (this.stateFile) await writeFile(this.stateFile, [...this.owned.values()].join('\n')).catch(() => {});
  }

  private async outputs(): Promise<WlOutput[]> {
    return this.compositor === 'sway'
      ? parseSwayOutputs(await this.run('swaymsg', ['-r', '-t', 'get_outputs']))
      : parseHyprMonitors(await this.run('hyprctl', ['-j', 'monitors']));
  }

  private async configure(name: string, { mode }: MonitorRequest): Promise<PlacedDisplay> {
    const size = `${mode.pxW}x${mode.pxH}@${mode.hz}`;
    if (this.compositor === 'sway')
      await this.sway('output', name, 'resolution', `${size}Hz`, 'scale', String(mode.scale));
    else await this.hypr('keyword', 'monitor', `${name},${size},auto,${mode.scale}`);
    const output = (await this.outputs()).find((o) => o.name === name);
    if (!output) throw new DisplayError('The new screen disappeared while it was being set up.');
    // Everybody else counts in pixels, places too.
    const { rect, scale } = output;
    return { rect: { ...rect, x: Math.round(rect.x * scale), y: Math.round(rect.y * scale) } };
  }

  private async remove(name: string): Promise<void> {
    if (this.compositor === 'sway') await this.sway('output', name, 'unplug');
    else await this.hypr('output', 'remove', name);
  }

  private async sway(...args: string[]): Promise<void> {
    const reply = await this.run('swaymsg', ['-r', ...args]).catch((error: Error) => {
      throw new DisplayError(`Sway refused "${args.join(' ')}": ${error.message}`);
    });
    let results: { success?: boolean; error?: string }[];
    try {
      results = JSON.parse(reply);
    } catch {
      return;
    }
    const failed = results.find((r) => r.success === false);
    if (failed) throw new DisplayError(`Sway refused "${args.join(' ')}": ${failed.error ?? 'no reason given'}`);
  }

  /** hyprctl exits successfully even when it refuses; only "ok" means done. */
  private async hypr(...args: string[]): Promise<void> {
    const reply = (await this.run('hyprctl', args)).trim();
    if (reply !== 'ok') throw new DisplayError(`Hyprland refused "${args.join(' ')}": ${reply}`);
  }
}
