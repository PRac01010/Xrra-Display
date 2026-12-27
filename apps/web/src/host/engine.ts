import {
  DEFAULT_PREFS,
  type DevicePrefs,
  fromB64,
  type Hello,
  HostHandshake,
  HubClient,
  type HubErrorCode,
  inviteId,
  type OfferMsg,
  parseDeviceMsg,
  parseHandshake,
  type RejectReason,
  randomBytes,
  type SecureChannel,
  toB64,
} from '@xrra/core';
import { CapturePool } from './capture.ts';
import { Pace } from './pace.ts';
import type { HostData, HostPlatform, KnownDevice, RelayConfig } from './platform.ts';
import { DeviceSession, type SessionHost, type Signal } from './session.ts';

interface Invite {
  secret: Uint8Array;
  expires: number;
  /** Set when the invite lets a device we already know set itself up in a second place. */
  device?: string;
}

/** Someone typed the address instead of scanning, and both screens now show the same digits. */
export interface Approval {
  digits: string;
  name: string;
  kind: Hello['kind'];
  allow(): void;
  deny(): void;
}

export interface RelayState {
  config: RelayConfig;
  state: 'off' | 'connecting' | 'ready' | 'error';
  room: string;
  error?: HubErrorCode;
}

const INVITE_MS = 10 * 60_000;
/** A code scanned in its last moment on screen still has to work. */
const INVITE_SLACK_MS = 2 * 60_000;
const TICKET_MS = 7 * 24 * 3600_000;
const APPROVAL_MS = 2 * 60_000;
const HANDSHAKE_MS = 15_000;
const SECRETS_PER_DEVICE = 5;
/** Someone in the middle could try again and again until the digits happen to match. At this pace that takes weeks. */
const SAS_BURST = 5;
const SAS_EVERY_MS = 3000;

/** Owns pairing and sessions. Knows nothing about how monitors are made or how the page looks. */
export class HostEngine implements SessionHost {
  readonly captures: CapturePool;
  readonly sessions = new Map<string, DeviceSession>();
  data: HostData = { key: '', id: '', devices: [] };
  approval: Approval | null = null;
  pairing = false;
  /** When the code went up. What happened before says nothing about the device someone is holding now. */
  pairingSince = 0;
  /** When a device was last let in. */
  arrived = 0;
  /** The last device that could not get in for a reason its owner has to know. */
  refusal: { at: number; why: RejectReason | 'unanswered' } | null = null;
  readonly pace = new Pace(navigator.hardwareConcurrency || 4);

  private readonly invites = new Map<string, Invite>();
  private readonly spent = new Set<string>();
  private shown: Invite | null = null;
  private renew: ReturnType<typeof setTimeout> | undefined;
  private readonly links = new Map<string, RelayLinkUp>();
  private readonly listeners = new Set<() => void>();
  private sasLeft = SAS_BURST;
  private sasAt = 0;
  private lookedAt = 0;
  private notified = false;
  private stopped = false;

  constructor(readonly platform: HostPlatform) {
    this.captures = new CapturePool(platform);
  }

  get identity(): { id: string; name: string } {
    return { id: this.data.id, name: this.platform.name.slice(0, 80) };
  }

