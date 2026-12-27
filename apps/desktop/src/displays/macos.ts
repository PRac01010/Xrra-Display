import type { DisplayMode, Scaling } from '@xrra/core';
import { askHelper, Helper, type Message } from './macos-helper.ts';
import {
  type BackendStatus,
  type DisplayBackend,
  DisplayError,
  type MonitorRequest,
  type PlacedDisplay,
} from './types.ts';

export interface MacDisplayOptions {
  /** A monitor's process died and a new one took its place, with a new number. */
  onReplaced?(key: string, placed: PlacedDisplay): void;
  /** A monitor is gone and could not be brought back. */
  onLost?(key: string, error: DisplayError): void;
  /** Longest wait for one answer. macOS may be waiting for the person to answer a question. */
  answerMs?: number;
  /** Pause between attempts, long enough for macOS to forget the previous one. */
  retryMs?: number;
}

/** A refusal comes at once and usually means macOS still holds on to the monitor's previous life. */
const REFUSED_ATTEMPTS = 5;
const SAME_IDENTITY = 3;
/** Every other failure has already waited many seconds. */
const OTHER_ATTEMPTS = 2;
const REVIVALS = 3;
const REVIVAL_WINDOW_MS = 60_000;

const UNSUPPORTED = 'This version of macOS does not let apps add a monitor. Mirroring still works.';
const SENTENCES: Record<string, string> = {
  unsupported: UNSUPPORTED,
  offline:
    'macOS did not switch the new monitor on. If it is asking whether to extend or mirror, choose Extend, then try again.',
  mirrored: 'macOS keeps mirroring onto the new monitor instead of extending the desktop.',
  mode: 'macOS would not use the size this device needs.',
};

class HelperError extends DisplayError {
  readonly code: string;
  constructor(code: string, detail: string) {
    super(SENTENCES[code] ?? 'macOS would not add a monitor.', { cause: detail });
    this.code = code;
  }
}

/** One monitor and the process that owns it. When either goes, so does the other. */
class Monitor {
  readonly key: string;
  private readonly helper: Helper;
  private readonly answerMs: number;
  private readonly waiting = new Map<number, { resolve(answer: Message): void; reject(error: DisplayError): void }>();
  private lastId = 0;

  constructor(path: string, key: string, answerMs: number, onClosed: (monitor: Monitor, reason: string) => void) {
    this.key = key;
    this.answerMs = answerMs;
    let gone = '';
    this.helper = new Helper(path, ['display'], {
      message: (message) => {
        if (typeof message.gone === 'string') gone = message.gone;
        if (typeof message.id !== 'number') return;
        const waiting = this.waiting.get(message.id);
        this.waiting.delete(message.id);
        waiting?.resolve(message);
      },
      closed: (reason) => {
        for (const waiting of this.waiting.values()) waiting.reject(new HelperError('closed', gone || reason));
        this.waiting.clear();
        onClosed(this, gone || reason);
      },
    });
  }

  create(request: MonitorRequest, identity: number): Promise<PlacedDisplay> {
    return this.ask({ op: 'create', key: request.key, name: request.name, identity, ...size(request.mode) });
  }

  resize(mode: DisplayMode): Promise<PlacedDisplay> {
    return this.ask({ op: 'update', ...size(mode) });
  }

  stop(): Promise<void> {
    return this.helper.stop();
  }

  private async ask(message: Message): Promise<PlacedDisplay> {
    if (!this.helper.running) throw new HelperError('closed', 'not running');
    const id = ++this.lastId;
    const timer = setTimeout(() => this.helper.kill('gave no answer'), this.answerMs);
    try {
      const answer = await new Promise<Message>((resolve, reject) => {
        this.waiting.set(id, { resolve, reject });
        this.helper.send({ ...message, id });
      });
      if (typeof answer.error === 'string') throw new HelperError(answer.error, String(answer.detail ?? answer.error));
      if (typeof answer.display !== 'number' || answer.display <= 0)
        throw new HelperError('garbled', 'no display number');
      return { nativeId: answer.display };
    } finally {
      clearTimeout(timer);
    }
  }
}

const size = (mode: DisplayMode): Message => ({
  w: mode.logicalW,
  h: mode.logicalH,
  pxW: mode.pxW,
  pxH: mode.pxH,
  hz: mode.hz,
});

/** Monitors made by macOS itself, through the private `CGVirtualDisplay` classes. Needs no permission. */
export class MacDisplayBackend implements DisplayBackend {
  readonly id = 'cgvirtualdisplay';
  readonly scaling: Scaling = 'retina';
  private readonly path: string;
  private readonly options: MacDisplayOptions;
  /** What the app wants to exist, whether or not it does at this moment. */
  private readonly wanted = new Map<string, MonitorRequest>();
  private readonly live = new Map<string, Monitor>();
  private readonly identities = new Map<string, number>();
  private readonly revivals = new Map<string, number[]>();
  private opening: Monitor | null = null;
  private last: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(helperPath: string, options: MacDisplayOptions = {}) {
    this.path = helperPath;
    this.options = options;
  }

