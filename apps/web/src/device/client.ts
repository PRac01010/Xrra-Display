import {
  DEFAULT_PREFS,
  type DeviceCaps,
  DeviceHandshake,
  type DeviceMsg,
  type DevicePrefs,
  type DisplayInfo,
  type HostCaps,
  type HostMsg,
  HubClient,
  type InputEvent,
  inviteId,
  type LinkStats,
  parseHandshake,
  parseHostMsg,
  type RejectReason,
  randomBytes,
  type ScreenInfo,
  type SecureChannel,
  type SocketLike,
  toB64,
} from '@xrra/core';
import { about, capabilities, type Memory } from './env.ts';
import { RelayView } from './relay-view.ts';
import { RtcView } from './rtc-view.ts';
import type { LostReason, View, ViewEvents } from './view.ts';

export type Stage =
  /** Reaching the relay. */
  | 'connecting'
  /** No computer uses this code, or none was given. */
  | 'nowhere'
  /** The relay works but the computer is not there. */
  | 'offline'
  /** Another computer answers instead. It gets nothing from this page unless the person chooses it. */
  | 'other'
  /** The computer is not accepting new devices right now. */
  | 'locked'
  /** Both screens show `digits`; someone has to press Allow. */
  | 'digits'
  | 'preparing'
  | 'live'
  /** Was live, coming back. The last picture stays visible. */
  | 'reconnecting'
  | 'ended';

export type EndReason = Extract<HostMsg, { t: 'bye' }>['why'] | 'denied' | 'version';

export interface ClientState {
  stage: Stage;
  /** Plain words from the computer about what it is doing or what is wrong. */
  note: string;
  digits: string;
  ended: EndReason | null;
  room: string;
  /** What to ask this relay for next time. Empty when it only ever leads to one computer. */
  address: string;
  /** The room of the computer that answers instead of ours. */
  other: string;
  hostName: string;
  hostOs: 'mac' | 'windows' | 'linux' | 'browser';
  hostCaps: HostCaps;
  tint: number;
  prefs: DevicePrefs;
  displays: DisplayInfo[];
  stats: LinkStats | null;
  /** A one-time secret for setting this device up in a second place. */
  ticket: string;
  stable: string;
  /** The browser refuses to play until the screen is tapped. */
  blocked: boolean;
  usedInvite: boolean;
}

export interface ClientOptions {
  url: string;
  room: string;
  token: Uint8Array | null;
  memory: Memory;
  /** Pictures are added here. */
  stage: HTMLElement;
  screen(): ScreenInfo;
}

const NO_CAPS: HostCaps = { extend: false, input: false, touch: false, pen: false, audio: false };
const REPLY_MS = 6000;
const REPLY_MAX_MS = 30_000;
const LOCKED_RETRY_MS = 2500;
/** Tries with digits: a few at once, for people who start over, and then a slow trickle. The computer does the same. */
const SAS_BURST = 5;
const SAS_EVERY_MS = 3000;
const LOOK_MS = 4000;
const LOOK_MAX_MS = 60_000;
const NEXT_MS = 12_000;
/** On the local network, the computer lets a device in that it knows within a moment. */
const PROOF_MS = 20_000;
const REFUSED_MS = 60_000;
const OTHER_MAX_MS = 5000;
/** A hosted relay costs its owner money per connected second, so leave once it is not needed. */
const PARK_MS = 30_000;

