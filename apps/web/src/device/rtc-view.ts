import { type DeviceMsg, type HostMsg, type LinkStats, parseHostMsg } from '@xrra/core';
import type { LostReason, View, ViewEvents } from './view.ts';

type Offer = Extract<HostMsg, { t: 'offer' }>;
/** Ordinary Wi-Fi roaming takes about this long. */
const WOBBLE_MS = 1500;
const FIRST_FRAME_MS = 6000;
const STALL_SECONDS = 3;
/** Pictures that were lost on the way say nothing about the decoder. */
const TOO_LOSSY = 0.05;
/** The computer sends a sign of life about every second, also while the picture stands still. */
const QUIET_SECONDS = 3;

interface Sample {
  at: number;
  bytes: number;
  decoded: number;
  lost: number;
  packets: number;
  buffer: number;
  emitted: number;
  decodeTime: number;
  /** Everything that arrived, not only pictures. */
  heard: number;
}

export class RtcView implements View {
  readonly kind = 'rtc';
  readonly gen: number;
  readonly el = document.createElement('video');
  private readonly sound = document.createElement('audio');
  private readonly pc: RTCPeerConnection;
  private readonly control: RTCDataChannel;
  private readonly fast: RTCDataChannel;
  private readonly early: RTCIceCandidateInit[] = [];
  private open = true;
  private shown = false;
  private size = '';
  private wobble: ReturnType<typeof setTimeout> | undefined;
  private firstFrame: ReturnType<typeof setTimeout> | undefined;
  private last: Sample | null = null;
  private stalled = 0;
  private silent = 0;

  constructor(
    offer: Offer,
    private readonly on: ViewEvents,
  ) {
    this.gen = offer.gen;
    const v = this.el;
    v.muted = true;
    v.autoplay = true;
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.setAttribute('muted', '');
    v.disablePictureInPicture = true;
    v.setAttribute('disableremoteplayback', '');
    this.sound.autoplay = true;

    const pc = new RTCPeerConnection({
      iceServers: (offer.ice ?? []).map((s) => ({ urls: s.urls, username: s.username, credential: s.credential })),
      bundlePolicy: 'max-bundle',
    });
    this.pc = pc;
    this.control = pc.createDataChannel('control', { negotiated: true, id: 0 });
    this.fast = pc.createDataChannel('fast', { negotiated: true, id: 1, ordered: false, maxRetransmits: 0 });
    this.control.onmessage = (e) => {
      try {
        if (typeof e.data === 'string') on.message(parseHostMsg(e.data));
      } catch {}
    };
    pc.onicecandidate = (e) => {
      const c = e.candidate;
      on.signal({
        t: 'ice',
        gen: this.gen,
        ...(c?.candidate && {
          c: { candidate: c.candidate, sdpMid: c.sdpMid ?? undefined, sdpMLineIndex: c.sdpMLineIndex ?? undefined },
        }),
      });
    };
    pc.ontrack = (e) => this.track(e);
    const changed = (): void => this.changed();
    pc.onconnectionstatechange = changed;
    pc.oniceconnectionstatechange = changed;
    // Phone calls, Siri and other apps can pause it while the page stays in view, and then nobody would start it again.
    v.addEventListener('pause', () => {
      if (this.open && !document.hidden) this.play();
    });
    for (const ev of ['loadeddata', 'playing', 'resize', 'timeupdate']) v.addEventListener(ev, () => this.painted());
    this.answer(offer.sdp).catch(() => this.lose('ice'));
  }

  get width(): number {
    return this.el.videoWidth;
  }
  get height(): number {
    return this.el.videoHeight;
  }

  private track(e: RTCTrackEvent): void {
    const r = e.receiver as RTCRtpReceiver & { jitterBufferTarget?: number; playoutDelayHint?: number };
    if ('jitterBufferTarget' in r) r.jitterBufferTarget = 0;
    if ('playoutDelayHint' in r) r.playoutDelayHint = 0;
    const el = e.track.kind === 'video' ? this.el : this.sound;
    el.srcObject = new MediaStream([e.track]);
    this.play();
  }

  play(): void {
    this.el.play()?.catch((e: DOMException) => {
      if (this.open && e.name === 'NotAllowedError') this.on.blocked();
    });
    // Sound needs a tap first. Until then the picture carries on without it.
    if (this.sound.srcObject) this.sound.play()?.catch(() => {});
  }