  async start(): Promise<this> {
    this.data = await this.platform.load();
    for (const t of this.data.tickets ?? []) {
      const secret = fromB64(t.secret);
      this.invites.set(inviteId(secret), { ...t, secret });
    }
    this.platform.onChange(() => {
      for (const s of this.sessions.values()) s.refresh();
      this.syncRelays();
      this.changed();
    });
    this.syncRelays();
    return this;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** Batches bursts of changes into one repaint. */
  changed(): void {
    if (this.notified) return;
    this.notified = true;
    queueMicrotask(() => {
      this.notified = false;
      this.syncRelays();
      for (const l of this.listeners) l();
    });
  }
  saved(): void {
    // An icon on a Home Screen may be opened for the first time days later. Codes for new devices end with the app.
    this.data.tickets = [...this.invites.values()].flatMap(({ secret, expires, device }) =>
      device && expires >= Date.now() ? [{ secret: toB64(secret), expires, device }] : [],
    );
    this.platform.save(this.data);
  }

  async measured(): Promise<void> {
    if (performance.now() - this.lookedAt < 900) return;
    this.lookedAt = performance.now();
    const worked = await this.platform.worked?.().catch(() => undefined);
    const loads = [...this.sessions.values()].flatMap((s) => {
      const e = s.phase === 'live' && s.sendStats;
      // An unknown encoder counts too. What it really costs shows in the processor time.
      return e && !e.hardware ? [{ want: s.wantedFps, fps: e.fps, encodeMs: e.encodeMs }] : [];
    });
    if (this.pace.update(loads, worked)) for (const s of this.sessions.values()) s.kick();
  }

  // Relays

  get relays(): RelayState[] {
    return this.platform.relays.map(
      (config) => this.links.get(config.id)?.status ?? { config, state: 'off' as const, room: '' },
    );
  }

  /** Since when each device waits that is connected, but not let in yet. */
  get callers(): number[] {
    return [...this.links.values()].flatMap((l) => l.callers);
  }

  private wanted(r: RelayConfig): boolean {
    if (this.stopped) return false;
    if (!r.onDemand || this.pairing) return true;
    // A web device that lost its direct connection can only find its way back through the relay.
    return [...this.sessions.values()].some((s) => s.cameBy === r.id && s.phase !== 'live');
  }

  private syncRelays(): void {
    for (const [id, link] of this.links) {
      const config = this.platform.relays.find((r) => r.id === id);
      if (!config || config.url !== link.status.config.url || config.code !== link.status.config.code) {
        link.stop();
        this.links.delete(id);
      } else if (!this.wanted(config)) link.idle();
      else link.keep();
    }
    for (const config of this.platform.relays)
      if (!this.links.has(config.id) && this.wanted(config)) this.links.set(config.id, new RelayLinkUp(this, config));
  }

  relayGone(link: RelayLinkUp): void {
    if (this.links.get(link.status.config.id) === link) this.links.delete(link.status.config.id);
    this.changed();
  }

  // Pairing

  /** Starts accepting new devices. After a mere pause, `since` keeps what is known about the one that is stuck. */
  openPairing(since = Date.now()): void {
    if (!this.pairing) this.pairingSince = since;
    this.pairing = true;
    this.changed();
  }
  closePairing(): void {
    if (this.pairing) this.platform.settle?.();
    this.pairing = false;
    this.approval?.deny();
    clearTimeout(this.renew);
    for (const [id, i] of this.invites) if (!i.device) this.retire(id);
    this.shown = null;
    this.changed();
  }

  /** Secret for the QR code. Replaced as soon as a device has used it. */
  get inviteToken(): string {
    if (!this.pairing) return '';
    if (!this.shown || this.shown.expires < Date.now() + INVITE_SLACK_MS) {
      this.shown = this.invite(INVITE_MS + INVITE_SLACK_MS);
      clearTimeout(this.renew);
      // The page asks for the code only when it repaints, and nothing else may happen for a long time.
      this.renew = setTimeout(() => this.changed(), INVITE_MS + 1000);
    }
    return toB64(this.shown.secret);
  }

  private invite(ms: number, device?: string): Invite {
    for (const [id, i] of this.invites) if (i.expires < Date.now()) this.retire(id);
    const invite: Invite = { secret: randomBytes(32), expires: Date.now() + ms, ...(device && { device }) };
    this.invites.set(inviteId(invite.secret), invite);
    return invite;
  }

  ticket(device: KnownDevice): string {
    const { secret } = this.invite(TICKET_MS, device.id);
    this.saved();
    return toB64(secret);
  }

  /** Finds the shared secret a device says it holds, or explains why there is none. */
  lookup(offer: OfferMsg): { psk: Uint8Array; owner?: string; invite?: string } | { reject: RejectReason } {
    if (offer.mode === 'sas') {
      if (!this.pairing) return { reject: 'pairing-closed' };
      const now = performance.now();
      this.sasLeft = Math.min(SAS_BURST, this.sasLeft + (now - this.sasAt) / SAS_EVERY_MS);
      this.sasAt = now;
      if (this.approval || this.sasLeft < 1) return { reject: 'busy' };
      this.sasLeft--;
      return { psk: new Uint8Array(32) };
    }
    for (const d of this.data.devices)
      for (const s of d.secrets) if (inviteId(fromB64(s)) === offer.pid) return { psk: fromB64(s), owner: d.id };
    const invite = this.invites.get(offer.pid);
    if (invite && invite.expires >= Date.now())
      return { psk: invite.secret, invite: offer.pid, ...(invite.device && { owner: invite.device }) };
    return { reject: invite || this.spent.has(offer.pid) ? 'expired' : 'unknown-device' };
  }

  /** Two devices can scan the same code at the same moment. Only the first to prove itself gets in. */
  spend(pid: string): boolean {
    const invite = this.invites.get(pid);
    if (!invite) return false;
    this.retire(pid);
    if (this.shown === invite) this.shown = null;
    this.changed();
    return true;
  }
  /** Whoever still comes with an old code is no device that was removed, so it has to be told apart. */
  private retire(pid: string): void {
    this.invites.delete(pid);
    this.spent.add(pid);
  }

  requestApproval(digits: string, hello: Hello, decide: (answer: 'allow' | 'deny' | 'unanswered') => void): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (answer: Parameters<typeof decide>[0] | null): void => {
      if (this.approval !== approval) return;
      this.approval = null;
      clearTimeout(timer);
      if (answer) decide(answer);
      this.changed();
    };
    const approval: Approval = {
      digits,
      name: hello.name,
      kind: hello.kind,
      allow: () => settle('allow'),
      deny: () => settle('deny'),
    };
    this.approval = approval;
    timer = setTimeout(() => settle('unanswered'), APPROVAL_MS);
    this.changed();
    return () => settle(null);
  }

