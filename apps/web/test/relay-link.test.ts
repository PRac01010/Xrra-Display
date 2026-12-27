import { type HostMsg, unpackRelayFrame } from '@xrra/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Quality } from '../src/host/link.ts';
import { RelayLink } from '../src/host/relay-link.ts';

const QUALITY: Quality = { bitrate: 40e6, fps: 60, maxPixels: Number.POSITIVE_INFINITY };
let sent: string[];
let encoded: Array<{ keyFrame: boolean; timestamp: number }>;
let configs: VideoEncoderConfig[];
let breakEncoder: () => void;
let show: (w?: number, h?: number) => void;
/** What the device receives, in order. */
let heard: string[];
/** Pictures still inside a slow encoder. */
let inside: Array<() => void> | null;
let cancelled: number;
/** Whether the device says which pictures it has shown. */
let answering: boolean;
let link: RelayLink;
/** What the device got: picture, quality and width. For a piece of it also from which row to which. */
let received: string[];
/** Counts what is on the screen, so that two pictures of the same look the same. */
let screen: number;
/** The same for a cursor in rows 200 to 215. */
let cursor: number;
/** How often pictures were compared. */
let looks: number;
/** From sending a frame until the device has it on screen. */
let delay: number;
/** How long making an image takes. */
let encoding: number;
/** How long the network is busy with a whole image of the best quality. Everything else waits in line. */
let whole: number;
let free: number;
const SHARE: Record<string, number> = { 0.95: 2, 0.8: 1, 0.6: 0.5, 0.5: 0.25, 0.4: 0.12, 0.3: 0.06 };