  async status(): Promise<BackendStatus> {
    try {
      const probe = await askHelper(this.path, ['probe']);
      return typeof probe.missing === 'string'
        ? { state: 'unavailable', detail: UNSUPPORTED }
        : { state: 'ready', detail: 'This Mac can add monitors.' };
    } catch {
      return { state: 'unavailable', detail: 'Part of Xrra Display is missing or damaged. Install the app again.' };
    }
  }

  create(request: MonitorRequest): Promise<PlacedDisplay> {
    return this.inTurn(async () => {
      if (this.disposed) throw new DisplayError('Xrra Display is closing.');
      this.wanted.set(request.key, request);
      const monitor = this.live.get(request.key);
      if (monitor) {
        try {
          return await monitor.resize(request.mode);
        } catch {
          // Larger than it was made for, or its process is gone. A new one takes its place.
          this.live.delete(request.key);
          await monitor.stop();
        }
      }
      try {
        return await this.open(request);
      } catch (error) {
        this.wanted.delete(request.key);
        throw error;
      }
    });
  }

  update(request: MonitorRequest): Promise<PlacedDisplay> {
    return this.create(request);
  }

  destroy(key: string): Promise<void> {
    this.abandon(key);
    return this.inTurn(async () => {
      this.wanted.delete(key);
      this.revivals.delete(key);
      const monitor = this.live.get(key);
      this.live.delete(key);
      await monitor?.stop();
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.opening) this.abandon(this.opening.key);
    const monitors = [...this.live.values()];
    this.wanted.clear();
    this.live.clear();
    await Promise.all([...monitors.map((monitor) => monitor.stop()), this.last]);
  }

  /** Two monitors changing the desktop at once confuse macOS, so everything happens one at a time. */
  private inTurn<T>(task: () => Promise<T>): Promise<T> {
    const run = this.last.then(task);
    this.last = run.catch(() => {});
    return run;
  }

  /** Ends an attempt that is still under way, instead of waiting for it to finish. */
  private abandon(key: string): void {
    if (this.opening?.key !== key) return;
    this.wanted.delete(key);
    void this.opening.stop();
  }

  private async open(request: MonitorRequest): Promise<PlacedDisplay> {
    const { key } = request;
    let identity = this.identities.get(key) ?? 0;
    for (let attempt = 1; ; attempt++) {
      const monitor = new Monitor(this.path, key, this.options.answerMs ?? 45_000, (it, why) => this.closed(it, why));
      this.opening = monitor;
      try {
        const placed = await monitor.create(request, identity);
        if (!this.wanted.has(key)) throw new DisplayError('The monitor was removed before it was ready.');
        this.live.set(key, monitor);
        this.identities.set(key, identity);
        return placed;
      } catch (error) {
        await monitor.stop();
        const code = error instanceof HelperError ? error.code : '';
        const allowed = code === 'unsupported' ? 1 : code === 'refused' ? REFUSED_ATTEMPTS : OTHER_ATTEMPTS;
        if (!this.wanted.has(key) || attempt >= allowed) throw error;
        // macOS remembers choices per monitor. One it was told to keep off never comes up again
        // under the same identity.
        if (code !== 'refused' || attempt >= SAME_IDENTITY) this.identities.set(key, ++identity);
        await new Promise((resolve) => setTimeout(resolve, this.options.retryMs ?? 2000));
        if (!this.wanted.has(key)) throw error;
      } finally {
        this.opening = null;
      }
    }
  }

  private closed(monitor: Monitor, reason: string): void {
    const { key } = monitor;
    if (this.live.get(key) !== monitor) return;
    this.live.delete(key);
    const now = Date.now();
    const recent = [...(this.revivals.get(key) ?? []).filter((at) => now - at < REVIVAL_WINDOW_MS), now];
    this.revivals.set(key, recent);
    void this.inTurn(async () => {
      const request = this.wanted.get(key);
      if (!request || this.live.has(key)) return;
      try {
        if (recent.length > REVIVALS) throw new DisplayError('macOS keeps removing this monitor.', { cause: reason });
        const placed = await this.open(request);
        this.options.onReplaced?.(key, placed);
      } catch (error) {
        if (!this.wanted.delete(key)) return;
        this.options.onLost?.(key, error instanceof DisplayError ? error : new DisplayError(String(error)));
      }
    });
  }
}
