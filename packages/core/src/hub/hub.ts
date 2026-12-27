import { randomBytes, toBase32 } from '../bytes.ts';
import { type HubErrorCode, type HubOut, MAX_BINARY, MAX_TEXT, parseHubIn, readFrame, roomForKey } from './wire.ts';

export interface HubSocket {
  send(data: string | Uint8Array): void;
  close(code: number, reason: string): void;
  bufferedAmount?(): number;
}

/**
 * Everything relay instances need to share. In one process this is a Map; across serverless
 * instances it is a pub/sub service. Presence needs no storage: devices re-announce themselves
 * when a host appears, and hosts answer when a device appears.
 */
export interface Backplane {
  publish(channel: string, message: string): void;
  /** Resolves once messages published afterwards are guaranteed to arrive. */
  subscribe(channel: string, receive: (message: string) => void): Promise<() => void>;
  /** False when another room already holds the code. */
  claimCode(code: string, room: string): Promise<boolean>;
  releaseCode(code: string, room: string): void;
  resolveCode(code: string): Promise<string | null>;
  /** Set by the hub. Called when messages may have been missed. */
  onGap?: () => void;
}

export class MemoryBackplane implements Backplane {
  onGap?: () => void;
  private readonly channels = new Map<string, Set<(m: string) => void>>();
  private readonly codes = new Map<string, string>();

  publish(channel: string, message: string): void {
    const set = this.channels.get(channel);
    if (set) for (const receive of [...set]) receive(message);
  }
  subscribe(channel: string, receive: (m: string) => void): Promise<() => void> {
    let set = this.channels.get(channel);
    if (!set) {
      set = new Set();
      this.channels.set(channel, set);
    }
    set.add(receive);
    return Promise.resolve(() => {
      const s = this.channels.get(channel);
      s?.delete(receive);
      if (s?.size === 0) this.channels.delete(channel);
    });
  }
  claimCode(code: string, room: string): Promise<boolean> {
    const holder = this.codes.get(code);
    if (holder !== undefined && holder !== room) return Promise.resolve(false);
    this.codes.set(code, room);
    return Promise.resolve(true);
  }
  releaseCode(code: string, room: string): void {
    if (this.codes.get(code) === room) this.codes.delete(code);
  }
  resolveCode(code: string): Promise<string | null> {
    return Promise.resolve(this.codes.get(code) ?? null);
  }
  /** For leak checks in tests. */
  get size(): number {
    return this.channels.size + this.codes.size;
  }
}

export interface HubOptions {
  backplane?: Backplane;
  /** Allow sealed video frames through the relay. Only sensible for the relay inside the desktop app. */
  media?: boolean;
  /** Room that `join ''` means. Set by the desktop app, whose relay serves exactly one host. */
  defaultRoom?: () => string | null;
  /** Refuse other rooms entirely, so a LAN relay cannot be borrowed by strangers. */
  onlyDefaultRoom?: boolean;
  messagesPerSecond?: number;
  maxConnections?: number;
  /** Milliseconds from any starting point. Must not jump when somebody sets the clock. */
  now?: () => number;
}

type InternalMessage =
  | { k: 'peer'; id: string; on: boolean }
  | { k: 'host'; on: boolean; conn: string }
  | { k: 'claim'; conn: string }
  | { k: 'msg'; from: string; room: string; d: string };

const IDLE_MS = 45_000;
const HOPELESS_BUFFER = 16 * 1024 * 1024;

export interface HubConnection {
  /** What the host knows this connection by, if it turns out to be a device. */
  readonly id: string;
  message(data: string | Uint8Array): Promise<void>;
  closed(): void;
}

export class Hub {
  private readonly backplane: Backplane;
  private readonly connections = new Set<Connection>();
  /** Devices attached to this process, for the direct media path. */
  readonly localPeers = new Map<string, Connection>();
  readonly now: () => number;

  constructor(readonly options: HubOptions = {}) {
    this.backplane = options.backplane ?? new MemoryBackplane();
    this.now = options.now ?? (() => performance.now());
    // Who came or left in the meantime is unknown. Clients return within a second and announce themselves again,
    // and pictures that travel directly are not affected.
    this.backplane.onGap = () => {
      for (const c of [...this.connections]) c.drop(1013, 'relay backplane was unavailable');
    };
  }