class Frame {
  displayWidth = 800;
  displayHeight = 600;
  readonly shows: string;
  /** One number for each row. */
  private readonly rows: Uint32Array;
  constructor(
    from?: Frame | null,
    readonly init = { timestamp: 0 },
  ) {
    this.rows = from?.rows ?? new Uint32Array(600).fill(screen).fill(screen + 1000 * cursor, 200, 216);
    this.shows = from?.shows ?? `${screen}${cursor ? `+${cursor}` : ''}`;
  }
  closed = false;
  clone = () => {
    if (this.closed) throw new Error('this picture was given back');
    return new Frame(this);
  };
  allocationSize = () => 2400;
  copyTo = async (to: Uint8Array) => {
    looks++;
    to.set(new Uint8Array(this.rows.buffer));
    return [{ offset: 0, stride: 4 }];
  };
  close() {
    this.closed = true;
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  heard = [];
  inside = null;
  cancelled = 0;
  answering = true;
  encoded = [];
  configs = [];
  delay = screen = cursor = looks = encoding = whole = free = 0;
  received = [];
  let give: (r: { value: Frame; done: false }) => void = () => {};
  show = (w = 800, h = 600) =>
    give({ value: Object.assign(new Frame(), { displayWidth: w, displayHeight: h }), done: false });
  vi.stubGlobal(
    'MediaStreamTrackProcessor',
    class {
      readable = {
        getReader: () => ({ read: () => new Promise((r) => (give = r)), cancel: () => Promise.resolve(cancelled++) }),
      };
    },
  );
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      width = 0;
      height = 0;
      shows = '';
      top = 0;
      getContext = () => ({
        drawImage: (f: Frame, _x: number, y: number) => {
          if (f.closed) throw new Error('this picture was given back');
          this.shows = f.shows;
          this.top = -y;
        },
      });
      convertToBlob = ({ quality }: { quality: number }) => {
        sent.push(this.width === 800 ? `image ${quality}` : `image ${quality} at ${this.width}`);
        const rows = this.height * 4 === this.width * 3 ? '' : ` rows ${this.top}-${this.top + this.height}`;
        const blob = new Blob([`${this.shows} ${quality} ${this.width}${rows}`]);
        return new Promise((r) => setTimeout(() => r(blob), encoding));
      };
    },
  );
  vi.stubGlobal('VideoFrame', Frame);
  vi.stubGlobal(
    'VideoEncoder',
    class {
      static isConfigSupported = () => Promise.resolve({ supported: true });
      state = 'configured';
      encodeQueueSize = 0;
      fresh: VideoEncoderConfig | null = null;
      constructor(readonly on: { output(c: unknown, meta: object): void; error(): void }) {
        breakEncoder = () => {
          this.state = 'closed';
          on.error();
        };
      }
      configure(c: VideoEncoderConfig) {
        configs.push(c);
        this.fresh = c;
      }
      encode(f: Frame, { keyFrame }: { keyFrame: boolean }) {
        encoded.push({ keyFrame, timestamp: f.init.timestamp });
        const { fresh } = this;
        this.fresh = null;
        const meta = fresh ? { decoderConfig: { codedWidth: fresh.width, codedHeight: fresh.height } } : {};
        const out = () => this.on.output({ byteLength: 1, copyTo() {}, type: keyFrame ? 'key' : 'delta' }, meta);
        if (inside) inside.push(out);
        else out();
      }
      close() {}
    },
  );
});
afterEach(() => {
  link.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function open(decoders: string[] = [], pieces = true) {
  const video = { getSettings: () => ({ width: 800, height: 600 }), clone: () => video, stop() {} };
  link = new RelayLink({
    ...{ gen: 1, quality: QUALITY, paused: false, decoders, pieces },
    video: video as unknown as MediaStreamTrack,
    signal: (m: HostMsg) => heard.push(m.t === 'relay' ? `${m.codec} ${m.w}x${m.h}` : m.t) > 0,
    frame: (b) => {
      const f = unpackRelayFrame(b);
      heard.push(f?.kind ?? '');
      const text = new TextDecoder().decode(f?.data);
      received.push(text);
      const seen = () => link.acknowledge(f?.frame ?? 0);
      if (whole) free = Math.max(free, performance.now()) + whole * (SHARE[text.split(' ')[1] ?? ''] ?? 0);
      if (!answering) return true;
      if (delay || whole) setTimeout(seen, delay + Math.max(0, free - performance.now()));
      else queueMicrotask(seen);
      return true;
    },
    failed: () => sent.push('failed'),
  });
  await vi.advanceTimersByTimeAsync(20);
  show();
  await vi.advanceTimersByTimeAsync(20);
}

it('sends a still picture once more, sharper, and then leaves it alone', async () => {
  await open();
  expect(sent).toEqual(['image 0.8']);
  await vi.advanceTimersByTimeAsync(2000);
  expect(sent).toEqual(['image 0.8', 'image 0.95']);
  // Every change of anything asks for the quality again.
  link.setQuality({ ...QUALITY });
  link.setPaused(false);
  await vi.advanceTimersByTimeAsync(2000);
  expect(sent).toHaveLength(2);
  link.setQuality({ ...QUALITY, maxPixels: 1e5 });
  await vi.advanceTimersByTimeAsync(20);
  expect(sent).toHaveLength(3);
});

it('adds detail to a still picture as video, for a while, and never above what a socket takes', async () => {
  await open(['avc1.42e02a']);
  expect(encoded).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(5000);
  expect(encoded).toHaveLength(21);
  expect(encoded.map((e) => e.keyFrame)).toEqual([true, ...Array(20).fill(false)]);
  expect(encoded.every((e, i) => i === 0 || e.timestamp > (encoded[i - 1]?.timestamp ?? 0))).toBe(true);
  link.setQuality({ ...QUALITY, bitrate: 4e6 });
  link.setQuality(QUALITY);
  await vi.advanceTimersByTimeAsync(50);
  expect(configs.map((c) => c.bitrate)).toEqual([20e6, 4e6, 20e6]);
});

it('says that the processor makes images, and does not claim to know who encodes video', async () => {
  await open();
  expect(await link.stats()).toMatchObject({ codec: 'image/jpeg', hardware: false });
  link.close();
  await open(['avc1.42e02a']);
  const video = await link.stats();
  expect([video?.codec, video?.hardware]).toEqual(['video/h264', undefined]);
});

it('has the device start over with a whole picture when the shape changes', async () => {
  await open(['avc1.42e02a']);
  inside = [];
  show();
  await vi.advanceTimersByTimeAsync(20);
  show(600, 800);
  await vi.advanceTimersByTimeAsync(20);
  // Not before the last picture in the old shape has left the encoder.
  for (const out of inside) out();
  expect(heard).toEqual(['avc1.42e02a 800x600', 'key', 'delta', 'avc1.42e02a 600x800', 'key']);
});

it('does not wait for pictures that were lost with the old decoder', async () => {
  await open(['avc1.42e02a']);
  answering = false;
  for (const [w, h] of [[], [], [600, 800]]) {
    show(w, h);
    await vi.advanceTimersByTimeAsync(20);
  }
  expect(heard.slice(-4)).toEqual(['delta', 'delta', 'avc1.42e02a 600x800', 'key']);
  // Some decoders only give out a picture once they have the next one.
  show(600, 800);
  await vi.advanceTimersByTimeAsync(20);
  expect(heard.at(-1)).toBe('delta');
  // The same when images take over.
  breakEncoder();
  await vi.advanceTimersByTimeAsync(20);
  expect(heard.at(-1)).toBe('image');
});

it('ends reading with the next frame, or after a moment without one, so that Chromium loses none', async () => {
  await open();
  const gone = link.letGo();
  await vi.advanceTimersByTimeAsync(100);
  expect(cancelled).toBe(0);
  show();
  await gone;
  expect(cancelled).toBe(1);

  await link.setVideo({ clone: () => ({ stop() {} }) } as unknown as MediaStreamTrack);
  await vi.advanceTimersByTimeAsync(0);
  cancelled = 0;
  link.close();
  await vi.advanceTimersByTimeAsync(100);
  expect(cancelled).toBe(0);
  await vi.advanceTimersByTimeAsync(200);
  expect(cancelled).toBe(1);
});

it('tells when the track before is not read any more, without letting go of the one it has', async () => {
  await open();
  const before = {} as MediaStreamTrack;
  const now = { clone: () => ({ stop() {} }) } as unknown as MediaStreamTrack;
  const done: string[] = [];
  link.setVideo(now).then(() => done.push('exchanged'));
  link.letGo(before).then(() => done.push('gone'));
  await vi.advanceTimersByTimeAsync(200);
  expect(done).toEqual([]);
  await vi.advanceTimersByTimeAsync(200);
  expect(done.sort()).toEqual(['exchanged', 'gone']);
  expect(cancelled).toBe(1);
  link.letGo(now);
  await vi.advanceTimersByTimeAsync(300);
  expect(cancelled).toBe(2);
});

it('goes on with images when the encoder breaks, also while nothing moves', async () => {
  await open(['avc1.42e02a']);
  await vi.advanceTimersByTimeAsync(5000);
  breakEncoder();
  await vi.advanceTimersByTimeAsync(20);
  expect(sent).toEqual(['image 0.8']);
});

/** Something moves for a while, 20 times a second. */
async function move(ms: number) {
  for (let t = 0; t < ms; t += 50) {
    screen++;
    show();
    await vi.advanceTimersByTimeAsync(50);
  }
}

it('sends coarser images while the network is slow, and good ones again after that', async () => {
  await open();
  delay = 60;
  await move(1000);
  expect(new Set(sent)).toEqual(new Set(['image 0.8']));
  // One late frame is not a slow network.
  delay = 400;
  await move(50);
  delay = 60;
  await move(1000);
  expect(new Set(sent)).toEqual(new Set(['image 0.8']));
  delay = 200;
  await move(3000);
  expect(sent.at(-1)).toBe('image 0.3 at 400');
  // What stands still gets its full size back, slow or not.
  await vi.advanceTimersByTimeAsync(2000);
  expect(sent.at(-1)).toBe('image 0.8');
  delay = 20;
  await move(9000);
  expect(sent.at(-1)).toBe('image 0.8');
  expect(sent.slice(-20)).toEqual(Array(20).fill('image 0.8'));
});

it('asks its encoder for less while the network is slow, without starting over', async () => {
  await open(['avc1.42e02a']);
  delay = 200;
  await move(3000);
  expect(configs.map((c) => c.bitrate)).toEqual([20e6, 10e6, 5e6, 2.4e6, 1.2e6]);
  expect(configs.every((c) => c.width === 800 && c.height === 600)).toBe(true);
  expect(encoded.filter((e) => e.keyFrame)).toHaveLength(1);
});

/** What real captures do while nothing moves. */
async function repeat(ms: number) {
  for (let t = 0; t < ms; t += 20) {
    show();
    await vi.advanceTimersByTimeAsync(20);
  }
}

it('sees that nothing moves when the capture repeats itself, and sends that once, sharp', async () => {
  await open();
  delay = 200;
  await move(3000);
  const moving = received.length;
  await repeat(3000);
  // At most the last movement that still had to wait, and then the sharp one, although the network was slow.
  expect(received.slice(moving).length).toBeLessThanOrEqual(2);
  expect(received.at(-1)).toBe(`${screen} 0.8 800`);
  expect(received.filter((r) => r === received.at(-1))).toHaveLength(1);
  // A device that starts over needs the picture although it has not changed.
  const before = received.length;
  link.keyframe();
  await repeat(1000);
  expect(received.slice(before)).toEqual([`${screen} 0.8 800`]);
});

it('stays sharp while someone types or a cursor blinks, and sends only that', async () => {
  await open();
  delay = 200;
  await move(3000);
  expect(received.at(-1)).toContain(' 0.3 400');
  await repeat(1000);
  const before = received.length;
  for (let i = 1; i <= 10; i++) {
    cursor = i;
    await repeat(i < 5 ? 100 : 540);
  }
  expect(received.slice(before)).toEqual(
    Array.from({ length: 10 }, (_, i) => `${screen}+${i + 1} 0.8 800 rows 192-224`),
  );
});

it('stays sharp for a page from before it knew pieces, too', async () => {
  await open([], false);
  delay = 200;
  await move(3000);
  await repeat(1000);
  const before = received.length;
  for (let i = 1; i <= 5; i++) {
    cursor = i;
    await repeat(540);
  }
  expect(received.slice(before)).toEqual(Array.from({ length: 5 }, (_, i) => `${screen}+${i + 1} 0.8 800`));
});

it('does not switch between coarse and sharp when everything changes only now and then', async () => {
  await open();
  delay = 200;
  await move(3000);
  await repeat(1000);
  for (const every of [420, 600, 1500]) {
    const before = received.length;
    for (let i = 0; i < 8; i++) {
      screen++;
      await repeat(every);
    }
    expect([every, new Set(received.slice(before).map((r) => r.slice(r.indexOf(' '))))]).toEqual([
      every,
      new Set([' 0.8 800']),
    ]);
  }
});

it('goes on with coarse images while a sharp one blocks a slow network', async () => {
  await open();
  delay = 200;
  await move(3000);
  await repeat(1000);
  const before = received.length;
  delay = 900;
  await move(100);
  delay = 100;
  await move(2000);
  const later = received.slice(before).map((r) => r.slice(r.indexOf(' ')));
  expect(later[0]).toBe(' 0.8 800');
  expect(new Set(later.slice(1))).toEqual(new Set([' 0.3 400']));
});

/** Something moves for a moment, and then rests, again and again. */
async function bursts(n: number) {
  for (let i = 0; i < n; i++) {
    await move(300);
    await repeat(1000);
  }
}

it('gets better again when things only move for a moment at a time', async () => {
  await open();
  delay = 200;
  await move(3000);
  delay = 0;
  // What waits behind the first image of every movement is late, but not because of the network.
  whole = 120;
  await bursts(20);
  const before = received.length;
  await bursts(3);
  expect(received.slice(before).filter((r) => !r.endsWith(' 800'))).toEqual([]);
});

it('does not take single late images with a pause between them for a slow network', async () => {
  await open();
  await repeat(1000);
  for (let i = 0; i < 6; i++) {
    delay = 20;
    await move(50);
    delay = 400;
    await move(50);
    delay = 20;
    await repeat(800);
  }
  const before = received.length;
  await move(500);
  expect(new Set(received.slice(before).map((r) => r.slice(r.indexOf(' '))))).toEqual(new Set([' 0.8 800']));
});

it('cuts pieces out of a picture that is sent smaller than it is', async () => {
  await open();
  link.setQuality({ ...QUALITY, maxPixels: 400 * 300 });
  await repeat(1000);
  cursor++;
  await repeat(100);
  // Two rows more on each side, because their neighbours shine through.
  expect(received.at(-1)).toBe(`${screen}+1 0.95 400 rows 94-114`);
});

it('never leaves something on the device that is gone from the screen', async () => {
  // Something flashes for a single frame around the time when the sharp image is due.
  for (let at = 200; at <= 500; at += 20) {
    link?.close();
    received = [];
    screen = 1;
    await open();
    encoding = 30;
    await repeat(at);
    screen = 2;
    await repeat(20);
    screen = 1;
    await repeat(2000);
    expect([at, received.at(-1)]).toEqual([at, '1 0.95 800']);
    encoding = 0;
  }
});

it('hardly works while nothing changes, and is quick again after that', async () => {
  await open();
  await repeat(2000);
  const [before, made] = [looks, sent.length];
  await repeat(5000);
  expect(looks - before).toBeLessThanOrEqual(51);
  expect(sent).toHaveLength(made);
  cursor++;
  await repeat(120);
  expect(received.at(-1)).toBe(`${screen}+1 0.95 800 rows 192-224`);
  const again = looks;
  await repeat(500);
  expect(looks - again).toBeGreaterThan(20);
  // A device that starts over does not wait for the next look.
  await repeat(3000);
  for (const last = looks; looks === last; ) await repeat(20);
  const all = received.length;
  link.keyframe();
  await vi.advanceTimersByTimeAsync(20);
  expect(received.slice(all)).toEqual([`${screen}+1 0.8 800`]);
});
