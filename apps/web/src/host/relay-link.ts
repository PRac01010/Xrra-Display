import { type HostMsg, packRelayFrame, type RelayFrame } from '@xrra/core';
import type { Link, Quality, SendStats } from './link.ts';
import { changedRows, type Pixels, type Rows, readPixels } from './pixels.ts';

export interface RelayLinkOptions {
  gen: number;
  video: MediaStreamTrack;
  quality: Quality;
  paused: boolean;
  /** WebCodecs strings the device can decode, best first. Empty means still images. */
  decoders: readonly string[];
  /** The device can put a new piece into the picture it has. */
  pieces: boolean;
  signal(m: HostMsg): boolean;
  /** Seals and sends one frame. False when the path is gone. */
  frame(bytes: Uint8Array): boolean;
  failed(): void;
}

/** Frames sent but not yet shown. TCP hides loss as delay, so a short queue is what keeps this usable. */
const IN_FLIGHT = { h264: 3, image: 2 } as const;
const SHARPEN_MS = 250;
/** How long to wait for a last frame. While nothing on the screen changes, there is none. */
const LAST_FRAME_MS = 250;
/** Images only get coarse while most of the picture changes again and again within this time, as when scrolling. */
const REST_MS = 400;
/** Changes of up to this share of the picture, such as typing, are sent by themselves and stay sharp. */
const LITTLE = 0.25;
/** While nothing has changed for a while, look for changes only this often. */
const IDLE = { afterMs: 1000, lookMs: 100 };
/** Encoding a still picture again adds the detail that did not fit at first. This many times is plenty. */
const REFINE = { frames: 20, everyMs: 33 };
/** More would only queue up in the socket. */
const MAX_BITRATE = 20e6;
interface Step {
  /** Share of the bitrate. */
  bits: number;
  /** For still images. */
  jpeg: number;
  size: number;
}
type Look = Pick<Step, 'jpeg' | 'size'>;
const BEST: Step = { bits: 1, jpeg: 0.8, size: 1 };
/** What to send while things move, best first. On a slow network a coarser picture beats a slide show. */
const STEPS: readonly Step[] = [
  BEST,
  { bits: 0.5, jpeg: 0.6, size: 1 },
  { bits: 0.25, jpeg: 0.5, size: 0.75 },
  { bits: 0.12, jpeg: 0.4, size: 0.6 },
  { bits: 0.06, jpeg: 0.3, size: 0.5 },
];
/** From sending a frame until the device says it is on its screen. */
const SLOW_MS = 150;
const QUICK_MS = 70;
/** One late frame means little: TCP repeats what the Wi-Fi lost. */
const DOWN_AFTER_MS = 300;
const UP_AFTER_MS = 1500;

const within = (q: Quality): Quality => ({ ...q, bitrate: Math.min(MAX_BITRATE, q.bitrate) });

/**
 * Video as sealed messages through the relay inside the desktop app. Slower than WebRTC, but it only
 * needs one TCP connection, so it works through strict firewalls and over a USB cable.
 */
export class RelayLink implements Link {
  readonly kind = 'relay';
  readonly gen: number;
  private open = true;
  private quality: Quality;
  private paused: boolean;
  private codec = 'image';
  private encoder: VideoEncoder | null = null;
  private encoderSize = '';
  /**
   * The size the device was last told. Decoders in WebKit squeeze every picture into the shape of their first
   * one, so the device starts a new decoder each time it hears of another size.
   */
  private told = '';
  private encoderAt: [number, number] = [0, 0];
  private readonly canvas = new OffscreenCanvas(2, 2);
  /** Ends the reading of the current track. Done once its copy is gone. */
  private stop: () => Promise<void> = () => Promise.resolve();
  /** The same for the track before. */
  private gone: Promise<void> = Promise.resolve();
  private latest: VideoFrame | null = null;
  /** The latest frame still has to be sent. */
  private fresh = false;
  private wantKey = true;
  private sent = 0;
  private shown = 0;
  private busy = false;
  private encodeMs = 0;
  private lastRunAt = Number.NEGATIVE_INFINITY;
  private soon: ReturnType<typeof setTimeout> | undefined;
  private last = { at: 0, sent: 0 };
  private sharpen: ReturnType<typeof setTimeout> | undefined;
  private refined = 0;
  /** The picture that the device has as an image, dot by dot, and memory for the next one. */
  private has: Pixels | null = null;
  private spare: Uint8Array<ArrayBuffer> | undefined;
  /** The device has it in full size and good quality. */
  private sharp = true;
  /** When anything changed, and when most of the picture did. */
  private changedAt = Number.NEGATIVE_INFINITY;
  private movedAt = Number.NEGATIVE_INFINITY;
  private clock = 0;
  /** Index into `STEPS`. */
  private step = 0;
  /** When frames that are still on their way left. */
  private readonly left = new Map<number, number>();
  /** The last frame that was allowed to take its time. What waits behind it is not late because of the network. */
  private heavy = 0;
  private slowSince = 0;
  private quickSince = 0;
  private patience = UP_AFTER_MS;
  /** The last change was a step up. */
  private raised = false;
  /** Ends the wait for an encoder that will not answer any more. */
  private unblock = (): void => {};

