import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RtcLink } from '../src/host/rtc-link.ts';

/** Bytes that came from the device. The test plays the network. */
let heard: number;
/** What the browser knows about the encoder. */
let encoder: object;
/** Full pictures after the first. As in Chromium, only an encoding that is switched on makes one. */
let full: number;
/** The browser takes its time, and by the standard never answers once the connection is closed. */
let slow: boolean;
let link: RtcLink;

beforeEach(() => {
  vi.useFakeTimers();
  heard = 0;
  encoder = {};
  full = 0;
  slow = false;
  let active = true;
  let closed = false;
  const answer = () => (slow ? new Promise<void>(() => {}) : Promise.resolve());
  const sender = {
    replaceTrack: () => (closed ? Promise.reject(new Error('InvalidStateError')) : answer()),
    getParameters: () => ({ encodings: [{ active }] }),
    setParameters: (p: RTCRtpSendParameters) => {
      const on = p.encodings[0]?.active === true;
      if (on && !active) full++;
      active = on;
      return answer();
    },
  };
  vi.stubGlobal('MediaStream', class {});
  vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [] }) });
  vi.stubGlobal(
    'RTCPeerConnection',
    class {
      createDataChannel = () => ({});
      addTransceiver = () => ({ sender, setCodecPreferences() {} });
      createOffer = () => Promise.resolve({});
      setLocalDescription = () => Promise.resolve();
      getStats = () => {
        const pair = { type: 'candidate-pair', bytesReceived: heard };
        const video = { type: 'outbound-rtp', kind: 'video', codecId: 'c', ...encoder };
        return Promise.resolve(new Map(Object.entries({ pair, video, c: { mimeType: 'video/H264' } })));
      };
      close = () => {
        closed = true;
      };
    },
  );
  link = new RtcLink({
    ...{ gen: 1, audio: null, banned: new Set<string>(), paused: false, timeoutMs: 1e9 },
    video: { getSettings: () => ({}) } as MediaStreamTrack,
    quality: { bitrate: 40e6, fps: 60, maxPixels: Number.POSITIVE_INFINITY },
    events: { signal() {}, connected() {}, wobble() {}, failed() {}, message() {} },
  });
});
afterEach(() => {
  link.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The device says something every `every` ms. */
async function talk(ms: number, every: number) {
  for (let t = 0; t < ms; t += every) {
    heard += 100;
    await vi.advanceTimersByTimeAsync(every);
  }
}

it('sends a full picture as soon as the device is back after a silence', async () => {
  await talk(5000, 100);
  expect(full).toBe(0);
  await vi.advanceTimersByTimeAsync(4000);
  expect(full).toBe(0);
  await talk(300, 100);
  expect(full).toBe(1);
  await talk(5000, 100);
  expect(full).toBe(1);
});

it('sends none while the device merely has little to say', async () => {
  await talk(20_000, 1500);
  expect(full).toBe(0);
  link.close();
  heard += 100;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(full).toBe(0);
});

it('stays off after a silence when the device is paused', async () => {
  await link.setPaused(true);
  await talk(5000, 100);
  await vi.advanceTimersByTimeAsync(4000);
  await talk(300, 100);
  expect(full).toBe(0);
});

it('takes nothing more once it is closed', async () => {
  const track = { getSettings: () => ({}) } as MediaStreamTrack;
  await link.setVideo(track);
  link.close();
  await link.setVideo(track);
  await link.setAudio(null);
});

it('keeps nobody waiting for the browser once it is closed', async () => {
  const track = { getSettings: () => ({}) } as MediaStreamTrack;
  const quality = { bitrate: 4e6, fps: 30, maxPixels: Number.POSITIVE_INFINITY };
  await vi.advanceTimersByTimeAsync(100);
  slow = true;
  const done: string[] = [];
  link.setQuality(quality).then(() => done.push('quality'));
  link.setPaused(true).then(() => done.push('paused'));
  link.setVideo(track).then(() => done.push('video'));
  link.setAudio(null).then(() => done.push('audio'));
  await vi.advanceTimersByTimeAsync(1000);
  expect(done).toEqual([]);
  link.close();
  await vi.advanceTimersByTimeAsync(0);
  expect(done.sort()).toEqual(['audio', 'paused', 'quality', 'video']);
  await link.setQuality(quality);
});

it('says who encodes only when the browser does', async () => {
  expect(await link.stats()).toMatchObject({ codec: 'video/h264', hardware: undefined });
  for (const powerEfficientEncoder of [true, false]) {
    encoder = { powerEfficientEncoder };
    expect((await link.stats())?.hardware).toBe(powerEfficientEncoder);
  }
});
