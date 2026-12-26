import { type HostMsg, packRelayFrame, type RelayFrame } from '@xrra/core';
import type { Link, Quality, SendStats } from './link.ts';

export interface RelayLinkOptions {
  gen: number;
  video: MediaStreamTrack;
  quality: Quality;
  paused: boolean;
  /** WebCodecs strings the device can decode, best first. Empty means still images. */
  decoders: readonly string[];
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
/** Encoding a still picture again adds the detail that did not fit at first. This many times is plenty. */
const REFINE = { frames: 20, everyMs: 33 };
/** More would only queue up in the socket. */
const MAX_BITRATE = 20e6;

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
  private readonly canvas = new OffscreenCanvas(2, 2);
  letGo: () => Promise<void> = () => Promise.resolve();
  private latest: VideoFrame | null = null;
  /** The latest frame still has to be sent. */
  private fresh = false;
  private wantKey = true;
  private sent = 0;
  private shown = 0;
  private busy = false;
  private encodeMs = 0;
  private lastSentAt = 0;
  private sharpen: ReturnType<typeof setTimeout> | undefined;
  private refined = 0;
  private clock = 0;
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
    this.o.signal({ t: 'relay', gen: this.gen, codec: this.codec, w, h });
  }

  private fit(w: number, h: number): { w: number; h: number } {
    const k = Math.min(1, Math.sqrt(this.quality.maxPixels / (w * h)));
    return { w: Math.max(2, Math.floor((w * k) / 2) * 2), h: Math.max(2, Math.floor((h * k) / 2) * 2) };
  }

  private config(codec: string, width: number, height: number): VideoEncoderConfig {
    return {
      codec,
      width,
      height,
      framerate: this.quality.fps,
      bitrate: this.quality.bitrate,
      latencyMode: 'realtime',
      // Parameter sets travel with every keyframe, so a decoder can start at any of them.
      avc: { format: 'annexb' },
    };
  }

  private read(video: MediaStreamTrack): void {
    this.letGo();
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
    this.letGo = async () => {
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
    const wait = 1000 / this.quality.fps - (performance.now() - this.lastSentAt) - 2;
    if (wait > 1) {
      setTimeout(() => this.pump(), wait);
      return;
    }
    this.fresh = false;
    this.refined = 0;
    this.run(() => (this.codec === 'image' ? this.image(f, 0.8) : this.video(f)));
  }

  private run(work: () => Promise<void>): void {
    this.busy = true;
    this.lastSentAt = performance.now();
    clearTimeout(this.sharpen);
    work()
      .catch(() => this.fail())
      .finally(() => {
        this.encodeMs += (performance.now() - this.lastSentAt - this.encodeMs) * 0.1;
        this.busy = false;
        this.pump();
        // Text is read when things stop moving, so spend the bytes then.
        if (!this.busy) this.improve();
      });
  }

  private improve(): void {
    const still = this.codec === 'image';
    if (this.refined >= (still ? 1 : REFINE.frames)) return;
    clearTimeout(this.sharpen);
    this.sharpen = setTimeout(
      () => {
        const f = this.latest;
        if (!this.open || !f || this.busy || this.fresh || this.paused) return;
        if (!this.room) return this.improve();
        this.refined++;
        this.run(() => (this.codec === 'image' ? this.image(f, 0.95) : this.video(f)));
      },
      this.refined ? REFINE.everyMs : SHARPEN_MS,
    );
  }

  private put(kind: RelayFrame['kind'], data: Uint8Array): void {
    if (!this.open) return;
    if (!this.o.frame(packRelayFrame({ kind, gen: this.gen, frame: ++this.sent, data }))) this.fail();
  }

  private async image(frame: VideoFrame, quality: number): Promise<void> {
    const { w, h } = this.fit(frame.displayWidth, frame.displayHeight);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    const ctx = this.canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('no 2d canvas');
    ctx.drawImage(frame, 0, 0, w, h);
    const blob = await this.canvas.convertToBlob({ type: 'image/jpeg', quality });
    this.put('image', new Uint8Array(await blob.arrayBuffer()));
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
          this.put(chunk.type === 'key' ? 'key' : 'delta', data);
        },
        error: () => {
          // Hardware encoders disappear on driver updates and GPU switches. Images always work.
          this.codec = 'image';
          this.announce(w, h);
          this.fresh = this.latest !== null;
          this.unblock();
          this.pump();
        },
      });
      this.encoderSize = '';
    }
    if (this.encoderSize !== size) {
      this.encoder.configure(this.config(this.codec, w, h));
      this.encoderSize = size;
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
    if (frame > this.shown && frame <= this.sent) this.shown = frame;
    this.pump();
  }

  keyframe(): void {
    this.wantKey = true;
    this.shown = this.sent;
    this.fresh = this.latest !== null;
    this.pump();
  }

  setVideo(track: MediaStreamTrack): Promise<void> {
    this.o.video = track;
    this.read(track);
    return Promise.resolve();
  }
  setAudio(): Promise<void> {
    return Promise.resolve();
  }
  setQuality(q: Quality): Promise<void> {
    const next = within(q);
    // Asked after every change of anything. Sending the picture again each time would make it flicker.
    if (JSON.stringify(next) === JSON.stringify(this.quality)) return Promise.resolve();
    this.quality = next;
    this.encoderSize = '';
    this.fresh = this.latest !== null;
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
    const codec = this.codec === 'image' ? 'image/jpeg' : 'video/h264';
    const { sent: frames, encodeMs } = this;
    return Promise.resolve({ codec, frames, encoder: this.codec, hardware: false, limit: 'none', encodeMs });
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
    this.letGo();
    this.latest?.close();
    this.latest = null;
    if (this.encoder && this.encoder.state !== 'closed') this.encoder.close();
  }
}
