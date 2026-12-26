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
/** From sending a frame until the device has it on screen. */
let delay: number;

class Frame {
  displayWidth = 800;
  displayHeight = 600;
  constructor(
    _from?: unknown,
    readonly init = { timestamp: 0 },
  ) {}
  close() {}
}

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  encoded = [];
  configs = [];
  delay = 0;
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
      getContext = () => ({ drawImage() {} });
      convertToBlob = ({ quality }: { quality: number }) => {
        sent.push(this.width === 800 ? `image ${quality}` : `image ${quality} at ${this.width}`);
        return Promise.resolve(new Blob(['x']));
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
