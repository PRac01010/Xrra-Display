import type { HubErrorCode, HubIn, HubOut } from './wire.ts';
import { frameFor } from './wire.ts';

/** The slice of WebSocket we use; satisfied by browsers, Node and `ws`. */
export interface SocketLike {
  binaryType: string;
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: never) => unknown) | null;
  onclose: ((ev: never) => unknown) | null;
  onerror: ((ev: never) => unknown) | null;
  onmessage: ((ev: never) => unknown) | null;
}

export type HubRole = { host: { key: string; code?: string } } | { join: string };

export interface HubClientEvents {
  /** `ready` once registered with the relay, `waiting` while (re)connecting. */
  state?(state: 'ready' | 'waiting' | 'stopped'): void;
  peer?(id: string, on: boolean): void;
  host?(on: boolean): void;
  message?(from: string, d: string): void;
  binary?(data: Uint8Array): void;
  error?(code: HubErrorCode): void;
}

export interface HubClientOptions {
  url: string;
  role: HubRole;
  events: HubClientEvents;
  makeSocket?: (url: string) => SocketLike;
  pingMs?: number;
  timeoutMs?: number;
  maxBackoffMs?: number;
}

/** Errors that retrying cannot fix. */
const FATAL: readonly HubErrorCode[] = ['version', 'bad-key', 'replaced'];

/**
 * How long a connection may take to open. One that was started without Wi-Fi asks less and less often whether it is
 * back, so a fresh one gets through much sooner. On the same network it opens at once or not at all.
 */
const OPEN_MS = { near: 2000, far: 15_000 };
/** How long the relay may then take to answer. */
const ANSWER_MS = 15_000;

/** A relay connection that keeps itself alive across sleep, Wi-Fi changes and relay restarts. */
export class HubClient {
  self = '';
  room = '';
  media = false;
  private socket: SocketLike | null = null;
  private stopped = false;
  private ready = false;
  private attempt = 0;
  private lastHeard = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private watchdog: ReturnType<typeof setInterval> | undefined;
  private opening: ReturnType<typeof setTimeout> | undefined;
  private probe: ReturnType<typeof setTimeout> | undefined;

  /** Where to join next time. A typed code only leads somewhere while the computer is connected; its room stays. */
  private joined = '';

  constructor(private readonly o: HubClientOptions) {}

  start(): this {
    this.dial();
    return this;
  }

  get isReady(): boolean {
    return this.ready;
  }
  get bufferedAmount(): number {
    return this.socket?.bufferedAmount ?? 0;
  }

  private dial(): void {
    if (this.stopped) return;
    clearTimeout(this.retry);
    const make = this.o.makeSocket ?? ((u: string) => new WebSocket(u) as unknown as SocketLike);
    let ws: SocketLike;
    try {
      ws = make(this.o.url);
    } catch {
      return this.lost(null);
    }
    this.socket = ws;
    ws.binaryType = 'arraybuffer';
    this.lastHeard = Date.now();
    const ping = this.o.pingMs ?? 10_000;
    const timeout = this.o.timeoutMs ?? 25_000;
    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      const quiet = Date.now() - this.lastHeard;
      // Also the case after sleep, or when somebody set the clock. Only an answer can tell.
      if (quiet > timeout || quiet < 0) this.poke();
      else if (this.ready) this.put({ t: 'ping' });
    }, ping);
    // A little longer each time: browsers slow down pages that start many connections in vain.
    const open = this.o.url.startsWith('ws:') ? OPEN_MS.near : OPEN_MS.far;
    this.opening = setTimeout(() => this.lost(ws, true), Math.min(4 * open, open + 250 * this.attempt));
    ws.onopen = () => {
      clearTimeout(this.opening);
      this.opening = setTimeout(() => this.lost(ws), ANSWER_MS);
      const r = this.o.role;
      if ('host' in r) this.put({ t: 'host', v: 1, ...r.host });
      else this.put({ t: 'join', v: 1, room: this.joined || r.join });
    };
    ws.onclose = () => this.lost(ws);
    ws.onerror = () => this.lost(ws);
    ws.onmessage = (ev: { data: unknown }) => {
      if (ws !== this.socket) return;
      this.lastHeard = Date.now();
      if (typeof ev.data !== 'string') {
        this.o.events.binary?.(new Uint8Array(ev.data as ArrayBuffer));
        return;
      }
      this.receive(JSON.parse(ev.data) as HubOut);
    };
  }

  private receive(m: HubOut): void {
    const e = this.o.events;
    switch (m.t) {
      case 'ok':
        this.self = m.self;
        this.room = m.room;
        if ('join' in this.o.role && this.o.role.join) this.joined = m.room;
        this.media = m.media;
        this.ready = true;
        this.attempt = 0;
        clearTimeout(this.opening);
        e.state?.('ready');
        break;
      case 'peer':
        e.peer?.(m.id, m.on);
        break;
      case 'host':
        e.host?.(m.on);
        break;
      case 'msg':
        e.message?.(m.from, m.d);
        break;
      case 'err':
        e.error?.(m.code);
        if (FATAL.includes(m.code)) this.stop();
        break;
      case 'pong':
        clearTimeout(this.probe);
        this.probe = undefined;
        break;
    }
  }

  private lost(ws: SocketLike | null, waited = false): void {
    if (ws !== this.socket) return;
    this.detach();
    if (this.stopped) return;
    this.o.events.state?.('waiting');
    // Quick first retries because the usual cause is a tablet waking up; jitter avoids stampedes.
    // Silence was wait enough. A refusal means that the computer is off, which can take hours.
    const base = waited ? 250 : Math.min(this.o.maxBackoffMs ?? 8000, 250 * 2 ** this.attempt);
    this.attempt++;
    this.retry = setTimeout(() => this.dial(), base * (0.5 + Math.random() / 2));
  }

  private detach(): void {
    const ws = this.socket;
    this.socket = null;
    this.ready = false;
    clearInterval(this.watchdog);
    clearTimeout(this.opening);
    clearTimeout(this.probe);
    this.probe = undefined;
    if (!ws) return;
    ws.onopen = ws.onclose = ws.onmessage = null;
    // Node ends the program over an error that nobody listens to, such as closing before it was open.
    ws.onerror = () => {};
    try {
      ws.close();
    } catch {}
  }

  /** Call on wake or network change: a dead socket is noticed in two seconds instead of thirty. */
  poke(): void {
    if (this.stopped || this.probe !== undefined) return;
    const ws = this.socket;
    if (!ws || !this.ready) {
      this.attempt = 0;
      this.detach();
      this.dial();
      return;
    }
    this.put({ t: 'ping' });
    this.probe = setTimeout(() => {
      this.probe = undefined;
      this.attempt = 0;
      this.lost(ws);
    }, 2000);
  }

  private put(m: HubIn): boolean {
    const ws = this.socket;
    if (ws?.readyState !== 1) return false;
    ws.send(JSON.stringify(m));
    return true;
  }

  send(d: string, to?: string): boolean {
    if (!this.ready) return false;
    return this.put(to === undefined ? { t: 'msg', d } : { t: 'msg', to, d });
  }

  sendBinary(to: string, payload: Uint8Array): boolean {
    if (!this.ready || !this.media || !this.socket) return false;
    this.socket.send(frameFor(to, payload));
    return true;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.retry);
    this.detach();
    this.o.events.state?.('stopped');
  }
}