/** Everything on the device side except drawing buttons: pairing, connections, recovery. */
export class DeviceClient {
  state: ClientState;
  private hub: HubClient | null = null;
  /** Whether to go the same way next time, because it led to our computer or has not been tried. */
  private reached = true;
  /** Whether that way is the name of the computer instead of the address of this page. */
  private byName = false;
  /** The room we are in, and that of the computer this page belongs to, once it knows one. */
  private room = '';
  private home: string;
  /** How often another computer answered since ours last did, and how often nobody has since then. */
  private others = 0;
  private nobody = 0;
  private handshake: DeviceHandshake | null = null;
  private credential: 'secret' | 'token' | 'none' = 'none';
  private channel: SecureChannel | null = null;
  private welcomed = false;
  private readonly page = toB64(randomBytes(12));
  /** The computer said it does not know our saved secret. Anyone in between can say that, so the secret is kept. */
  private refused = false;
  private unanswered = 0;
  private sasLeft = SAS_BURST;
  private sasAt = 0;
  /** Looks at a hosted relay that did not have the computer. */
  private absences = 0;
  /** The screen as the computer last heard of it. */
  private told = '';
  private caps: DeviceCaps = { rtc: false, decoders: [], touch: 0, apple: false };
  private current: View | null = null;
  private healthy = false;
  /** Nothing has arrived for a moment. It may come back by itself, but the picture is stuck and people should know. */
  private quiet = false;
  /** What the computer says about the running picture. It does not explain why one is stuck. */
  private remark = '';
  private next: RtcView | null = null;
  private nextTimer: ReturnType<typeof setTimeout> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private proof: ReturnType<typeof setTimeout> | undefined;
  private park: ReturnType<typeof setTimeout> | undefined;
  private ticker: ReturnType<typeof setInterval> | undefined;
  private readonly pings = new Map<number, (ms: number) => void>();
  private pingId = 0;
  private over = false;
  private ready = false;
  private misses = 0;
  private readonly listeners = new Set<() => void>();
  onResize: () => void = () => {};

  constructor(private readonly o: ClientOptions) {
    // Anything shorter is a code that somebody typed. It does not tell which computer it leads to.
    this.home = o.room.length > 12 ? o.room : '';
    const known = o.memory.rooms;
    // One that we do not know yet may have answered under the name of the one before.
    const last = known.find((r) => r.room === o.room) ?? (this.home || !o.room ? known.pop() : undefined);
    this.state = {
      stage: 'connecting',
      note: '',
      digits: '',
      ended: null,
      room: o.room,
      address: o.room,
      other: '',
      hostName: '',
      hostOs: 'browser',
      hostCaps: NO_CAPS,
      tint: 0,
      prefs: DEFAULT_PREFS,
      displays: [],
      stats: null,
      ticket: '',
      stable: last?.stable ?? '',
      blocked: false,
      usedInvite: false,
    };
  }

  async start(): Promise<void> {
    this.caps = await capabilities();
    if (this.over) return;
    this.ready = true;
    this.dial();
    this.ticker = setInterval(() => this.tick(), 1000);
  }