  /** A device proved who it is. */
  admit(hello: Hello, signal: Signal, fresh: boolean): DeviceSession {
    let device = this.data.devices.find((d) => d.id === hello.id);
    let secret: string | undefined;
    if (!device) {
      device = {
        id: hello.id,
        name: this.freeName(hello.name),
        kind: hello.kind,
        os: hello.os,
        browser: hello.browser,
        secrets: [],
        prefs: { ...DEFAULT_PREFS, size: hello.kind === 'phone' ? 'larger' : 'normal' },
        tint: this.freeTint(),
        seen: 0,
      };
      this.data.devices.push(device);
    }
    if (fresh) {
      secret = toB64(randomBytes(32));
      device.secrets = [...device.secrets, secret].slice(-SECRETS_PER_DEVICE);
    }
    this.arrived = Date.now();
    this.refusal = null;
    Object.assign(device, { os: hello.os, browser: hello.browser, seen: this.arrived });
    this.saved();
    let session = this.sessions.get(device.id);
    if (!session) {
      session = new DeviceSession(device, this, hello);
      this.sessions.set(device.id, session);
    }
    session.attach(signal, hello, secret);
    this.changed();
    return session;
  }

  /** Browsers only say "iPad", so the second one becomes "iPad 2". */
  private freeName(name: string): string {
    const used = new Set(this.data.devices.map((d) => d.name));
    let n = 1;
    let free = name;
    while (used.has(free)) free = `${name} ${++n}`;
    return free;
  }
  private freeTint(): number {
    const used = new Set(this.data.devices.map((d) => d.tint));
    let t = 0;
    while (used.has(t)) t++;
    return t;
  }

  ended(session: DeviceSession): void {
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
    session.device.seen = Date.now();
    this.saved();
    this.changed();
  }

  // Things the person can do

  setPrefs(id: string, patch: Partial<DevicePrefs>): void {
    const session = this.sessions.get(id);
    if (session) return session.setPrefs(patch);
    const device = this.data.devices.find((d) => d.id === id);
    if (!device) return;
    Object.assign(device.prefs, patch);
    this.saved();
    this.changed();
  }
  rename(id: string, name: string): void {
    const device = this.data.devices.find((d) => d.id === id);
    if (!device || !name.trim()) return;
    device.name = name.trim().slice(0, 80);
    this.saved();
    this.changed();
  }
  disconnect(id: string): void {
    this.sessions.get(id)?.end('stopped');
  }
  /** Forgets the device. It has to be paired again to come back. */
  remove(id: string): void {
    this.data.devices = this.data.devices.filter((d) => d.id !== id);
    for (const [pid, i] of this.invites) if (i.device === id) this.invites.delete(pid);
    this.saved();
    this.sessions.get(id)?.end('removed');
    this.changed();
  }

