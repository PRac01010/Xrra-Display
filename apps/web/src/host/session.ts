import type { DeviceMsg, DevicePrefs, Hello, HostMsg, LinkStats } from '@xrra/core';
import { type Capture, type CapturePool, captureKey } from './capture.ts';
import type { Link, Quality, SendStats } from './link.ts';
import type { HostPlatform, KnownDevice, OpenScreen } from './platform.ts';
import { RelayLink } from './relay-link.ts';
import { RtcLink } from './rtc-link.ts';

/** The sealed message path to one device through a relay. */
export interface Signal {
  readonly via: 'lan' | 'web';
  /** The relay carries video as well as messages. */
  readonly media: boolean;
  send(m: HostMsg): boolean;
  frame(bytes: Uint8Array): boolean;
  close(): void;
}

export interface SessionHost {
  readonly platform: HostPlatform;
  readonly captures: CapturePool;
  readonly sessions: ReadonlyMap<string, DeviceSession>;
  changed(): void;
  /** The device's stored settings changed. */
  saved(): void;
  /** Pictures per second every device can have while the processor is busy. */
  readonly pace: { readonly limit: number; readonly choppy: boolean };
  /** A session has new numbers. */
  measured(): void;
  /** Forget the session. From now on the same device starts a new one. */
  ended(session: DeviceSession): void;
  /** A one-time invite for the same device. */
  ticket(device: KnownDevice): string;
  readonly identity: { id: string; name: string };
}

export type Phase = 'preparing' | 'connecting' | 'live' | 'paused' | 'away' | 'error';
export type ByeReason = Extract<HostMsg, { t: 'bye' }>['why'];

const BITRATE: Record<DevicePrefs['quality'], number> = { sharp: 40e6, balanced: 15e6, 'data-saver': 4e6 };
const FULL_HD = 1920 * 1200;
const RTC_RETRY_MS = [0, 1000, 3000, 8000, 15_000, 30_000];
/** A direct path is usually there within a second. Nobody should look at nothing until it has failed for certain. */
const RELAY_AFTER_MS = 2000;
/** While relay video is running, keep looking for a direct path, but not so often that it disturbs. */
const UPGRADE_MS = 30_000;
/** A smaller picture after a first one that never came gets this long, then all pixels get another chance. */
const FULL_SIZE_AGAIN_MS = 10_000;
const NO_PICTURE = 'The connection works, but this device shows no picture. Trying a simpler video format.';
const NO_PATH =
  'This device and the computer are not allowed to talk to each other directly. Check that both are on the same Wi-Fi (not a guest network) and that no VPN is on.';

const TOO_BUSY =
  'Moving pictures are a lot of work for the computer right now, so they look choppy. Text is sharp as soon as it stands still. Fewer screens at once, or a smaller one, helps.';

let lastGen = Math.floor(Date.now() / 1000) % 900_000_000;

/**
 * Everything about one device, for as long as it is around. It outlives individual connections.
 *
 * Events only record what changed and call `kick()`. One loop then compares what is wanted with what
 * exists, so any mix of rotation, sleep, Wi-Fi changes and settings changes ends in the right state.
 */
export class DeviceSession {
  phase: Phase = 'preparing';
  note = '';
  screen: OpenScreen | null = null;
  deviceStats: LinkStats | null = null;
  sendStats: SendStats | null = null;
  since = Date.now();
  /** The relay it last arrived through. */
  cameBy: 'lan' | 'web' = 'lan';