  constructor(private readonly o: RelayLinkOptions) {
    this.gen = o.gen;
    this.quality = within(o.quality);
    this.paused = o.paused;
    this.begin().catch(() => this.fail());
  }

  private async begin(): Promise<void> {
    const { width = 1920, height = 1080 } = this.o.video.getSettings();
    const size = this.fit(width, height);
    if (typeof VideoEncoder !== 'undefined')
      for (const codec of this.o.decoders) {
        if (!codec.startsWith('avc1')) continue;
        const ok = await VideoEncoder.isConfigSupported(this.config(codec, size.w, size.h)).catch(() => null);
        if (ok?.supported) {
          this.codec = codec;
          break;
        }
      }
    if (!this.open) return;
    this.announce(size.w, size.h);
    this.read(this.o.video);
  }

  private announce(w: number, h: number): void {
    this.told = `${w}x${h}`;
    // The device drops its decoder with all that is in it. Waiting for an answer to that could take forever.
    this.shown = this.sent;
    this.left.clear();
    this.o.signal({ t: 'relay', gen: this.gen, codec: this.codec, w, h });
  }

  private get level(): Step {
    return STEPS[this.step] as Step;
  }

  private fit(w: number, h: number, size = 1): { w: number; h: number } {
    const k = size * Math.min(1, Math.sqrt(this.quality.maxPixels / (w * h)));
    return { w: Math.max(2, Math.floor((w * k) / 2) * 2), h: Math.max(2, Math.floor((h * k) / 2) * 2) };
  }

  private config(codec: string, width: number, height: number): VideoEncoderConfig {
    return {
      codec,
      width,
      height,
      framerate: this.quality.fps,
      bitrate: Math.round(this.quality.bitrate * this.level.bits),
      latencyMode: 'realtime',
      // Parameter sets travel with every keyframe, so a decoder can start at any of them.
      avc: { format: 'annexb' },
    };
  }

