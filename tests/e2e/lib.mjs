import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../..', import.meta.url));

/** Whether a program is installed. */
export const has = (file) => (process.env.PATH ?? '').split(':').some((dir) => existsSync(join(dir, file)));

/** Playwright from this project if installed, otherwise the one the machine provides. */
export function playwright() {
  const require = createRequire(import.meta.url);
  return require('playwright');
}

/** Keeps this machine's own addresses away from a configured outbound proxy, which cannot reach back in. */
export function localEnv() {
  const list = [process.env.NO_PROXY ?? process.env.no_proxy, 'localhost', '127.0.0.1', lanAddress()]
    .filter(Boolean)
    .join(',');
  return { ...process.env, NODE_OPTIONS: '', NO_PROXY: list, no_proxy: list };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(what, fn, ms = 15_000, every = 100) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(every);
  }
  throw new Error(
    `Timed out waiting for ${what}. Last: ${last instanceof Error ? last.message : JSON.stringify(last)}`,
  );
}

/** First address other machines could use. Pages loaded from it are not a secure context, like on a tablet. */
export function lanAddress() {
  for (const list of Object.values(networkInterfaces()))
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  return '127.0.0.1';
}

export function startServer(port, env = {}) {
  const child = spawn(process.execPath, ['server/dist/main.mjs'], {
    cwd: root,
    env: { ...process.env, NODE_OPTIONS: '', PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => String(d).includes('listening') && resolve());
    child.once('exit', (c) => reject(new Error(`server exited with ${c}`)));
  });
  return {
    ready,
    stop: () => new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r).kill())),
  };
}

export class Stop extends Error {}

export class Results {
  /** `context` describes what was on screen, for a failed step. */
  constructor(context = async () => '') {
    this.context = context;
    this.failed = 0;
    this.count = 0;
  }
  /** `needed` steps stop the run when they fail, since everything after them would only time out. */
  async step(name, fn, needed = false) {
    this.count++;
    const t = Date.now();
    try {
      const note = await fn();
      console.log(`ok    ${name} (${Date.now() - t} ms)${note ? `  ${note}` : ''}`);
      return true;
    } catch (e) {
      this.failed++;
      console.log(
        `FAIL  ${name} (${Date.now() - t} ms)\n      ${e.message.split('\n').slice(0, 3).join(' ')}\n${await this.context()}`,
      );
      if (needed) throw new Stop();
      return false;
    }
  }
  /** An error outside of the steps. A test that ends with process.exit() would report success without this. */
  broke(e) {
    if (e instanceof Stop) return;
    this.count++;
    this.failed++;
    console.log(`FAIL  between two steps\n      ${e.stack}`);
  }
  finish() {
    console.log(`${this.count - this.failed}/${this.count} steps passed`);
    process.exitCode = this.failed ? 1 : 0;
  }
}

/** What the device shows, read from its video element. */
export const playing = (page) =>
  page.evaluate(() => {
    const v = document.querySelector('.stage video.picture:not(.arriving)');
    if (!v) return null;
    const q = v.getVideoPlaybackQuality?.();
    return { w: v.videoWidth, h: v.videoHeight, frames: q?.totalVideoFrames ?? 0, time: v.currentTime };
  });

export async function moving(page, ms = 15_000) {
  const first = await until('a picture', () => playing(page), ms);
  return until(
    'the picture to move',
    async () => {
      const now = await playing(page);
      return now && now.frames > first.frames + 5 && now;
    },
    ms,
  );
}