  private async answer(sdp: string): Promise<void> {
    const pc = this.pc;
    await pc.setRemoteDescription({ type: 'offer', sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    if (!this.open) return;
    this.on.signal({ t: 'answer', gen: this.gen, sdp: pc.localDescription?.sdp ?? '' });
    for (const c of this.early.splice(0)) await pc.addIceCandidate(c).catch(() => {});
  }

  candidate(c: RTCIceCandidateInit | undefined): void {
    if (!c || !this.open) return;
    if (!this.pc.remoteDescription) this.early.push(c);
    else this.pc.addIceCandidate(c).catch(() => {});
  }

  private changed(): void {
    const s = this.pc.connectionState || this.pc.iceConnectionState;
    if (s === 'connected') {
      const doubted = this.wobble !== undefined;
      clearTimeout(this.wobble);
      this.wobble = undefined;
      if (this.shown && doubted) this.on.first();
      else if (!this.shown && !this.firstFrame) this.awaitPicture();
    } else if (s === 'disconnected') this.wobble ??= setTimeout(() => this.lose('ice'), WOBBLE_MS);
    else if (s === 'failed' || s === 'closed') this.lose('ice');
  }

  private awaitPicture(): void {
    this.firstFrame = setTimeout(() => {
      if (document.hidden) this.awaitPicture();
      else if (!this.shown) this.lose('no-frames');
    }, FIRST_FRAME_MS);
  }

  private painted(): void {
    if (!this.open || !this.el.videoWidth) return;
    if (!this.shown) {
      this.shown = true;
      clearTimeout(this.firstFrame);
      this.on.first();
    }
    const size = `${this.el.videoWidth}x${this.el.videoHeight}`;
    if (size === this.size) return;
    this.size = size;
    this.on.resized();
  }

  private lose(why: LostReason): void {
    if (this.open) this.on.lost(why);
  }

  send(m: DeviceMsg, fast: boolean): boolean {
    const ch = fast && this.fast.readyState === 'open' ? this.fast : this.control;
    if (!this.open || ch.readyState !== 'open') return false;
    // A backlog of pointer moves is worse than losing them.
    if (fast && ch.bufferedAmount > 32_768) return true;
    ch.send(JSON.stringify(m));
    return true;
  }

  async stats(): Promise<LinkStats | null> {
    if (!this.open) return null;
    const now: Sample = {
      at: performance.now(),
      bytes: 0,
      decoded: 0,
      lost: 0,
      packets: 0,
      buffer: 0,
      emitted: 0,
      decodeTime: 0,
      heard: 0,
    };
    let codec = '';
    let rtt = 0;
    let path: LinkStats['path'] = 'direct';
    const report = await this.pc.getStats();
    const byId = new Map<string, Record<string, unknown>>();
    report.forEach((r: Record<string, unknown>) => {
      byId.set(r.id as string, r);
    });
    byId.forEach((r) => {
      if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) {
        now.bytes = Number(r.bytesReceived ?? 0);
        now.decoded = Number(r.framesDecoded ?? 0);
        now.lost = Number(r.packetsLost ?? 0);
        now.packets = Number(r.packetsReceived ?? 0);
        now.buffer = Number(r.jitterBufferDelay ?? 0);
        now.emitted = Number(r.jitterBufferEmittedCount ?? 0);
        now.decodeTime = Number(r.totalDecodeTime ?? 0);
        codec = String(byId.get(String(r.codecId))?.mimeType ?? '').replace('video/', '');
      } else if (r.type === 'candidate-pair') {
        // On whatever path, and also on one that the browser has begun to doubt.
        now.heard += Number(r.bytesReceived ?? 0);
        if (!r.nominated || r.state !== 'succeeded') return;
        rtt = Number(r.currentRoundTripTime ?? 0) * 1000;
        if (byId.get(String(r.localCandidateId))?.candidateType === 'relay') path = 'turn';
      }
    });
    const was = this.last;
    this.last = now;
    if (!was) return null;
    const seconds = (now.at - was.at) / 1000;
    const frames = now.decoded - was.decoded;
    const packets = now.packets - was.packets;
    const lost = Math.max(0, now.lost - was.lost);

    // Data keeps arriving but nothing comes out: this decoder cannot handle the stream.
    const share = packets + lost > 0 ? lost / (packets + lost) : 0;
    const dead = frames === 0 && now.bytes - was.bytes > 20_000 && share < TOO_LOSSY && !document.hidden;
    this.stalled = dead ? this.stalled + 1 : 0;
    if (this.stalled >= STALL_SECONDS) {
      this.stalled = 0;
      this.lose('decode');
    }
    if (now.heard > was.heard) {
      if (this.silent >= QUIET_SECONDS) this.on.first();
      this.silent = 0;
    } else if (now.heard && !document.hidden && ++this.silent === QUIET_SECONDS) this.on.quiet();
    const per = (total: number, n: number): number => (n > 0 ? Math.max(0, (1000 * total) / n) : 0);
    return {
      fps: Math.round(frames / seconds),
      kbps: Math.round(((now.bytes - was.bytes) * 8) / 1000 / seconds),
      rtt: Math.round(rtt * 10) / 10,
      buffer: Math.round(per(now.buffer - was.buffer, now.emitted - was.emitted)),
      decode: Math.round(per(now.decodeTime - was.decodeTime, frames) * 10) / 10,
      lost: share,
      codec,
      w: this.width,
      h: this.height,
      path,
    };
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    clearTimeout(this.wobble);
    clearTimeout(this.firstFrame);
    this.pc.onconnectionstatechange = this.pc.oniceconnectionstatechange = null;
    this.pc.ontrack = this.pc.onicecandidate = null;
    this.pc.close();
    this.sound.srcObject = null;
    // The element keeps its last frame until its successor covers it, so it is not cleared here.
    this.el.remove();
    this.el.srcObject = null;
  }
}
