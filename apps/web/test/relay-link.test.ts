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
  heard = [];
  inside = null;
  cancelled = 0;
  answering = true;
  encoded = [];
  configs = [];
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
      getContext = () => ({ drawImage() {} });
      convertToBlob = ({ quality }: { quality: number }) => {
        sent.push(`image ${quality}`);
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

async function open(decoders: string[] = []) {
  const video = { getSettings: () => ({ width: 800, height: 600 }), clone: () => video, stop() {} };
  link = new RelayLink({
    ...{ gen: 1, quality: QUALITY, paused: false, decoders },
    video: video as unknown as MediaStreamTrack,
    signal: (m: HostMsg) => heard.push(m.t === 'relay' ? `${m.codec} ${m.w}x${m.h}` : m.t) > 0,
    frame: (b) => {
      const f = unpackRelayFrame(b);
      heard.push(f?.kind ?? '');
      if (answering) queueMicrotask(() => link.acknowledge(f?.frame ?? 0));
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

it('goes on with images when the encoder breaks, also while nothing moves', async () => {
  await open(['avc1.42e02a']);
  await vi.advanceTimersByTimeAsync(5000);
  breakEncoder();
  await vi.advanceTimersByTimeAsync(20);
  expect(sent).toEqual(['image 0.8']);
});
