import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RtcLink } from '../src/host/rtc-link.ts';

/** Bytes that came from the device. The test plays the network. */
let heard: number;
/** Full pictures after the first. As in Chromium, only an encoding that is switched on makes one. */
let full: number;
let link: RtcLink;

beforeEach(() => {
  vi.useFakeTimers();
  heard = 0;
  full = 0;
  let active = true;
  let closed = false;
  const sender = {
    replaceTrack: () => (closed ? Promise.reject(new Error('InvalidStateError')) : Promise.resolve()),
    getParameters: () => ({ encodings: [{ active }] }),
    setParameters: (p: RTCRtpSendParameters) => {
      const on = p.encodings[0]?.active === true;
      if (on && !active) full++;
      active = on;
      return Promise.resolve();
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
      getStats = () => Promise.resolve(new Map([['p', { type: 'candidate-pair', bytesReceived: heard }]]));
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
