// The few Redis commands the relay needs, spoken directly over RESP2.
import { type Socket, connect as tcp } from 'node:net';
import { connect as tls } from 'node:tls';
import type { Backplane } from '../../packages/core/src/hub/hub.ts';

export type Reply = string | number | null | Error | Reply[];

/** Parses one reply starting at `at`; null when more bytes are needed. */
export function parseReply(buf: Buffer, at = 0): { value: Reply; end: number } | null {
  const eol = buf.indexOf('\r\n', at);
  if (eol < 0) return null;
  const type = String.fromCharCode(buf[at] as number);
  const line = buf.toString('utf8', at + 1, eol);
  let end = eol + 2;
  if (type === '+') return { value: line, end };
  if (type === '-') return { value: new Error(line), end };
  if (type === ':') return { value: Number(line), end };
  const n = Number(line);
  if ((type !== '$' && type !== '*') || !Number.isInteger(n)) throw new Error('bad RESP from Redis');
  if (n < 0) return { value: null, end };
  if (type === '$') {
    if (buf.length < end + n + 2) return null;
    return { value: buf.toString('utf8', end, end + n), end: end + n + 2 };
  }
  const items: Reply[] = [];
  for (let i = 0; i < n; i++) {
    const item = parseReply(buf, end);
    if (!item) return null;
    items.push(item.value);
    end = item.end;
  }
  return { value: items, end };
}

export function encodeCommand(args: string[]): string {
  return `*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('')}`;
}

/** A socket that reconnects for ever and notices when the other end has gone quiet. */
class Link {
  private socket: Socket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private attempt = 0;
  private heard = 0;
  private closed = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  /** Replies still owed for AUTH, SELECT and the first PING of this connection. */
  private handshake = 0;
  private readonly beat: ReturnType<typeof setInterval>;
  /** True from a failed connection until the next one that answers. */
  down = false;

  constructor(
    private readonly url: URL,
    pingMs: number,
    private readonly events: {
      up?(): void;
      reply(value: Reply): void;
      ping(): void;
      lost(error: Error): void;
    },
  ) {
    this.beat = setInterval(() => {
      if (!this.socket) return;
      if (Date.now() - this.heard > pingMs * 2.5) this.socket.destroy();
      else this.events.ping();
    }, pingMs);
    this.beat.unref();
    this.dial();
  }

  private dial(): void {
    const host = this.url.hostname.replace(/^\[|\]$/g, '') || '127.0.0.1';
    const port = Number(this.url.port || 6379);
    const socket = this.url.protocol === 'rediss:' ? tls({ host, port, servername: host }) : tcp({ host, port });
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.heard = Date.now();
    socket.setNoDelay(true);
    socket.on('error', () => {});
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.down = true;
      this.events.lost(new Error('Redis connection lost'));
      if (this.closed) return;
      this.retry = setTimeout(() => this.dial(), Math.min(5000, 100 * 2 ** this.attempt++));
    });
    socket.on('data', (chunk: Buffer) => this.data(socket, chunk));
    const password = decodeURIComponent(this.url.password);
    const user = decodeURIComponent(this.url.username);
    const hello: string[][] = [];
    if (password) hello.push(user ? ['AUTH', user, password] : ['AUTH', password]);
    const db = this.url.pathname.slice(1);
    if (db) hello.push(['SELECT', db]);
    hello.push(['PING']);
    this.handshake = hello.length;
    for (const command of hello) this.write(command);
  }

  private data(socket: Socket, chunk: Buffer): void {
    this.heard = Date.now();
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    let at = 0;
    try {
      while (socket === this.socket && at < this.buffer.length) {
        const r = parseReply(this.buffer, at);
        if (!r) break;
        at = r.end;
        if (this.handshake === 0) this.events.reply(r.value);
        else if (r.value instanceof Error) socket.destroy();
        else if (--this.handshake === 0) {
          this.down = false;
          this.attempt = 0;
          this.events.up?.();
        }
      }
    } catch {
      socket.destroy();
      return;
    }
    this.buffer = this.buffer.subarray(at);
  }

  /** Node holds writes made while still connecting. */
  write(args: string[]): void {
    this.socket?.write(encodeCommand(args));
  }

  /** The server has answered on this connection. */
  get connected(): boolean {
    return this.socket !== null && this.handshake === 0;
  }

  /** Worth writing to: connected, or still on a first attempt. */
  get usable(): boolean {
    return !this.down && this.socket !== null;
  }

  reset(): void {
    this.socket?.destroy();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.retry);
    clearInterval(this.beat);
    this.socket?.destroy();
  }
}

interface Waiter {
  resolve(value: Reply): void;
  reject(error: Error): void;
}

interface Channel {
  receivers: Set<(m: string) => void>;
  ready: Promise<void>;
}

export interface RedisOptions {
  timeoutMs?: number;
  codeTtlMs?: number;
  pingMs?: number;
  prefix?: string;
}

// Claim is SET NX with an expiry that the same room may also extend.
const CLAIM = `if redis.call('set',KEYS[1],ARGV[1],'NX','PX',ARGV[2]) then return 1 end
if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('pexpire',KEYS[1],ARGV[2]) end
return 0`;
const REFRESH = `if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('pexpire',KEYS[1],ARGV[2]) end
return 0`;
const RELEASE = `if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) end
return 0`;