  async stop(why: 'quit' | 'stopped' = 'quit'): Promise<void> {
    this.stopped = true;
    clearTimeout(this.renew);
    await Promise.all([...this.sessions.values()].map((s) => s.end(why)));
    for (const l of this.links.values()) l.stop();
    this.links.clear();
  }
}

/** Our registration with one relay, and the conversation with each device on it. */
class RelayLinkUp {
  readonly status: RelayState;
  private readonly client: HubClient;
  private readonly peers = new Map<string, Peer>();
  private closing: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly engine: HostEngine,
    config: RelayConfig,
  ) {
    this.status = { config, state: 'connecting', room: '' };
    this.client = new HubClient({
      url: config.url,
      role: { host: { key: engine.data.key, ...(config.code && { code: config.code }) } },
      events: {
        state: (s) => {
          if (s === 'ready') {
            this.status.state = 'ready';
            this.status.room = this.client.room;
            this.status.error = undefined;
          } else {
            // Conversations are tied to the connection. Devices start new ones when it returns.
            for (const p of this.peers.values()) p.gone();
            this.peers.clear();
            if (s === 'waiting') this.status.state = 'connecting';
          }
          engine.changed();
        },
        peer: (id, on) => {
          this.peers.get(id)?.gone();
          this.peers.delete(id);
          if (on) this.peers.set(id, new Peer(engine, this, id));
          engine.changed();
        },
        message: (from, d) => this.peers.get(from)?.receive(d),
        error: (code) => {
          this.status.state = 'error';
          this.status.error = code;
          engine.changed();
        },
      },
    }).start();
  }

  /** Pictures never leave this network, whatever a relay on the internet offers. A browser trusts its own already. */
  get media(): boolean {
    const own = this.status.config.id === 'lan' || this.engine.platform.os === 'browser';
    return own && this.client.media;
  }
  get callers(): number[] {
    return [...this.peers.values()].filter((p) => p.waiting).map((p) => p.since);
  }
  send(peer: string, d: string): boolean {
    return this.client.isReady && this.client.send(d, peer);
  }
  frame(peer: string, bytes: Uint8Array): boolean {
    return this.client.isReady && this.client.sendBinary(peer, bytes);
  }
  forget(peer: string): void {
    this.peers.delete(peer);
  }

  keep(): void {
    clearTimeout(this.closing);
    this.closing = undefined;
  }
  /** Not needed right now. Lingers a little, because needs tend to come back. */
  idle(): void {
    this.closing ??= setTimeout(() => {
      this.stop();
      this.engine.relayGone(this);
    }, 60_000);
  }
  stop(): void {
    clearTimeout(this.closing);
    this.client.stop();
  }
}

/** One device on one relay, from the first handshake message on. */
class Peer implements Signal {
  readonly via: 'lan' | 'web';
  readonly since = Date.now();
  private handshake: HostHandshake | null = null;
  private channel: SecureChannel | null = null;
  private session: DeviceSession | null = null;
  private psk: { owner?: string; invite?: string } = {};
  private cancelApproval: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dead = false;
  private starts = 5;
  private lastStart = 0;

  constructor(
    private readonly engine: HostEngine,
    private readonly relay: RelayLinkUp,
    private readonly id: string,
  ) {
    this.via = relay.status.config.id;
  }

  get media(): boolean {
    return this.relay.media;
  }
  send(m: Parameters<Signal['send']>[0]): boolean {
    return !this.dead && this.channel !== null && this.relay.send(this.id, this.channel.seal(JSON.stringify(m)));
  }
  frame(bytes: Uint8Array): boolean {
    return !this.dead && this.channel !== null && this.relay.frame(this.id, this.channel.sealBytes(bytes));
  }