  connect(socket: HubSocket): HubConnection {
    const c = new Connection(this, this.backplane, socket);
    if (this.connections.size >= (this.options.maxConnections ?? 5000)) {
      c.fail('full');
      return c;
    }
    this.connections.add(c);
    return c;
  }

  /** Call every few seconds: drops sockets whose other end vanished without closing. */
  sweep(): void {
    for (const c of [...this.connections]) if (this.now() - c.lastSeen > IDLE_MS) c.drop(1001, 'idle');
  }

  forget(c: Connection): void {
    this.connections.delete(c);
  }

  closeAll(): void {
    for (const c of [...this.connections]) c.drop(1001, 'shutdown');
  }

  get size(): number {
    return this.connections.size;
  }
}

class Connection implements HubConnection {
  readonly id = toBase32(randomBytes(10));
  lastSeen: number;
  private role: 'none' | 'host' | 'device' = 'none';
  private room = '';
  private code = '';
  private open = true;
  private tokens: number;
  private refilled: number;
  private readonly cleanup: Array<() => void> = [];
  /**
   * Everything is handled strictly in order even though registration awaits the backplane. A picture that overtook
   * the news of its size would be lost.
   */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly hub: Hub,
    private readonly bp: Backplane,
    private readonly socket: HubSocket,
  ) {
    this.lastSeen = hub.now();
    this.refilled = this.lastSeen;
    this.tokens = this.rate * 4;
  }

  private get rate(): number {
    // A host answers all its devices over one connection.
    return (this.hub.options.messagesPerSecond ?? 50) * (this.role === 'host' ? 10 : 1);
  }

  private send(m: HubOut): void {
    if (this.open) this.socket.send(JSON.stringify(m));
  }

  fail(code: HubErrorCode): void {
    this.send({ t: 'err', code });
    this.drop(4000, code);
  }

  drop(code: number, reason: string): void {
    if (!this.open) return;
    this.closed();
    this.socket.close(code, reason);
  }

  closed(): void {
    if (!this.open) return;
    this.open = false;
    this.hub.forget(this);
    for (const f of this.cleanup.splice(0)) f();
    if (this.role === 'device') {
      this.hub.localPeers.delete(this.id);
      this.emit(`h:${this.room}`, { k: 'peer', id: this.id, on: false });
    } else if (this.role === 'host') {
      if (this.code) this.bp.releaseCode(this.code, this.room);
      this.emit(`r:${this.room}`, { k: 'host', on: false, conn: this.id });
    }
  }

  private emit(channel: string, m: InternalMessage): void {
    this.bp.publish(channel, JSON.stringify(m));
  }

  private allow(): boolean {
    // It proved that this relay is its own. Strangers must not be able to use up its share.
    if (this.role === 'host' && this.hub.options.onlyDefaultRoom) return true;
    const now = this.hub.now();
    this.tokens = Math.min(this.rate * 4, this.tokens + ((now - this.refilled) / 1000) * this.rate);
    this.refilled = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  message(data: string | Uint8Array): Promise<void> {
    if (!this.open) return Promise.resolve();
    this.lastSeen = this.hub.now();
    this.queue = this.queue.then(() => (typeof data === 'string' ? this.text(data) : this.binary(data)));
    return this.queue;
  }

  private binary(data: Uint8Array): void {
    if (!this.open) return;
    if (!this.hub.options.media || this.role !== 'host') return this.fail('bad-message');
    if (data.length > MAX_BINARY) return this.fail('too-big');
    const f = readFrame(data);
    const peer = f && this.hub.localPeers.get(f.peer);
    if (!f || !peer || peer.room !== this.room) return;
    if ((peer.socket.bufferedAmount?.() ?? 0) > HOPELESS_BUFFER) return peer.drop(4001, 'too slow');
    peer.socket.send(f.payload);
  }

  private async text(data: string): Promise<void> {
    if (!this.open) return;
    if (data.length > MAX_TEXT) return this.fail('too-big');
    if (!this.allow()) return this.fail('rate');
    const m = parseHubIn(data);
    if (!m) return this.fail('bad-message');
    if (m.t === 'ping') return this.send({ t: 'pong' });
    if (m.t === 'msg') return this.route(m.to, m.d);
    if (this.role !== 'none') return this.fail('bad-message');
    if (m.t === 'host') return this.becomeHost(m.key, m.code);
    return this.becomeDevice(m.room);
  }

  private route(to: string | undefined, d: string): void {
    if (this.role === 'device') {
      this.emit(`h:${this.room}`, { k: 'msg', from: this.id, room: this.room, d });
    } else if (this.role === 'host' && to !== undefined) {
      this.emit(`p:${to}`, { k: 'msg', from: 'host', room: this.room, d });
    } else this.fail('bad-message');
  }

  private async listen(channel: string, receive: (m: InternalMessage) => void): Promise<void> {
    const stop = await this.bp.subscribe(channel, (raw) => {
      if (this.open) receive(JSON.parse(raw) as InternalMessage);
    });
    if (this.open) this.cleanup.push(stop);
    else stop();
  }

  private async becomeHost(key: string, code: string | undefined): Promise<void> {
    let room: string;
    try {
      room = roomForKey(key);
    } catch {
      return this.fail('bad-key');
    }
    if (this.hub.options.onlyDefaultRoom && room !== this.hub.options.defaultRoom?.()) return this.fail('bad-key');
    if (code && !(await this.bp.claimCode(code, room))) return this.fail('code-taken');
    if (!this.open) {
      if (code) this.bp.releaseCode(code, room);
      return;
    }
    this.role = 'host';
    this.room = room;
    this.code = code ?? '';
    await this.listen(`h:${room}`, (m) => {
      if (m.k === 'claim' && m.conn !== this.id) {
        // The same host reconnected; its old socket has not noticed yet.
        this.code = '';
        this.fail('replaced');
      } else if (m.k === 'peer') {
        this.send({ t: 'peer', id: m.id, on: m.on });
        if (m.on) this.emit(`p:${m.id}`, { k: 'host', on: true, conn: this.id });
      } else if (m.k === 'msg') this.send({ t: 'msg', from: m.from, d: m.d });
    });
    if (!this.open) return;
    this.send({ t: 'ok', self: this.id, room, media: this.hub.options.media ?? false });
    this.emit(`h:${room}`, { k: 'claim', conn: this.id });
    this.emit(`r:${room}`, { k: 'host', on: true, conn: this.id });
  }

  private async becomeDevice(asked: string): Promise<void> {
    const only = this.hub.options.onlyDefaultRoom;
    let room = asked;
    if (asked === '' || only) room = this.hub.options.defaultRoom?.() ?? '';
    else if (asked.length <= 12) room = (await this.bp.resolveCode(asked)) ?? '';
    if (!this.open) return;
    this.role = 'device';
    // Codes disappear with their computer's connection, so an unknown one and an absent computer look the same.
    this.room = room || `none:${this.id}`;
    this.hub.localPeers.set(this.id, this);
    let hostConn = '';
    await this.listen(`p:${this.id}`, (m) => {
      if (m.k === 'msg' && m.room === this.room) this.send({ t: 'msg', from: m.from, d: m.d });
      else if (m.k === 'host') {
        if (hostConn === m.conn) return;
        hostConn = m.conn;
        this.send({ t: 'host', on: true });
      }
    });
    await this.listen(`r:${this.room}`, (m) => {
      if (m.k !== 'host') return;
      if (m.on) this.emit(`h:${this.room}`, { k: 'peer', id: this.id, on: true });
      else if (m.conn === hostConn) {
        hostConn = '';
        this.send({ t: 'host', on: false });
      }
    });
    if (!this.open) return;
    this.send({ t: 'ok', self: this.id, room: room ? this.room : '', media: this.hub.options.media ?? false });
    this.emit(`h:${this.room}`, { k: 'peer', id: this.id, on: true });
  }
}