  private signal: Signal | null = null;
  private hello: Hello;
  private visible = true;
  private current: Link | null = null;
  private healthy = false;
  /** The device has shown a picture from the current connection. Being connected is not enough. */
  private proven = false;
  private noPicture = false;
  /** The device says that nothing arrives directly any more, although the relay works. */
  private cut = false;
  private next: RtcLink | null = null;
  private video: Capture | null = null;
  private videoKey = '';
  private audio: Capture | null = null;
  private audioKey = '';
  private audioNote = '';
  private screenKey = '';
  private rtcFailures = 0;
  private rtcNotBefore = 0;
  private dialled = 0;
  /** The last attempt at a direct path came to nothing, so the next one probably will too. */
  private blocked = false;
  private readonly banned = new Set<string>();
  /**
   * Smaller once the device showed nothing at full size. That can be too much for an old tablet, but the first picture
   * may also just have been late, on bad Wi-Fi or a busy computer. So it is tried again from time to time.
   */
  private maxPixels = Number.POSITIVE_INFINITY;
  private fullAt = 0;
  private fullWait = FULL_SIZE_AGAIN_MS;
  /** `next` has all pixels again, while the current connection keeps showing the smaller picture. */
  private trial = false;
  /** Through the relay, send images: the device cannot decode video there. */
  private stills = false;
  private errors = 0;
  private over = false;
  private dirty = false;
  private running = false;
  private wake: ReturnType<typeof setTimeout> | undefined;
  private wakeAt = Number.POSITIVE_INFINITY;
  private grace: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly device: KnownDevice,
    private readonly host: SessionHost,
    hello: Hello,
  ) {
    this.hello = hello;
  }

  get key(): string {
    return this.device.id;
  }
  get path(): 'direct' | 'relay' | 'none' {
    return this.current ? (this.current.kind === 'rtc' ? 'direct' : 'relay') : 'none';
  }
  get via(): 'lan' | 'web' | null {
    return this.signal?.via ?? null;
  }
  get size(): Hello['screen'] {
    return this.hello.screen;
  }

  private get present(): boolean {
    return this.signal !== null || (this.current?.kind === 'rtc' && this.healthy);
  }

  attach(signal: Signal, hello: Hello, secret?: string): void {
    const resumed = this.current?.kind === 'rtc' && this.healthy && hello.live === this.current.gen;
    // The device may have the page open twice. The newest one wins. A page that merely lost its connection
    // must not hear this: its old connection can come back to life at any moment.
    const second = hello.page !== this.hello.page;
    if (!resumed) {
      if (second && this.current?.kind === 'rtc') this.current.send({ t: 'bye', why: 'elsewhere' });
      this.dropLinks();
    } else this.dropNext();
    if (this.signal && this.signal !== signal) {
      if (second) this.signal.send({ t: 'bye', why: 'elsewhere' });
      this.signal.close();
      if (this.current?.kind === 'relay') this.dropCurrent();
    }
    this.signal = signal;
    this.cameBy = signal.via;
    this.hello = hello;
    this.visible = true;
    this.rtcFailures = 0;
    this.rtcNotBefore = 0;
    clearTimeout(this.grace);
    this.grace = undefined;
    const { platform } = this.host;
    signal.send({
      t: 'welcome',
      v: 1,
      host: { ...this.host.identity, os: platform.os },
      ...(secret && { secret }),
      caps: platform.caps,
      prefs: this.device.prefs,
      displays: [...platform.displays],
      tint: this.device.tint,
      ...(platform.stable && { stable: platform.stable }),
    });
    this.show(resumed ? 'live' : 'preparing', '', true);
    this.kick();
  }

  detach(signal: Signal): void {
    if (this.signal !== signal) return;
    this.signal = null;
    if (this.current?.kind === 'relay') this.dropCurrent();
    this.dropNext();
    this.kick();
  }

  /** The surroundings changed: monitors, permissions, sleep. Cheap when nothing is actually stale. */
  refresh(): void {
    this.screenKey = '';
    this.pushPrefs();
    this.kick();
  }

  private pushPrefs(): void {
    const { displays, caps, stable } = this.host.platform;
    this.send({ t: 'prefs', prefs: this.device.prefs, displays: [...displays], caps, ...(stable && { stable }) });
  }

  setPrefs(patch: Partial<DevicePrefs>): void {
    Object.assign(this.device.prefs, patch);
    if (patch.link) {
      this.rtcFailures = 0;
      this.rtcNotBefore = 0;
    }
    this.host.saved();
    this.pushPrefs();
    this.host.changed();
    this.kick();
  }

  private send(m: HostMsg): boolean {
    if (this.current?.kind === 'rtc' && this.healthy && this.current.send(m)) return true;
    return this.signal?.send(m) ?? false;
  }

  receive(m: DeviceMsg, from: Link | null): void {
    // Connections stay open a moment longer, to let a goodbye out.
    if (this.over) return;
    switch (m.t) {
      case 'input':
        this.host.platform.input(this.key, m.e);
        break;
      case 'screen':
        this.hello.screen = m.screen;
        this.kick();
        break;
      case 'answer':
        if (this.next?.gen === m.gen) this.next.answer(m.sdp);
        break;
      case 'ice':
        if (this.next?.gen === m.gen) this.next.candidate(m.c);
        else if (this.current instanceof RtcLink && this.current.gen === m.gen) this.current.candidate(m.c);
        break;
      case 'prefs':
        this.setPrefs(m.patch);
        break;
      case 'trouble':
        this.trouble(m.gen, m.why);
        break;
      case 'shown':
        if (this.next?.gen === m.gen) {
          if (this.trial) {
            this.maxPixels = Number.POSITIVE_INFINITY;
            this.banned.delete('video/h264');
          }
          this.promote();
        }
        if (this.current?.gen !== m.gen) break;
        if (this.current instanceof RelayLink) this.current.acknowledge(m.f);
        else {
          const first = !this.proven;
          this.proven = true;
          this.noPicture = this.blocked = false;
          this.rtcFailures = 0;
          if (!this.healthy) this.recovered();
          // All pixels may be next.
          else if (first) this.kick();
        }
        break;
      case 'keyframe':
        if (this.current instanceof RelayLink && this.current.gen === m.gen) this.current.keyframe();
        break;
      case 'stats':
        this.deviceStats = m.s;
        if (this.path !== 'none') this.device.path = this.path;
        this.current?.stats().then((s) => {
          this.sendStats = s;
          this.host.measured();
          this.host.changed();
        });
        break;
      case 'visible':
        this.visible = m.on;
        if (!m.on) this.host.platform.release(this.key);
        this.kick();
        break;
      case 'ticket':
        this.send({ t: 'ticket', token: this.host.ticket(this.device) });
        break;
      case 'ping':
        if (!from?.send({ t: 'pong', id: m.id })) this.signal?.send({ t: 'pong', id: m.id });
        break;
      case 'bye':
        this.end();
        break;
    }
  }

  private async trouble(gen: number, why: Extract<DeviceMsg, { t: 'trouble' }>['why']): Promise<void> {
    const link = [this.next, this.current].find((l) => l?.gen === gen);
    if (!link) return;
    // A trial that shows nothing changes nothing for the picture that works.
    const picture = (why === 'no-frames' || why === 'decode') && !(link === this.next && this.trial);
    if (link === this.current) {
      this.healthy = false;
      this.cut = why === 'quiet';
    }
    if (picture) {
      const sent = await link.stats().catch(() => null);
      // We sent pictures and the device shows none of them, so ask less of its decoder.
      if (why === 'decode' || sent?.frames) this.simplify(link.kind, sent?.codec ?? '');
      // Nothing was sent, so the capture itself has died without saying so.
      else if (this.screen) this.host.captures.forget(this.screen);
      this.videoKey = '';
    }
    if (this.over) return;
    if (link === this.next) this.nextFailed();
    else if (link === this.current) {
      if (link.kind === 'rtc' && this.proven) return this.kick();
      this.dropCurrent();
      if (link.kind === 'relay') return this.later(500);
      this.noPicture = picture;
      this.rtcFailed();
    }
  }

  private simplify(kind: Link['kind'], codec: string): void {
    if (kind === 'relay') this.stills = true;
    else if (codec === 'video/h265') this.banned.add(codec);
    else if (this.maxPixels > FULL_HD) {
      this.maxPixels = FULL_HD;
      this.fullAt = performance.now() + this.fullWait;
    } else this.banned.add('video/h264');
  }

  /** Sleep for at most `ms`, then look again. */
  private later(ms: number): void {
    const at = performance.now() + ms;
    if (at >= this.wakeAt) return;
    clearTimeout(this.wake);
    this.wakeAt = at;
    this.wake = setTimeout(() => {
      this.wakeAt = Number.POSITIVE_INFINITY;
      this.kick();
    }, ms);
  }

  kick(): void {
    this.dirty = true;
    if (this.running || this.over) return;
    this.running = true;
    (async () => {
      while (this.dirty && !this.over) {
        this.dirty = false;
        try {
          await this.reconcile();
          this.errors = 0;
        } catch (e) {
          this.errors++;
          this.show('error', explain(e));
          this.later(Math.min(10_000, 500 * 2 ** this.errors));
        }
      }
      this.running = false;
    })();
  }

  private async reconcile(): Promise<void> {
    if (!this.present) return this.away();
    clearTimeout(this.grace);
    this.grace = undefined;

    const { prefs } = this.device;
    const size = this.hello.screen;
    const screenKey = JSON.stringify([prefs.mode, prefs.source, prefs.size, prefs.fps > 60, size]);
    if (!this.screen || this.screenKey !== screenKey) {
      if (!this.screen) this.show('preparing', '');
      const opened = await this.host.platform.open({ key: this.key, name: this.device.name, screen: size, prefs });
      if (this.over) return;
      this.screen = opened;
      this.screenKey = screenKey;
    }
    const screen = this.screen;

    const videoKey = captureKey(screen);
    if (!this.video || this.videoKey !== videoKey || this.video.track.readyState === 'ended') {
      // Chromium captures a display once, in the size asked for first, and scales that for everyone who comes later.
      // So after a turn or a new size the old capture has to go before the new one starts, or text gets blurry.
      if (this.videoKey.startsWith(`${screen.displayId}:`)) {
        await this.current?.letGo();
        if (this.over) return;
        this.video?.release();
      }
      const fresh = await this.host.captures.video(screen, (track) => this.current?.letGo(track));
      if (this.over) return fresh.release();
      const old = this.video;
      this.video = fresh;
      this.videoKey = videoKey;
      fresh.track.addEventListener('ended', () => {
        if (this.video !== fresh) return;
        // The display vanished, the computer slept, or the person pressed "stop sharing".
        this.screenKey = '';
        this.videoKey = '';
        this.kick();
      });
      // Both at once: while one is waited for, the other may take its place.
      await Promise.all([this.current?.setVideo(fresh.track), this.next?.setVideo(fresh.track)]);
      old?.release();
    }

    await this.syncAudio(screen);
    for (const link of [this.current, this.next]) {
      await link?.setQuality(this.quality(link === this.next && this.trial));
      await link?.setPaused(!this.visible);
    }
    this.syncLink();
  }

  /** What it asked for, before anybody else is considered. */
  get wantedFps(): number {
    const { quality, fps } = this.device.prefs;
    return quality === 'data-saver' ? Math.min(30, fps) : fps;
  }

  private quality(full = false): Quality {
    const { quality } = this.device.prefs;
    const most = full ? Number.POSITIVE_INFINITY : this.maxPixels;
    return {
      bitrate: BITRATE[quality],
      fps: Math.min(this.wantedFps, Math.max(5, Math.round(this.host.pace.limit))),
      maxPixels: Math.min(most, this.screen?.maxPixels ?? most),
    };
  }

  private async syncAudio(screen: OpenScreen): Promise<void> {
    const want = this.device.prefs.audio && this.host.platform.caps.audio;
    const key = want ? `on:${screen.rev}` : '';
    if (key === this.audioKey && (!this.audio || this.audio.track.readyState === 'live')) return;
    this.audioKey = key;
    this.audio?.release();
    this.audio = null;
    this.audioNote = '';
    if (want)
      try {
        const audio = await this.host.captures.audio(screen);
        if (this.over) return audio.release();
        this.audio = audio;
      } catch {
        // Sound is an extra. Never let it take the picture down with it.
        this.audioNote = 'Sound could not be captured on this computer.';
      }
    const track = this.audio?.track ?? null;
    await Promise.all([this.current?.setAudio(track), this.next?.setAudio(track)]);
  }

  private syncLink(): void {
    const { link } = this.device.prefs;
    const canRtc = this.hello.caps.rtc && link !== 'relay';
    const canRelay = this.signal?.media === true && link !== 'rtc';
    if (!canRtc) this.dropNext();
    if (this.current?.kind === 'rtc' && !canRtc) this.dropCurrent();
    if (this.current?.kind === 'relay' && !canRelay) this.dropCurrent();

    if (this.current?.kind === 'rtc' && this.healthy) {
      if (this.maxPixels <= FULL_HD && this.proven && this.visible && !this.next) {
        const wait = this.fullAt - performance.now();
        if (wait <= 0) this.startRtc();
        else this.later(wait);
      }
      return this.live();
    }
    if (canRtc && !this.next && this.signal) {
      const wait = this.rtcNotBefore - performance.now();
      if (wait <= 0) this.startRtc();
      else this.later(wait);
    }
    if (canRelay && (!this.current || !this.healthy)) {
      // After an outage a direct connection usually comes back by itself, so it is not replaced early. Unless the
      // device hears us through the relay and only there: then something blocks the direct way.
      const early = !this.current || this.cut;
      const wait = this.blocked ? 0 : this.dialled + RELAY_AFTER_MS - Date.now();
      if (!canRtc || this.rtcFailures > 0 || (early && wait <= 0)) this.startRelay();
      else if (early) this.later(wait);
    }

    if (this.current && this.healthy) return this.live();
    if (this.noPicture) this.show('connecting', NO_PICTURE);
    else if (this.rtcFailures > 1 || (!canRtc && !canRelay)) this.show('error', NO_PATH);
    else this.show('connecting', '');
  }

  private live(): void {
    this.show(
      this.visible ? 'live' : 'paused',
      this.screen?.note ?? (this.audioNote || (this.host.pace.choppy ? TOO_BUSY : '')),
    );
  }

  private startRtc(): void {
    const video = this.video;
    if (!video) return;
    const gen = ++lastGen;
    this.dialled = Date.now();
    // Only while something else shows the picture is there nothing to lose.
    this.trial = this.maxPixels <= FULL_HD && !!this.current && this.healthy && performance.now() >= this.fullAt;
    const banned = new Set(this.banned);
    if (this.trial) {
      // Given up after the size, so it may have been just as innocent.
      banned.delete('video/h264');
      this.fullWait *= 4;
      this.fullAt = performance.now() + this.fullWait;
    }
    const isNext = (): boolean => this.next?.gen === gen;
    const isCurrent = (): boolean => this.current?.gen === gen;
    const link: RtcLink = new RtcLink({
      gen,
      video: video.track,
      audio: this.audio?.track ?? null,
      quality: this.quality(this.trial),
      banned,
      paused: !this.visible,
      events: {
        signal: (m) => this.send(m),
        message: (m) => {
          if (isNext() || isCurrent()) this.receive(m, link);
        },
        connected: () => {
          if (isNext()) {
            // Being connected does not mean the device can show it. Until it does, keep what works.
            if (this.healthy && (this.current?.kind === 'relay' || this.trial)) return;
            this.promote();
          }
          if (isCurrent()) this.recovered();
        },
        wobble: () => {
          if (!isCurrent()) return;
          this.healthy = false;
          this.host.platform.release(this.key);
          this.kick();
        },
        failed: () => {
          if (isNext()) this.nextFailed();
          else if (isCurrent()) {
            this.dropCurrent();
            this.kick();
          }
        },
      },
    });
    this.next = link;
  }

  /** The current connection works, perhaps again after a silence, so a replacement is not needed. */
  private recovered(): void {
    this.healthy = true;
    this.cut = false;
    this.dropNext();
    this.kick();
  }

  private promote(): void {
    const link = this.next;
    this.next = null;
    this.trial = false;
    this.dropCurrent();
    this.current = link;
    this.healthy = true;
    this.proven = false;
    this.kick();
  }

  private nextFailed(): void {
    const beside = this.trial && this.current?.kind === 'rtc';
    this.dropNext();
    // The direct path itself works, so it is not to blame.
    if (beside) this.kick();
    else this.rtcFailed();
  }

  private rtcFailed(): void {
    this.rtcFailures++;
    this.blocked = true;
    const retry = RTC_RETRY_MS[Math.min(this.rtcFailures, RTC_RETRY_MS.length - 1)] ?? 0;
    // The long wait is for while the picture comes through the relay.
    const relay = this.signal?.media && this.device.prefs.link !== 'rtc';
    this.rtcNotBefore = performance.now() + (relay ? Math.max(retry, UPGRADE_MS) : retry);
    this.kick();
  }

  private startRelay(): void {
    const { signal, video } = this;
    if (!signal || !video) return;
    this.dropCurrent();
    const link: RelayLink = new RelayLink({
      gen: ++lastGen,
      video: video.track,
      quality: this.quality(),
      paused: !this.visible,
      decoders: this.stills ? [] : this.hello.caps.decoders,
      pieces: this.hello.caps.pieces === true,
      signal: (m) => signal.send(m),
      frame: (b) => signal.frame(b),
      failed: () => {
        if (this.current !== link) return;
        this.dropCurrent();
        this.later(1000);
      },
    });
    this.current = link;
    this.healthy = true;
  }

  private dropCurrent(): void {
    if (this.current) this.host.platform.release(this.key);
    this.current?.close();
    this.current = null;
    this.healthy = this.cut = false;
    this.sendStats = null;
  }
  private dropNext(): void {
    this.next?.close();
    this.next = null;
    this.trial = false;
  }
  private dropLinks(): void {
    this.dropCurrent();
    this.dropNext();
  }

  private away(): void {
    if (this.grace) return;
    // A direct connection that went quiet can still recover by itself, and that beats starting over.
    this.dropNext();
    if (this.current?.kind === 'relay') this.dropCurrent();
    this.show('away', '');
    this.grace = setTimeout(() => this.end(), this.host.platform.grace * 1000);
  }

  private show(phase: Phase, note: string, force = false): void {
    if (!force && phase === this.phase && note === this.note) return;
    if (phase === 'live' && this.phase !== 'live') this.since = Date.now();
    this.phase = phase;
    this.note = note;
    if (phase !== 'away') this.send({ t: 'state', phase, ...(note && { note }) });
    this.host.changed();
  }

  /** Takes the monitor down. Without a reason the device left by itself. */
  async end(why?: ByeReason): Promise<void> {
    if (this.over) return;
    if (why) {
      const m: HostMsg = { t: 'bye', why };
      this.current?.send(m);
      this.signal?.send(m);
    }
    this.over = true;
    this.host.ended(this);
    clearTimeout(this.wake);
    clearTimeout(this.grace);
    // A moment for the goodbye to leave before its connection closes.
    if (why) await new Promise((r) => setTimeout(r, 60));
    this.dropLinks();
    this.signal?.close();
    this.signal = null;
    this.video?.release();
    this.audio?.release();
    // The device may be back already, using the same monitor.
    if (!this.host.sessions.has(this.key)) await this.host.platform.close(this.key).catch(() => {});
  }
}

function explain(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  // The app's own refusal, when it cannot find the display, arrives as an AbortError with words that help nobody.
  if (text === 'capture-ended' || (e instanceof DOMException && e.name === 'AbortError'))
    return 'The screen could not be captured. Trying again.';
  if (e instanceof DOMException && e.name === 'NotAllowedError')
    return 'This computer has not given permission to record its screen.';
  return text.replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, '');
}