  /** Neither let in nor waiting for someone to press Allow. */
  get waiting(): boolean {
    return !this.session && !this.cancelApproval;
  }
  private reject(err: RejectReason, why: RejectReason | 'unanswered' = err): void {
    this.relay.send(this.id, JSON.stringify({ h: 0, err }));
    this.reset();
    this.engine.refusal = { at: Date.now(), why };
    this.engine.changed();
  }
  private reset(): void {
    clearTimeout(this.timer);
    this.cancelApproval?.();
    this.cancelApproval = null;
    this.handshake = null;
    this.channel = null;
    this.psk = {};
  }

  receive(d: string): void {
    if (this.dead) return;
    try {
      // Sealed messages are base64, handshakes are JSON.
      if (d.startsWith('{')) this.negotiate(d);
      else if (this.channel) {
        const text = this.channel.open(d);
        this.session?.receive(parseDeviceMsg(text), null);
      }
    } catch (e) {
      // Anything malformed or forged is dropped. It must not disturb a working session.
      console.warn('ignored a message from a device:', e instanceof Error ? e.message : e);
    }
  }

  private negotiate(d: string): void {
    const m = parseHandshake(JSON.parse(d));
    if (m.h === 1) {
      // Every start costs a reply. A real device needs one, or a few after a mistake.
      const now = performance.now();
      this.starts = Math.min(5, this.starts + (now - this.lastStart) / 1000);
      this.lastStart = now;
      if (this.starts < 1) return;
      this.starts--;
      // A device that starts over has lost its keys, for example because the page was reloaded.
      if (this.session) {
        this.session.detach(this);
        this.session = null;
      }
      this.reset();
      const found = this.engine.lookup(m);
      if ('reject' in found) return this.reject(found.reject);
      this.psk = found;
      this.handshake = new HostHandshake(m, found.psk);
      this.timer = setTimeout(() => this.reset(), HANDSHAKE_MS);
      this.relay.send(this.id, JSON.stringify(this.handshake.reply));
    } else if (m.h === 3 && this.handshake) {
      const handshake = this.handshake;
      this.handshake = null;
      clearTimeout(this.timer);
      let result: ReturnType<HostHandshake['finish']>;
      try {
        result = handshake.finish(m);
      } catch (e) {
        // Nobody turned this device down, so do not say so. It starts over by itself.
        this.reset();
        throw e;
      }
      const hello = parseDeviceMsg(result.first);
      if (hello.t !== 'hello') return this.reject('denied');
      this.channel = result.channel;
      if (hello.v !== 1) return this.reject('version');
      this.welcome(hello, result.sas);
    }
  }

  private welcome(hello: Hello, sas: string): void {
    const { owner, invite } = this.psk;
    if (invite) {
      if (!this.engine.spend(invite)) return this.reject('expired');
      // A ticket brings its device's identity along, whatever the new page calls itself.
      if (owner) this.session = this.engine.admit({ ...hello, id: owner }, this, true);
      else this.letIn(hello);
    } else if (owner) {
      // It may have been removed between its first message and this one.
      if (!this.engine.data.devices.some((d) => d.id === owner)) return this.reject('unknown-device');
      this.session = this.engine.admit({ ...hello, id: owner }, this, false);
    } else {
      if (this.engine.approval) return this.reject('busy');
      this.send({ t: 'pending' });
      this.cancelApproval = this.engine.requestApproval(sas, hello, (answer) => {
        this.cancelApproval = null;
        if (answer === 'allow') this.letIn(hello);
        else this.reject('denied', answer === 'deny' ? 'denied' : answer);
      });
    }
  }
  private letIn(newcomer: Hello): void {
    this.session = this.engine.admit(newcomer, this, true);
    if (this.via === 'lan') this.engine.platform.newcomer?.(this.id);
  }

  /** The device left this relay. Its session may well go on without it. */
  gone(): void {
    this.dead = true;
    const { session } = this;
    this.session = null;
    this.reset();
    session?.detach(this);
  }
  close(): void {
    this.dead = true;
    this.session = null;
    this.reset();
    this.relay.forget(this.id);
  }
}
