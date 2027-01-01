import { type DeviceMsg, type HostMsg, parseDeviceMsg } from '@xrra/core';
import type { Link, Quality, SendStats } from './link.ts';
import { Relief } from './pace.ts';
import { boostSdp, rankCodecs } from './sdp.ts';

export interface RtcEvents {
  /** Reaches the device by whatever path is available. */
  signal(m: HostMsg): void;
  connected(): void;
  /** Went quiet. May recover on its own. */
  wobble(): void;
  failed(): void;
  message(m: DeviceMsg): void;
}

export interface RtcOptions {
  gen: number;
  video: MediaStreamTrack;
  audio: MediaStreamTrack | null;
  quality: Quality;
  banned: ReadonlySet<string>;
  paused: boolean;
  events: RtcEvents;
  /** Give up on a connection attempt after this long. */
  timeoutMs?: number;
}

/**
 * The limit inside the session description lasts as long as the connection, so it has to allow the best quality.
 * The current quality is set on the encoder, which can change at any time.
 */
const CEILING_KBPS = 50_000;
/** The device says something at least every second, so this long without a word means that the network was gone. */
const SILENCE_MS = 2000;
const LISTEN_MS = 250;

type Sender = RTCRtpSender & { getParameters(): RTCRtpSendParameters };
type Preference = RTCDegradationPreference | 'maintain-framerate-and-resolution';
/** Newer browsers can leave slowing down to us, see `Pace`. The others refuse the word. */
let preference: Preference = 'maintain-framerate-and-resolution';

export class RtcLink implements Link {
  readonly kind = 'rtc';
  readonly gen: number;
  private readonly pc: RTCPeerConnection;
  private readonly control: RTCDataChannel;
  private readonly fast: RTCDataChannel;
  private readonly video: Sender;
  private readonly audio: Sender;
  private quality: Quality;
  private paused: boolean;
  private open = true;
  private answered = false;
  private tuning: Promise<void> = Promise.resolve();
  private wasConnected = false;
  private last = { at: 0, frames: 0, time: 0, encodeMs: 0 };
  private readonly relief = new Relief();
  private readonly early: RTCIceCandidateInit[] = [];
  private readonly deadline: ReturnType<typeof setTimeout>;
  private readonly listener: ReturnType<typeof setInterval>;
  private heard = { bytes: 0, at: performance.now() };
  /** Lets go of those who wait for an answer of the browser. */
  private readonly waiting = new Set<() => void>();

  constructor(private readonly o: RtcOptions) {
    this.gen = o.gen;
    this.quality = o.quality;
    this.paused = o.paused;
    // No STUN or TURN servers: both machines are on the same network, and asking an outside server would tell it so.
    const pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
    this.pc = pc;
    this.control = pc.createDataChannel('control', { negotiated: true, id: 0 });
    this.fast = pc.createDataChannel('fast', { negotiated: true, id: 1, ordered: false, maxRetransmits: 0 });
    for (const ch of [this.control, this.fast]) ch.onmessage = (e) => this.receive(e.data);

    o.video.contentHint = 'detail';
    const v = pc.addTransceiver(o.video, {
      direction: 'sendonly',
      streams: [new MediaStream()],
      sendEncodings: [this.encoding()],
    });
    this.video = v.sender;
    const codecs = rankCodecs(RTCRtpSender.getCapabilities('video')?.codecs ?? [], o.banned);
    try {
      v.setCodecPreferences(codecs);
    } catch {
      // Some builds only accept codecs they can also receive. The default order still connects.
    }
    // A stream of its own, so lip sync can never hold the picture back.
    this.audio = pc.addTransceiver('audio', { direction: 'sendonly', streams: [new MediaStream()] }).sender;

    pc.onicecandidate = (e) =>
      o.events.signal({ t: 'ice', gen: o.gen, c: e.candidate ? candidateOf(e.candidate) : undefined });
    pc.onconnectionstatechange = () => this.changed();
    this.deadline = setTimeout(() => {
      if (!this.wasConnected) this.fail();
    }, o.timeoutMs ?? 8000);
    this.listener = setInterval(() => this.listen().catch(() => {}), LISTEN_MS);
    this.offer().catch(() => this.fail());
  }

  /** After a silence the device can show nothing before the next full picture, and asks for it seconds late. */
  private async listen(): Promise<void> {
    let bytes = 0;
    for (const r of (await this.pc.getStats()).values())
      if (r.type === 'candidate-pair') bytes += Number(r.bytesReceived ?? 0);
    if (!this.open || bytes <= this.heard.bytes) return;
    const at = performance.now();
    if (this.heard.bytes && at - this.heard.at > SILENCE_MS) this.refresh();
    this.heard = { bytes, at };
  }

  /** Chromium has no way to ask for a full picture, but sends one whenever an encoding is switched on. */
  private refresh(): void {
    this.tune(false);
    this.tune();
  }

  private encoding(): RTCRtpEncodingParameters {
    const { width = 0, height = 0 } = this.o.video.getSettings();
    const pixels = width * height;
    const fit = pixels > this.quality.maxPixels ? Math.sqrt(pixels / this.quality.maxPixels) : 1;
    return {
      active: !this.paused,
      maxBitrate: this.quality.bitrate,
      maxFramerate: this.quality.fps,
      scaleResolutionDownBy: this.relief.on ? Math.max(2, fit) : fit,
      priority: 'high',
      networkPriority: 'high',
    };
  }