export class RedisBackplane implements Backplane {
  private readonly commands: Link;
  private readonly subscriber: Link;
  /** Replies arrive in the order commands were written. */
  private pending: Waiter[] = [];
  private readonly channels = new Map<string, Channel>();
  /** One waiter per SUBSCRIBE written, so an old acknowledgement cannot satisfy a newer subscription. */
  private readonly acks = new Map<string, Waiter[]>();
  private readonly held = new Map<string, string>();
  private readonly refresher: ReturnType<typeof setInterval>;
  private readonly timeoutMs: number;
  private readonly ttl: string;
  private readonly prefix: string;
  onGap?: () => void;

  constructor(url: string, options: RedisOptions = {}) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      throw new Error('REDIS_URL must start with redis:// or rediss://');
    }
    this.timeoutMs = options.timeoutMs ?? 3000;
    const ttl = options.codeTtlMs ?? 60_000;
    this.ttl = String(ttl);
    this.prefix = options.prefix ?? 'xrra:';
    const pingMs = options.pingMs ?? 10_000;

    this.commands = new Link(parsed, pingMs, {
      // Redis may have restarted and forgotten the codes.
      up: () => {
        for (const [code, room] of this.held) this.script(CLAIM, code, room, this.ttl).catch(() => {});
      },
      reply: (value) => {
        const waiter = this.pending.shift();
        if (value instanceof Error) waiter?.reject(value);
        else waiter?.resolve(value);
      },
      ping: () => void this.command('PING').catch(() => {}),
      lost: (error) => {
        for (const w of this.pending.splice(0)) w.reject(error);
      },
    });

    let missed = false;
    this.subscriber = new Link(parsed, pingMs, {
      up: () => {
        for (const channel of this.channels.keys()) this.sendSubscribe(channel).catch(() => {});
        if (missed) this.onGap?.();
        missed = false;
      },
      reply: (value) => this.pushed(value),
      ping: () => this.subscriber.write(['PING']),
      lost: (error) => {
        missed = true;
        for (const list of this.acks.values()) for (const w of list) w.reject(error);
        this.acks.clear();
      },
    });

    this.refresher = setInterval(() => {
      for (const [code, room] of this.held) {
        this.script(REFRESH, code, room, this.ttl).then(
          // Released elsewhere (the host moved to another instance) or expired.
          (ok) => {
            if (ok === 0 && this.held.get(code) === room) this.held.delete(code);
          },
          () => {},
        );
      }
    }, ttl / 3);
    this.refresher.unref();
  }

  get ready(): boolean {
    return this.commands.connected && this.subscriber.connected;
  }

  private command(...args: string[]): Promise<Reply> {
    if (!this.commands.usable) return Promise.reject(new Error('Redis is unreachable'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Redis timed out'));
        this.commands.reset();
      }, this.timeoutMs);
      this.pending.push({
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.commands.write(args);
    });
  }

  private script(source: string, code: string, ...args: string[]): Promise<Reply> {
    return this.command('EVAL', source, '1', `${this.prefix}code:${code}`, ...args);
  }

  private pushed(value: Reply): void {
    if (value instanceof Error) return this.subscriber.reset();
    if (!Array.isArray(value)) return;
    const [kind, channel, data] = value;
    if (typeof channel !== 'string') return;
    if (kind === 'message' && typeof data === 'string') {
      const receivers = this.channels.get(channel)?.receivers;
      if (receivers) for (const receive of [...receivers]) receive(data);
    } else if (kind === 'subscribe') {
      const list = this.acks.get(channel);
      list?.shift()?.resolve(null);
      if (list?.length === 0) this.acks.delete(channel);
    }
  }

  private sendSubscribe(channel: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Redis timed out'));
        this.subscriber.reset();
      }, this.timeoutMs);
      let list = this.acks.get(channel);
      if (!list) {
        list = [];
        this.acks.set(channel, list);
      }
      list.push({
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.subscriber.write(['SUBSCRIBE', channel]);
    });
  }

  publish(channel: string, message: string): void {
    this.command('PUBLISH', `${this.prefix}${channel}`, message).catch(() => {});
  }

  async subscribe(name: string, receive: (message: string) => void): Promise<() => void> {
    if (!this.commands.usable || !this.subscriber.usable) throw new Error('Redis is unreachable');
    const key = `${this.prefix}${name}`;
    let channel = this.channels.get(key);
    if (!channel) {
      channel = { receivers: new Set(), ready: this.sendSubscribe(key) };
      this.channels.set(key, channel);
    }
    const entry = channel;
    const mine = (m: string) => receive(m);
    entry.receivers.add(mine);
    const stop = () => {
      entry.receivers.delete(mine);
      if (entry.receivers.size === 0 && this.channels.get(key) === entry) {
        this.channels.delete(key);
        this.subscriber.write(['UNSUBSCRIBE', key]);
      }
    };
    try {
      await entry.ready;
    } catch (error) {
      stop();
      throw error;
    }
    return stop;
  }

  async claimCode(code: string, room: string): Promise<boolean> {
    const ok = (await this.script(CLAIM, code, room, this.ttl)) === 1;
    if (ok) this.held.set(code, room);
    return ok;
  }

  releaseCode(code: string, room: string): void {
    if (this.held.get(code) === room) this.held.delete(code);
    this.script(RELEASE, code, room).catch(() => {});
  }

  async resolveCode(code: string): Promise<string | null> {
    const room = await this.command('GET', `${this.prefix}code:${code}`);
    return typeof room === 'string' ? room : null;
  }

  close(): void {
    clearInterval(this.refresher);
    this.commands.close();
    this.subscriber.close();
  }
}
