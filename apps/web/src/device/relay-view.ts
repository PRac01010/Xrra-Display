import { type DeviceMsg, type HostMsg, type LinkStats, type RelayFrame, unpackRelayFrame } from '@xrra/core';
import type { View, ViewEvents } from './view.ts';

type Start = Extract<HostMsg, { t: 'relay' }>;

/** Draws video that arrives as sealed messages through the relay. */
export class RelayView implements View {
  readonly kind = 'relay';
  readonly gen: number;
  readonly el = document.createElement('canvas');
  private readonly ctx: CanvasRenderingContext2D | null;
  private open = true;
  private codec: string;
  private decoder: VideoDecoder | null = null;
  private needKey = true;
  /** Since the last picture. */
  private errors = 0;
  private askedAt = Number.NEGATIVE_INFINITY;
  private shown = false;
  /** The newest image and the pieces that belong on it, while an earlier one is being decoded. */
  private waiting: RelayFrame[] = [];
  private decoding = false;
  private frames = 0;
  private bytes = 0;
  private decodeMs = 0;
  private since = performance.now();
  /** Measured by the client's own pings. */
  rtt = 0;

  constructor(
    start: Start,
    private readonly on: ViewEvents,
  ) {
    this.gen = start.gen;
    this.codec = start.codec;
    this.ctx = this.el.getContext('2d', { alpha: false });
    if (!this.ctx) setTimeout(() => on.lost('decode'));
  }

  get width(): number {
    return this.shown ? this.el.width : 0;
  }
  get height(): number {
    return this.shown ? this.el.height : 0;
  }

  /** The host switched codecs mid-stream. */
  restart(codec: string): void {
    this.codec = codec;
    this.needKey = true;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = null;
  }

  receive(bytes: Uint8Array): void {
    const f = unpackRelayFrame(bytes);
    if (!f || f.gen !== this.gen || !this.open) return;
    this.bytes += bytes.length;
    if (f.kind === 'image' || f.kind === 'piece') {
      if (f.kind === 'image') this.waiting = [];
      this.waiting.push(f);
      this.nextImage();
      return;
    }
    if (typeof VideoDecoder === 'undefined') return this.on.lost('decode');
    if (f.kind === 'key') this.needKey = false;
    if (this.needKey) {
      this.done(f.frame);
      return this.askForKey();
    }
    if (!this.decoder || this.decoder.state === 'closed') {
      this.decoder = new VideoDecoder({
        output: (frame) => {
          this.errors = 0;
          this.draw(frame, frame.displayWidth, frame.displayHeight);
          this.done(frame.timestamp);
          frame.close();
        },
        error: () => {
          if (++this.errors >= 3) return this.on.lost('decode');
          this.needKey = true;
          // Always, because the computer may be waiting for an answer to pictures that were lost with this decoder.
          this.askForKey(true);
        },
      });
      this.decoder.configure({ codec: this.codec, optimizeForLatency: true });
    }
    this.decoder.decode(
      new EncodedVideoChunk({ type: f.kind === 'key' ? 'key' : 'delta', timestamp: f.frame, data: f.data }),
    );
  }

  private askForKey(always = false): void {
    if (!always && performance.now() - this.askedAt < 500) return;
    this.askedAt = performance.now();
    this.on.signal({ t: 'keyframe', gen: this.gen });
  }

  private nextImage(): void {
    if (this.decoding) return;
    const next = this.waiting.shift();
    if (!next) return;
    if (next.kind === 'image') this.needKey = false;
    if (this.needKey) {
      // Its place is a picture that could not be shown.
      this.done(next.frame);
      this.askForKey();
      return this.nextImage();
    }
    this.decoding = true;
    const started = performance.now();
    const blob = new Blob([next.data as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' });
    this.image(blob, next.y)
      .catch(() => {
        this.needKey = true;
        this.askForKey();
      })
      .then(() => {
        this.decodeMs += (performance.now() - started - this.decodeMs) * 0.1;
        this.decoding = false;
        this.done(next.frame);
        this.nextImage();
      });
  }

  private async image(blob: Blob, y?: number): Promise<void> {
    if (typeof createImageBitmap === 'function') {
      const b = await createImageBitmap(blob);
      this.draw(b, b.width, b.height, y);
      b.close();
      return;
    }
    const url = URL.createObjectURL(blob);
    const img = new Image();
    try {
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
        img.src = url;
      });
      this.draw(img, img.naturalWidth, img.naturalHeight, y);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /** With `y` it is only a piece of the picture, and the rest stays as it is. */
  private draw(source: CanvasImageSource, w: number, h: number, y?: number): void {
    if (!this.open || !this.ctx) return;
    const resized = y === undefined && (this.el.width !== w || this.el.height !== h);
    if (resized) {
      this.el.width = w;
      this.el.height = h;
    }
    this.ctx.drawImage(source, 0, y ?? 0);
    this.frames++;
    if (!this.shown) {
      this.shown = true;
      this.on.first();
    }
    if (resized) this.on.resized();
  }

  private done(frame: number): void {
    if (this.open) this.on.signal({ t: 'shown', gen: this.gen, f: frame });
  }

  send(_m: DeviceMsg): boolean {
    return false;
  }
  play(): void {}

  stats(): Promise<LinkStats | null> {
    const seconds = (performance.now() - this.since) / 1000;
    const s: LinkStats = {
      fps: Math.round(this.frames / seconds),
      kbps: Math.round((this.bytes * 8) / 1000 / seconds),
      rtt: Math.round(this.rtt),
      buffer: 0,
      decode: Math.round(this.decodeMs),
      lost: 0,
      codec: this.codec === 'image' ? 'JPEG' : 'H264',
      w: this.width,
      h: this.height,
      path: 'relay',
    };
    this.frames = this.bytes = 0;
    this.since = performance.now();
    return Promise.resolve(s);
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.el.remove();
  }
}