  subscribe(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  private set(patch: Partial<ClientState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  /** The picture on screen, for mapping touches onto it. */
  get picture(): View | null {
    return this.current;
  }

  // Relay and pairing

  private dial(): void {
    // Before we know what this browser can do, there is nothing true to say about it.
    if (this.over || !this.ready || this.hub) return;
    this.hub = new HubClient({
      url: this.o.url,
      makeSocket: (url) => this.socket(url),
      // A typed code changes when the computer restarts. The room it led to does not.
      role: { join: this.room || this.o.room },
      events: {
        state: (s) => {
          if (s === 'ready') {
            const room = this.hub?.room;
            if (!room) return this.nowhere();
            this.nobody = 0;
            if (!this.expects(room)) return this.stranger(room);
            this.room = room;
            this.others = 0;
            // The app's own relay has the only one, whatever the page asks for.
            this.set({ room, address: this.o.room && !this.hub?.media ? room : '' });
            // The relay says nothing when the computer is absent, so silence is the message.
            this.retry = setTimeout(() => this.absent(), 1500);
            this.distrust();
          } else if (s === 'waiting') {
            this.forgetChannel();
            if (this.current?.kind === 'relay') this.healthy = false;
            // Neither at the address nor under the name.
            if (++this.nobody > 2) this.others = 0;
            // Once we know the computer, a silent relay means the app there is closed or the computer sleeps.
            this.idle(this.state.hostName ? 'offline' : 'connecting');
          }
        },
        host: (on) => {
          this.forgetChannel();
          this.refused = false;
          this.unanswered = this.absences = 0;
          if (on) this.shake();
          else this.absent();
        },
        message: (_from, d) => this.hear(d),
        binary: (b) => {
          if (!this.channel || !(this.current instanceof RelayView)) return;
          try {
            this.current.receive(this.channel.openBytes(b));
          } catch {}
        },
      },
    }).start();
  }

  /**
   * The address this page came from may be gone, because the computer moved from cable to Wi-Fi or the router gave it
   * another one. Its name still leads to it, but not every device can look up names. So they take turns.
   */
  private socket(url: string): SocketLike {
    const { stable } = this.state;
    if (!this.reached && stable && url.startsWith('ws:')) this.byName = !this.byName;
    this.reached = false;
    return new WebSocket(this.byName ? `ws://${stable}/api/ws` : url) as unknown as SocketLike;
  }

  /**
   * Anyone on the network can answer at the address of a computer or under its name. So a page that knows its computer
   * accepts no other. A code is different: a person has just typed or scanned it.
   */
  private expects(room: string): boolean {
    const { memory, token } = this.o;
    const known = memory.rooms.some((r) => r.room === room);
    // One that the person chose but that has not let us in yet does not replace those that have.
    if (this.home) return room === this.home || (known && !memory.secret(this.home));
    return known || !!(this.o.room || token) || !memory.rooms.length;
  }

  /** Ours may be back any moment, at the address or under its name. */
  private stranger(room: string): void {
    this.hangUp();
    this.room = this.home;
    this.others++;
    this.set({ other: room, room: this.home || (this.o.memory.rooms.pop()?.room ?? '') });
    this.idle('offline');
    this.retry = setTimeout(() => this.dial(), Math.min(OTHER_MAX_MS, 1000 * 2 ** (this.others - 1)));
  }

  /** The room alone proves nothing. Whoever claims it and then does not let us in must not keep us from ours. */
  private distrust(): void {
    clearTimeout(this.proof);
    if (!this.o.url.startsWith('ws:')) return;
    this.proof = setTimeout(() => {
      // Without a secret somebody has to press Allow first. And absent() dials again by itself, less and less often,
      // but anyone can claim that our computer is absent, so not while there is a second place to look for it.
      const absent = this.absences && !this.state.stable;
      if (absent || !(this.o.token || this.o.memory.secret(this.room))) return this.distrust();
      this.hangUp();
      this.dial();
    }, PROOF_MS);
  }

  private nowhere(): void {
    this.hangUp();
    const last = this.o.memory.rooms.pop()?.room;
    if (!this.o.room && last) {
      this.o.room = this.home = last;
      this.dial();
      return;
    }
    this.set({ stage: this.current ? 'reconnecting' : 'nowhere' });
    // The computer may only be reconnecting, so ask again for a while. Not forever: hosted relays cost money.
    if (this.home || (this.o.room && this.misses++ < 10)) this.retry = setTimeout(() => this.dial(), 3000);
  }

  /**
   * The relay answers, but the computer is not on it. A hosted relay can run as several copies that do not
   * know of each other, and a new connection may reach another one. So look again, less and less often.
   */
  private absent(): void {
    this.idle('offline');
    if (this.over || !this.hub || this.hub.media) return;
    const wait = Math.min(LOOK_MAX_MS, LOOK_MS * 1.5 ** this.absences++);
    // Hosted relays charge for open connections. After a few minutes, only connect to look.
    if (this.absences > 8) this.hangUp();
    this.retry = setTimeout(() => {
      this.hangUp();
      this.dial();
    }, wait);
  }

  private hangUp(): void {
    clearTimeout(this.proof);
    this.hub?.stop();
    this.hub = null;
    this.forgetChannel();
  }

  /** Shows a waiting state, unless there is a working picture to look at or a refusal to read. */
  private idle(stage: 'connecting' | 'offline' | 'locked'): void {
    if (this.over || this.healthy || this.state.ended) return;
    if (stage !== 'offline') clearTimeout(this.retry);
    // A computer that moves can leave its address to another one. Its name leads to it a second later.
    const other = this.others > 1;
    this.set({ stage: other ? 'other' : this.current ? 'reconnecting' : stage, note: '' });
  }

  private forgetChannel(): void {
    clearTimeout(this.retry);
    this.handshake = null;
    this.channel = null;
    this.welcomed = false;
  }

  private shake(): void {
    if (this.over) return;
    clearTimeout(this.retry);
    const secret = this.refused ? null : this.o.memory.secret(this.room);
    if (secret) {
      this.credential = 'secret';
      this.handshake = new DeviceHandshake('psk', inviteId(secret), secret);
    } else if (this.o.token) {
      this.credential = 'token';
      this.handshake = new DeviceHandshake('psk', inviteId(this.o.token), this.o.token);
    } else if (this.refused) {
      // Comparing digits instead would let whoever sent the refusal pose as the computer. So only after a tap.
      return this.refuse('removed');
    } else if (!this.expects(this.room)) {
      // The code was an old one, and this is not the computer that made it.
      return this.stranger(this.room);
    } else {
      const now = performance.now();
      this.sasLeft = Math.min(SAS_BURST, this.sasLeft + (now - this.sasAt) / SAS_EVERY_MS);
      this.sasAt = now;
      // Someone in between who sees the digits of every try could go on until they match those on the computer.
      if (this.sasLeft < 1) {
        this.retry = setTimeout(() => this.shake(), SAS_EVERY_MS * (1 - this.sasLeft));
        return;
      }
      this.sasLeft--;
      this.credential = 'none';
      this.handshake = new DeviceHandshake('sas');
    }
    this.hub?.send(JSON.stringify(this.handshake.offer));
    // Longer each time, or a network slower than this would never get to use a reply.
    const patience = Math.min(REPLY_MAX_MS, REPLY_MS * 2 ** this.unanswered++);
    this.retry = setTimeout(() => this.shake(), patience);
  }

  private hear(d: string): void {
    try {
      if (d.startsWith('{')) this.negotiate(d);
      else if (this.channel) this.receive(parseHostMsg(this.channel.open(d)), true);
    } catch (e) {
      console.warn('ignored a message:', e instanceof Error ? e.message : e);
    }
  }

  private negotiate(d: string): void {
    const m = parseHandshake(JSON.parse(d));
    // Once a channel exists, unsealed messages can only be stale or forged.
    if (m.h === 0 && (this.handshake || !this.welcomed)) this.rejected(m.err);
    else if (m.h === 2 && m.to === this.handshake?.offer.commit) {
      const hs = this.handshake;
      this.handshake = null;
      clearTimeout(this.retry);
      // This message got through. If the direct connection is still quiet, it is gone.
      const live = this.healthy && !this.quiet && this.current?.kind === 'rtc' ? this.current.gen : undefined;
      const hello: DeviceMsg = {
        t: 'hello',
        v: 1,
        id: this.o.memory.id,
        ...about,
        screen: this.tell(),
        caps: this.caps,
        page: this.page,
        ...(live !== undefined && { live }),
      };
      const { channel, sas, reveal } = hs.finish(m, JSON.stringify(hello));
      this.channel = channel;
      this.hub?.send(JSON.stringify(reveal));
      if (this.credential === 'none') this.set({ digits: sas });
      this.retry = setTimeout(() => {
        if (!this.welcomed && this.state.stage !== 'digits') this.shake();
      }, REPLY_MS);
    }
  }

  private rejected(err: RejectReason): void {
    this.forgetChannel();
    const again = (ms: number): void => {
      this.retry = setTimeout(() => this.shake(), ms);
    };
    switch (err) {
      case 'unknown-device':
      case 'expired':
        // Removed on the computer, or the code was already used. Fall back to the next way in.
        if (this.credential === 'secret') this.refused = true;
        else if (this.credential === 'token') {
          this.o.token = null;
          this.set({ usedInvite: true });
        }
        this.shake();
        break;
      case 'pairing-closed':
      case 'busy':
        this.idle('locked');
        again(LOCKED_RETRY_MS);
        break;
      case 'denied':
        this.refuse('denied');
        break;
      case 'version':
        this.refuse('version');
        break;
    }
  }

  /**
   * A refusal is not sealed, so anyone in between can send it. A page that is paired says what it was told, asks again
   * from time to time and goes on once its computer lets it in.
   */
  private refuse(why: EndReason): void {
    // An old code can lead to another computer, and what that one says does not count.
    this.o.token = null;
    if (!this.expects(this.room)) return this.stranger(this.room);
    if (!this.o.memory.secret(this.room)) return this.finish(why);
    this.hangUp();
    if (!this.healthy) {
      this.clear();
      this.set({ stage: 'ended', ended: why, stats: null });
    }
    this.retry = setTimeout(() => this.dial(), REFUSED_MS);
  }

  // Messages from the computer

  private receive(m: HostMsg, relayed = false): void {
    // Connections stay open a moment after the end. What still arrives must not cover the last screen.
    if (this.over) return;
    switch (m.t) {
      case 'pending':
        clearTimeout(this.retry);
        this.set({ stage: 'digits' });
        break;
      case 'welcome':
        // Without a shared secret the digits come first, always.
        if (this.credential === 'none' && this.state.stage !== 'digits') break;
        clearTimeout(this.retry);
        clearTimeout(this.proof);
        this.welcomed = this.reached = true;
        this.unanswered = 0;
        this.home = this.room;
        this.o.memory.remember(this.room, m.secret, m.host.name, m.stable);
        this.o.token = null;
        this.set({
          hostName: m.host.name,
          hostOs: m.host.os,
          hostCaps: m.caps,
          tint: m.tint,
          prefs: m.prefs,
          displays: m.displays,
          stable: m.stable ?? '',
          digits: '',
          usedInvite: false,
          ended: null,
          ...(!this.healthy && { stage: this.current ? 'reconnecting' : 'preparing' }),
        });
        if (document.hidden) this.send({ t: 'visible', on: false });
        // It may have been turned while someone was walking over to press Allow.
        this.resized();
        break;
      case 'state': {
        const running = m.phase === 'live' || m.phase === 'paused';
        // The last picture that came through the relay stays, so only the computer can tell whether more will follow.
        if (this.current?.kind === 'relay') this.healthy = running && this.current.width > 0;
        const live = this.healthy && !this.quiet;
        const note = m.note ?? '';
        this.remark = running ? note : '';
        this.set({
          note: running && !live ? '' : note,
          stage: live ? 'live' : this.current ? 'reconnecting' : 'preparing',
        });
        break;
      }
      case 'offer':
        this.dropNext();
        this.next = new RtcView(m, this.events(m.gen, relayed));
        this.next.el.className = 'picture arriving';
        // Has to be in the page: iOS does not play detached videos.
        this.o.stage.prepend(this.next.el);
        this.expect(m.gen);
        break;
      case 'ice':
        if (this.next?.gen === m.gen) this.next.candidate(m.c);
        else if (this.current instanceof RtcView && this.current.gen === m.gen) this.current.candidate(m.c);
        break;
      case 'relay':
        if (this.current instanceof RelayView && this.current.gen === m.gen) this.current.restart(m.codec);
        else {
          const view = new RelayView(m, this.events(m.gen));
          this.current?.close();
          this.current = view;
          this.healthy = this.quiet = false;
          view.el.className = 'picture';
          this.o.stage.appendChild(view.el);
        }
        break;
      case 'prefs':
        if (m.stable) this.o.memory.remember(this.room, undefined, this.state.hostName, m.stable);
        this.set({ prefs: m.prefs, displays: m.displays, hostCaps: m.caps, stable: m.stable ?? this.state.stable });
        break;
      case 'ticket':
        this.set({ ticket: m.token });
        break;
      case 'pong':
        this.pings.get(m.id)?.(performance.now());
        break;
      case 'bye':
        if (m.why === 'removed') this.o.memory.forget(this.room);
        // The app was closed or restarted. Stay ready, so everything returns with it.
        if (m.why === 'quit') {
          this.clear();
          this.set({ stage: 'offline', note: '' });
          this.unpark();
        } else this.finish(m.why);
        break;
    }
  }

  private expect(gen: number): void {
    this.nextTimer = setTimeout(() => {
      // Nothing is sent or painted while the page is hidden.
      if (document.hidden) this.expect(gen);
      else this.lost(gen, 'ice');
    }, NEXT_MS);
  }

  private events(gen: number, relayed = false): ViewEvents {
    return {
      // Answer the way the question came. After a crash of the computer's app, the old connection looks fine for
      // seconds and swallows everything.
      signal: (m) => void ((relayed && this.send(m, false, true)) || this.send(m)),
      message: (m) => {
        if (this.next?.gen === gen || this.current?.gen === gen) this.receive(m);
      },
      first: () => this.promote(gen),
      quiet: () => {
        if (this.current?.gen !== gen || !this.healthy) return;
        this.quiet = true;
        this.set({ stage: 'reconnecting', note: '' });
        // Have the way around ready, in case this is not over in a second.
        this.unpark();
        this.detour();
      },
      resized: () => {
        if (this.current?.gen === gen) this.onResize();
      },
      lost: (why) => this.lost(gen, why),
      blocked: () => this.set({ blocked: true }),
    };
  }

  /** The new connection shows a picture, so the old one can go. */
  private promote(gen: number): void {
    if (this.over) return;
    if (this.next?.gen === gen) {
      const old = this.current;
      this.current = this.next;
      this.next = null;
      clearTimeout(this.nextTimer);
      this.current.el.className = 'picture';
      old?.close();
    } else if (this.current?.gen !== gen) return;
    const doubted = this.quiet;
    this.healthy = true;
    this.quiet = false;
    // Browsers saving power show the first image of a video that they refuse to play.
    const { el } = this.current;
    this.set({ stage: 'live', note: this.remark, blocked: el instanceof HTMLVideoElement && el.paused });
    this.onResize();
    clearTimeout(this.park);
    if (this.current?.kind === 'rtc') {
      this.send({ t: 'shown', gen, f: 0 });
      // A complaint may still be on its way through the relay, and must not have the last word.
      if (doubted) this.send({ t: 'shown', gen, f: 0 }, false, true);
      this.park = setTimeout(() => {
        if (this.healthy && this.hub && !this.hub.media) this.hangUp();
      }, PARK_MS);
    }
  }

  /**
   * Nothing arrives directly any more. If the computer answers through the relay, the network is fine and only the
   * direct way is blocked, for example by a VPN that was just switched on. Waiting for it would be in vain.
   */
  private async detour(): Promise<void> {
    const view = this.current;
    if (!view || (await this.ping(3000, true)) === null || !this.quiet || view !== this.current) return;
    this.send({ t: 'trouble', gen: view.gen, why: 'quiet' }, false, true);
  }

  private unpark(): void {
    clearTimeout(this.park);
    if (this.hub) this.hub.poke();
    else this.dial();
  }

  private lost(gen: number, why: LostReason): void {
    if (this.over) return;
    if (this.next?.gen === gen) {
      this.dropNext();
      // The relay may have been let go, and then the picture that stays is the way to say so.
      if (!this.send({ t: 'trouble', gen, why }, false, true)) this.send({ t: 'trouble', gen, why });
      return;
    }
    if (this.current?.gen !== gen) return;
    // A relay view can fail before its first picture. A direct one is not current before that.
    if (!this.healthy && this.current.kind === 'rtc') return;
    // When only the picture is at fault, the connection itself is the surest way to say so.
    const told = why !== 'ice' && this.current.send({ t: 'trouble', gen, why }, false);
    this.healthy = false;
    this.quiet = why === 'ice' && this.current.kind === 'rtc';
    this.set({ stage: 'reconnecting', note: '', stats: null });
    this.unpark();
    // With the relay parked, the old connection is all there is. It may yet recover and deliver this.
    if (!told && !this.send({ t: 'trouble', gen, why }, false, true))
      this.current.send({ t: 'trouble', gen, why }, false);
  }

  private clear(): void {
    this.dropNext();
    this.current?.close();
    this.current = null;
    this.healthy = this.quiet = false;
  }

  private dropNext(): void {
    clearTimeout(this.nextTimer);
    this.next?.close();
    this.next = null;
  }

  // Sending

  send(m: DeviceMsg, fast = false, viaRelay = false): boolean {
    const direct = (): boolean => !viaRelay && (this.healthy || this.quiet) && !!this.current?.send(m, fast);
    const relayed = (): boolean => !!this.channel && !!this.hub?.send(this.channel.seal(JSON.stringify(m)));
    // A connection that has gone quiet still takes everything and may deliver none of it, or all of it later. So keys
    // stay on it: a press that arrives after its release would be held for good.
    if (!this.quiet || m.t === 'input') return direct() || relayed();
    const sent = relayed();
    // Of choices and turns the last one counts, so it has to be the last one there as well.
    return ((!sent || m.t === 'prefs' || m.t === 'screen') && direct()) || sent;
  }
  input(e: InputEvent[], fast: boolean): void {
    if (this.healthy && this.state.hostCaps.input) this.send({ t: 'input', e }, fast);
  }
  setPrefs(patch: Partial<DevicePrefs>): void {
    // Shown at once; the computer confirms with its own copy.
    this.set({ prefs: { ...this.state.prefs, ...patch } });
    this.send({ t: 'prefs', patch });
  }
  resized(): void {
    if (!this.welcomed && !this.healthy) return;
    const before = this.told;
    const screen = this.tell();
    if (this.told !== before && !this.send({ t: 'screen', screen })) this.told = '';
  }
  private tell(): ScreenInfo {
    const screen = this.o.screen();
    this.told = JSON.stringify(screen);
    return screen;
  }
  askForTicket(): void {
    if (!this.state.ticket) this.send({ t: 'ticket' });
  }

  // Staying alive

  private tick(): void {
    if (this.quiet) this.detour();
    const view = this.current;
    if (!view || !this.healthy) return;
    if (view instanceof RelayView)
      this.ping(3000).then((ms) => {
        if (ms !== null) view.rtt = ms;
        // The relay may be gone without a word. This only asks it, so a slow network is left alone.
        else if (view === this.current) this.hub?.poke();
      });
    view.stats().then((s) => {
      if (!s || view !== this.current || !this.healthy) return;
      this.set({ stats: s });
      this.send({ t: 'stats', s });
    });
  }

  private ping(timeout: number, viaRelay = false): Promise<number | null> {
    const id = ++this.pingId;
    const from = performance.now();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pings.delete(id);
        resolve(null);
      }, timeout);
      this.pings.set(id, (at) => {
        clearTimeout(timer);
        this.pings.delete(id);
        resolve(at - from);
      });
      if (!this.send({ t: 'ping', id }, false, viaRelay)) {
        clearTimeout(timer);
        this.pings.delete(id);
        resolve(null);
      }
    });
  }

  setVisible(on: boolean): void {
    if (this.over) return;
    this.send({ t: 'visible', on });
    if (on) this.wake();
  }

  /**
   * After sleep or an app switch, connections often look open although they are long dead.
   * Only an answer from the other side counts.
   */
  async wake(): Promise<void> {
    if (this.over || document.hidden) return;
    this.current?.play();
    this.hub?.poke();
    const view = this.current;
    if (!view || !this.healthy) return this.unpark();
    if ((await this.ping(1500)) === null && this.current === view) this.lost(view.gen, 'ice');
  }

  tapped(): void {
    this.current?.play();
    this.next?.play();
    if (this.state.blocked) this.set({ blocked: false });
  }

  leave(): void {
    if (this.over) return;
    this.send({ t: 'bye' });
    this.finish('stopped');
  }

  private finish(why: EndReason): void {
    this.over = true;
    clearTimeout(this.retry);
    clearTimeout(this.proof);
    clearTimeout(this.park);
    clearInterval(this.ticker);
    this.set({ stage: 'ended', ended: why, stats: null });
    // Let a last goodbye out before the connections close.
    setTimeout(() => {
      this.clear();
      this.hub?.stop();
      this.hub = null;
    }, 80);
  }
}