  private async offer(): Promise<void> {
    if (this.o.audio) await this.audio.replaceTrack(this.o.audio);
    await this.pc.setLocalDescription(await this.pc.createOffer());
    this.o.events.signal({ t: 'offer', gen: this.gen, sdp: this.pc.localDescription?.sdp ?? '' });
  }

  async answer(sdp: string): Promise<void> {
    if (!this.open || this.answered) return;
    this.answered = true;
    const first = Math.min(12_000, Math.round(this.quality.bitrate / 1000));
    try {
      await this.pc.setRemoteDescription({ type: 'answer', sdp: boostSdp(sdp, first, CEILING_KBPS) });
      await this.tune();
      for (const c of this.early.splice(0)) await this.pc.addIceCandidate(c).catch(() => {});
    } catch {
      this.fail();
    }
  }

  async candidate(c: RTCIceCandidateInit | undefined): Promise<void> {
    if (!c || !this.open) return;
    if (!this.pc.remoteDescription) this.early.push(c);
    else await this.pc.addIceCandidate(c).catch(() => {});
  }

  private changed(): void {
    if (!this.open) return;
    switch (this.pc.connectionState) {
      case 'connected':
        this.wasConnected = true;
        clearTimeout(this.deadline);
        this.o.events.connected();
        break;
      case 'disconnected':
        this.o.events.wobble();
        break;
      case 'failed':
        this.fail();
        break;
    }
  }

  private fail(): void {
    if (!this.open) return;
    this.close();
    this.o.events.failed();
  }

  private receive(data: unknown): void {
    if (typeof data !== 'string') return;
    try {
      this.o.events.message(parseDeviceMsg(data));
    } catch {
      // A newer page may send things we do not know. Ignoring them is the compatible choice.
    }
  }

  /**
   * By the standard, the browser never answers a request that was under way when the connection closed.
   * The session waits for these answers, so it would stand still for good.
   */
  private orClosed(work: Promise<void>): Promise<void> {
    if (!this.open) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.waiting.add(resolve);
      work.finally(() => this.waiting.delete(resolve)).then(resolve, reject);
    });
  }

  /** Reading and writing parameters must not overlap with another pair doing the same. */
  private tune(on = true): Promise<void> {
    this.tuning = this.tuning
      .then(async () => {
        const p = this.video.getParameters();
        if (!this.open || !p.encodings[0]) return;
        Object.assign(p.encodings[0], this.encoding(), on ? {} : { active: false });
        const apply = (): Promise<void> =>
          this.video.setParameters({ ...p, degradationPreference: preference as RTCDegradationPreference });
        await apply().catch((e) => {
          if (!(e instanceof TypeError) || preference === 'maintain-resolution') throw e;
          preference = 'maintain-resolution';
          return apply();
        });
      })
      .catch((e) => console.warn('encoder settings refused:', e));
    return this.orClosed(this.tuning);
  }

  async setVideo(track: MediaStreamTrack): Promise<void> {
    // Closed while the session waited for something else. Browsers refuse this then.
    if (!this.open) return;
    track.contentHint = 'detail';
    this.o.video = track;
    await this.orClosed(this.video.replaceTrack(track));
    await this.tune();
  }
  letGo(): Promise<void> {
    return Promise.resolve();
  }
  async setAudio(track: MediaStreamTrack | null): Promise<void> {
    if (this.open) await this.orClosed(this.audio.replaceTrack(track));
  }
  async setQuality(q: Quality): Promise<void> {
    this.quality = q;
    await this.tune();
  }
  async setPaused(paused: boolean): Promise<void> {
    if (this.paused === paused) return;
    this.paused = paused;
    await this.tune();
  }

  send(m: HostMsg): boolean {
    if (!this.open || this.control.readyState !== 'open' || this.pc.connectionState !== 'connected') return false;
    this.control.send(JSON.stringify(m));
    return true;
  }

  async stats(): Promise<SendStats | null> {
    if (!this.open) return null;
    const report = await this.pc.getStats();
    for (const r of report.values()) {
      if (r.type !== 'outbound-rtp' || r.kind !== 'video') continue;
      const now = { at: performance.now(), frames: Number(r.framesEncoded ?? 0), time: Number(r.totalEncodeTime ?? 0) };
      const { last } = this;
      const frames = now.frames - last.frames;
      const encodeMs = frames ? (1000 * (now.time - last.time)) / frames : last.encodeMs;
      this.last = { ...now, encodeMs };
      const fps = (1000 * frames) / (now.at - last.at);
      if (this.relief.update({ fps, encodeMs }, now.at)) void this.tune();
      return {
        codec: String(report.get(r.codecId)?.mimeType ?? '').toLowerCase(),
        frames: Number(r.framesSent ?? 0),
        encoder: String(r.encoderImplementation ?? ''),
        hardware: r.powerEfficientEncoder,
        limit: String(r.qualityLimitationReason ?? 'none'),
        fps,
        encodeMs,
      };
    }
    return null;
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    clearTimeout(this.deadline);
    clearInterval(this.listener);
    this.pc.onconnectionstatechange = this.pc.onicecandidate = null;
    this.pc.close();
    for (const letGo of this.waiting) letGo();
    this.waiting.clear();
  }
}

export function candidateOf(c: RTCIceCandidate): {
  candidate: string;
  sdpMid?: string;
  sdpMLineIndex?: number;
  usernameFragment?: string;
} {
  return {
    candidate: c.candidate,
    ...(c.sdpMid !== null && { sdpMid: c.sdpMid }),
    ...(c.sdpMLineIndex !== null && { sdpMLineIndex: c.sdpMLineIndex }),
    ...(c.usernameFragment && { usernameFragment: c.usernameFragment }),
  };
}