  private read(video: MediaStreamTrack): void {
    this.gone = this.stop();
    // A copy, because the original may be stopped at any moment. See below.
    const track = video.clone();
    const processor = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 });
    const reader = processor.readable.getReader() as ReadableStreamDefaultReader<VideoFrame>;
    let wanted = true;
    this.wantKey = true;
    const over = (async () => {
      while (wanted) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!wanted) {
          value.close();
          break;
        }
        this.latest?.close();
        this.latest = value;
        this.fresh = true;
        this.pump();
      }
    })().catch(() => {});
    // Chromium loses the frame on its way when a track stops while someone waits for it, and after about ten lost
    // frames nobody gets any more from that display. So the next frame, which is thrown away, ends the reading.
    this.stop = async () => {
      wanted = false;
      await Promise.race([over, new Promise((r) => setTimeout(r, LAST_FRAME_MS))]);
      reader.cancel().catch(() => {});
      track.stop();
    };
  }

  private get room(): boolean {
    return this.sent - this.shown < (this.codec === 'image' ? IN_FLIGHT.image : IN_FLIGHT.h264);
  }

  private pump(): void {
    const f = this.latest;
    if (!f || !this.fresh || this.busy || this.paused || !this.open || !this.room) return;
    const now = performance.now();
    const still = this.codec === 'image';
    const idle = still && this.has && this.sharp && now - this.changedAt > IDLE.afterMs;
    const wait = (idle ? IDLE.lookMs : 1000 / this.quality.fps - 2) - (now - this.lastRunAt);
    if (wait > 1) {
      clearTimeout(this.soon);
      this.soon = setTimeout(() => this.pump(), wait);
      return;
    }
    this.fresh = false;
    if (still) return this.run(() => this.image(f));
    this.refined = 0;
    this.run(() => this.video(f));
  }

  private run(work: () => Promise<void>): void {
    const { sent } = this;
    this.busy = true;
    this.lastRunAt = performance.now();
    clearTimeout(this.sharpen);
    work()
      .catch(() => this.fail())
      .finally(() => {
        if (this.sent > sent) this.encodeMs += (performance.now() - this.lastRunAt - this.encodeMs) * 0.1;
        this.busy = false;
        this.pump();
        // Text is read when things stop moving, so spend the bytes then.
        if (!this.busy) this.improve();
      });
  }

  private improve(): void {
    clearTimeout(this.sharpen);
    if (this.codec === 'image') {
      if (this.sharp) return;
      const again = (): void => {
        this.fresh = true;
        this.pump();
      };
      this.sharpen = setTimeout(again, Math.max(1, REST_MS - (performance.now() - this.movedAt)));
      return;
    }
    if (this.refined >= Math.min(90, REFINE.frames / this.level.bits)) return;
    this.sharpen = setTimeout(
      () => {
        const f = this.latest;
        if (!this.open || !f || this.busy || this.fresh || this.paused) return;
        if (!this.room) return this.improve();
        this.refined++;
        this.run(() => this.video(f));
      },
      this.refined ? REFINE.everyMs : SHARPEN_MS,
    );
  }

  /** `quick`: how long it takes tells how fast the network is. Other frames may take their time. */
  private put(kind: RelayFrame['kind'], data: Uint8Array, quick: boolean, y?: number): void {
    if (!this.open) return;
    const frame = ++this.sent;
    if (!quick) this.heavy = frame;
    else if (this.shown >= this.heavy) this.left.set(frame, performance.now());
    if (!this.o.frame(packRelayFrame({ kind, gen: this.gen, frame, data, y }))) this.fail();
  }

  /** Captures repeat a picture that stands still, some of them 50 times a second. So first see what is new in it. */
  private async image(latest: VideoFrame): Promise<void> {
    // A copy, because the capture takes its frame back when the next one comes.
    const f = latest.clone();
    try {
      const now = await readPixels(f, this.spare);
      const rows: Rows[] = this.has ? changedRows(this.has, now) : [[0, now.height]];
      if (!rows.length) this.spare = now.data;
      else {
        this.spare = this.has?.data;
        this.has = now;
        this.changedAt = performance.now();
      }
      const rested = performance.now() - this.movedAt >= REST_MS;
      if (rows.reduce((sum, [from, to]) => sum + to - from, 0) > LITTLE * now.height) {
        // The first of its kind may be the only one. Going back and forth between coarse and sharp would flicker.
        const first = rested && this.sharp;
        // One late frame before the pause and one after it are not a slow network.
        if (first) this.slowSince = 0;
        await this.whole(f, first ? BEST : this.level, !first);
        this.movedAt = performance.now();
      } else if (!this.sharp && rested) {
        await this.whole(f, this.good, false);
      } else if (!this.sharp) {
        if (rows.length) await this.whole(f, this.level, true);
      } else if (this.o.pieces) {
        for (const r of rows) await this.piece(f, r, now.height);
      } else if (rows.length) await this.whole(f, this.good, false);
    } finally {
      f.close();
    }
  }

  /** For what is not moving. */
  private get good(): Look {
    return { jpeg: this.step ? BEST.jpeg : 0.95, size: 1 };
  }

  private async whole(f: VideoFrame, look: Look, quick: boolean): Promise<void> {
    this.sharp = look.size === 1 && look.jpeg >= this.good.jpeg;
    this.put('image', await this.jpeg(f, look), quick);
  }

  private async piece(f: VideoFrame, [from, to]: Rows, height: number): Promise<void> {
    const { h } = this.fit(f.displayWidth, f.displayHeight);
    const k = h / height;
    // Shrinking mixes neighbouring rows.
    const edge = k < 1 ? 2 : 0;
    const top = Math.max(0, Math.floor(from * k) - edge);
    const data = await this.jpeg(f, this.good, [top, Math.min(h, Math.ceil(to * k) + edge)]);
    this.put('piece', data, false, top);
  }

  private async jpeg(frame: VideoFrame, { jpeg, size }: Look, rows?: Rows): Promise<Uint8Array> {
    const { w, h } = this.fit(frame.displayWidth, frame.displayHeight, size);
    const [top, bottom] = rows ?? [0, h];
    if (this.canvas.width !== w || this.canvas.height !== bottom - top) {
      this.canvas.width = w;
      this.canvas.height = bottom - top;
    }
    const ctx = this.canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('no 2d canvas');
    ctx.drawImage(frame, 0, -top, w, h);
    const blob = await this.canvas.convertToBlob({ type: 'image/jpeg', quality: jpeg });
    return new Uint8Array(await blob.arrayBuffer());
  }

  private async video(frame: VideoFrame): Promise<void> {
    const { w, h } = this.fit(frame.displayWidth, frame.displayHeight);
    const size = `${w}x${h}`;
    if (!this.encoder || this.encoder.state === 'closed') {
      this.encoder = new VideoEncoder({
        output: (chunk, meta) => {
          // Told here and not when encoding starts, because pictures in the old shape may still come out until then.
          const { codedWidth = 0, codedHeight = 0 } = meta?.decoderConfig ?? {};
          if (codedWidth && this.told !== `${codedWidth}x${codedHeight}`) this.announce(codedWidth, codedHeight);
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          this.put(chunk.type === 'key' ? 'key' : 'delta', data, !this.refined);
        },
        error: () => {
          // Hardware encoders disappear on driver updates and GPU switches. Images always work.
          this.codec = 'image';
          this.announce(w, h);
          this.again();
          this.unblock();
          this.pump();
        },
      });
      this.encoderSize = '';
    }
    if (this.encoderSize !== size) {
      this.encoder.configure(this.config(this.codec, w, h));
      this.encoderSize = size;
      this.encoderAt = [w, h];
      this.wantKey = true;
    }
    const keyFrame = this.wantKey;
    this.wantKey = false;
    // The same picture can be encoded more than once, but time has to move on.
    this.clock = Math.max(this.clock + 1, Math.round(performance.now() * 1000));
    const stamped = new VideoFrame(frame, { timestamp: this.clock });
    this.encoder.encode(stamped, { keyFrame });
    stamped.close();
    // One in, one out: a frame waiting inside the encoder is pure delay.
    if (this.encoder.encodeQueueSize > 0)
      await new Promise<void>((resolve) => {
        this.unblock = resolve;
        this.encoder?.addEventListener('dequeue', () => resolve(), { once: true });
      });
  }

  acknowledge(frame: number): void {
    if (frame > this.shown && frame <= this.sent) {
      this.shown = frame;
      const left = this.left.get(frame);
      if (left) this.adapt(performance.now() - left);
      for (const n of this.left.keys()) if (n <= frame) this.left.delete(n);
    }
    this.pump();
  }

  /** Sends less when frames keep arriving late, and more again once they are quick for a while. */
  private adapt(took: number): void {
    const now = performance.now();
    this.slowSince = took > SLOW_MS ? this.slowSince || now : 0;
    this.quickSince = took < QUICK_MS ? this.quickSince || now : 0;
    if (this.slowSince && now - this.slowSince >= DOWN_AFTER_MS && this.step < STEPS.length - 1) {
      this.step++;
      // Asking for more was too much, so wait longer before the next time.
      if (this.raised) this.patience = Math.min(30_000, this.patience * 2);
      this.raised = false;
    } else if (this.quickSince && now - this.quickSince >= this.patience && this.step > 0) {
      this.step--;
      if (this.raised) this.patience = UP_AFTER_MS;
      this.raised = true;
    } else return;
    this.slowSince = this.quickSince = 0;
    // Same size, so the encoder goes on without a new keyframe.
    if (this.encoder?.state === 'configured') this.encoder.configure(this.config(this.codec, ...this.encoderAt));
  }

  /** Sends the picture even if it has not changed. */
  private again(): void {
    this.has = null;
    this.fresh = this.latest !== null;
  }

  keyframe(): void {
    this.wantKey = true;
    this.shown = this.sent;
    this.left.clear();
    this.again();
    this.pump();
  }

  setVideo(track: MediaStreamTrack): Promise<void> {
    this.o.video = track;
    this.read(track);
    return this.gone;
  }
  letGo(track = this.o.video): Promise<void> {
    return track === this.o.video ? this.stop() : this.gone;
  }
  setAudio(): Promise<void> {
    return Promise.resolve();
  }
  setQuality(q: Quality): Promise<void> {
    const next = within(q);
    // Asked after every change of anything. Sending the picture again each time would make it flicker.
    const same = JSON.stringify({ ...next, fps: 0 }) === JSON.stringify({ ...this.quality, fps: 0 });
    this.quality = next;
    if (same) return Promise.resolve();
    this.encoderSize = '';
    this.again();
    this.pump();
    return Promise.resolve();
  }
  setPaused(paused: boolean): Promise<void> {
    if (this.paused === paused) return Promise.resolve();
    this.paused = paused;
    if (!paused) this.keyframe();
    return Promise.resolve();
  }

  send(): boolean {
    return false;
  }

  stats(): Promise<SendStats | null> {
    // Browsers choose an encoder for video by themselves and do not say which.
    const made = this.codec === 'image' ? { codec: 'image/jpeg', hardware: false } : { codec: 'video/h264' };
    const { sent: frames, encodeMs, last } = this;
    this.last = { at: performance.now(), sent: frames };
    const fps = (1000 * (frames - last.sent)) / (this.last.at - last.at);
    return Promise.resolve({ ...made, frames, encoder: this.codec, limit: 'none', fps, encodeMs });
  }

  private fail(): void {
    if (!this.open) return;
    this.close();
    this.o.failed();
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    clearTimeout(this.sharpen);
    clearTimeout(this.soon);
    this.stop();
    this.latest?.close();
    this.latest = null;
    if (this.encoder && this.encoder.state !== 'closed') this.encoder.close();
  }
}
