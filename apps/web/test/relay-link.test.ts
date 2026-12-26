import { unpackRelayFrame } from '@xrra/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Quality } from '../src/host/link.ts';
import { RelayLink } from '../src/host/relay-link.ts';

const QUALITY: Quality = { bitrate: 40e6, fps: 60, maxPixels: Number.POSITIVE_INFINITY };
let sent: string[];
let encoded: Array<{ keyFrame: boolean; timestamp: number }>;
let configs: VideoEncoderConfig[];
let breakEncoder: () => void;
let show: () => void;
let link: RelayLink;
/** What the device got: picture, quality and width. Other images were only made to compare them. */
let received: string[];
/** Counts what is on the screen, so that two pictures of the same look the same. */
let screen: number;
/** From sending a frame until the device has it on screen. */
let delay: number;
/** How long making an image takes. */
let encoding: number;

class Frame {
  displayWidth = 800;
  displayHeight = 600;
  readonly shows = screen;
  constructor(
    _from?: unknown,
    readonly init = { timestamp: 0 },
  ) {}
  closed = false;
  close() {
    this.closed = true;
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  encoded = [];
  configs = [];
  delay = screen = encoding = 0;
  received = [];
  let give: (r: { value: Frame; done: false }) => void = () => {};
  show = () => give({ value: new Frame(), done: false });
  vi.stubGlobal(
    'MediaStreamTrackProcessor',
    class {
      readable = {
        getReader: () => ({ read: () => new Promise((r) => (give = r)), cancel: () => Promise.resolve() }),
      };
    },
  );
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      width = 0;
      height = 0;
      shows = 0;
      getContext = () => ({
        drawImage: (f: Frame) => {
          if (f.closed) throw new Error('this picture was given back');
          this.shows = f.shows;
        },
      });
      convertToBlob = ({ quality }: { quality: number }) => {
        sent.push(this.width === 800 ? `image ${quality}` : `image ${quality} at ${this.width}`);
        const blob = new Blob([`${this.shows} ${quality} ${this.width}`]);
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
      constructor(readonly on: { output(c: unknown): void; error(): void }) {
        breakEncoder = () => {
          this.state = 'closed';
          on.error();
        };
      }
      configure(c: VideoEncoderConfig) {
        configs.push(c);
      }
      encode(f: Frame, { keyFrame }: { keyFrame: boolean }) {
        encoded.push({ keyFrame, timestamp: f.init.timestamp });
        this.on.output({ byteLength: 1, copyTo() {}, type: keyFrame ? 'key' : 'delta' });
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

async function open(decoders: string[] = []) {
  link = new RelayLink({
    ...{ gen: 1, quality: QUALITY, paused: false, decoders, signal: () => true },
    video: { getSettings: () => ({ width: 800, height: 600 }) } as unknown as MediaStreamTrack,
    frame: (b) => {
      const f = unpackRelayFrame(b);
      received.push(new TextDecoder().decode(f?.data));
      const seen = () => link.acknowledge(f?.frame ?? 0);
      if (delay) setTimeout(seen, delay);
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
  expect(received.slice(before)).toEqual([`${screen} 0.3 400`, `${screen} 0.8 800`]);
  // The smallest change shows at once.
  await move(50);
  expect(received.slice(before + 2)).toEqual([`${screen} 0.3 400`]);
});

it('goes on when the capture takes a picture back that is still being worked on', async () => {
  await open();
  delay = 200;
  encoding = 30;
  // New pictures come faster than images can be made of them.
  for (let i = 0; i < 300; i++) {
    screen++;
    show();
    await vi.advanceTimersByTimeAsync(10);
  }
  expect(sent).not.toContain('failed');
  expect(received.at(-1)).toContain(' 0.3 400');
});
