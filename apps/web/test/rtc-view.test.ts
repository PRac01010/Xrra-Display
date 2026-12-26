import { beforeEach, expect, it, vi } from 'vitest';
import type { ViewEvents } from '../src/device/view.ts';

/** What the browser counts. The test plays the network. */
let count: { heard: number; bytes: number; packets: number; lost: number; decoded: number };
let pc: {
  connectionState: string;
  onconnectionstatechange: (() => void) | null;
  oniceconnectionstatechange: (() => void) | null;
};
let paint: () => void;
let state: string;
let said: string[];

class Element {
  videoWidth = 0;
  videoHeight = 0;
  setAttribute() {}
  play = () => Promise.resolve();
  addEventListener(type: string, f: () => void) {
    if (type === 'loadeddata')
      paint = () => {
        this.videoWidth = this.videoHeight = 100;
        f();
      };
  }
  remove() {}
}

beforeEach(async () => {
  count = { heard: 0, bytes: 0, packets: 0, lost: 0, decoded: 0 };
  said = [];
  state = 'succeeded';
  vi.stubGlobal('document', { hidden: false, createElement: () => new Element() });
  vi.stubGlobal(
    'RTCPeerConnection',
    class {
      connectionState = 'new';
      onconnectionstatechange = null;
      oniceconnectionstatechange = null;
      constructor() {
        pc = this;
      }
      createDataChannel = () => ({});
      setRemoteDescription = () => Promise.resolve();
      setLocalDescription = () => Promise.resolve();
      createAnswer = () => Promise.resolve({});
      close() {}
      getStats = () =>
        Promise.resolve(
          new Map<string, object>([
            ['p', { id: 'p', type: 'candidate-pair', nominated: true, state, bytesReceived: count.heard }],
            [
              'v',
              {
                ...{ id: 'v', type: 'inbound-rtp', kind: 'video', bytesReceived: count.bytes },
                ...{ packetsReceived: count.packets, packetsLost: count.lost, framesDecoded: count.decoded },
              },
            ],
          ]),
        );
    },
  );
  return () => vi.unstubAllGlobals();
});

async function playing() {
  const { RtcView } = await import('../src/device/rtc-view.ts');
  const on: ViewEvents = {
    ...{ signal() {}, message() {}, resized() {}, blocked() {} },
    first: () => said.push('first'),
    quiet: () => said.push('quiet'),
    lost: (why) => said.push(why),
  };
  const view = new RtcView({ t: 'offer', gen: 1, sdp: '' }, on);
  const become = (s: string) => {
    pc.connectionState = s;
    pc.onconnectionstatechange?.();
  };
  /** One second in which this much arrived. */
  const second = (more: Partial<typeof count>) => {
    for (const k of Object.keys(more) as Array<keyof typeof count>) count[k] += more[k] ?? 0;
    return view.stats();
  };
  become('connected');
  paint();
  await second({ heard: 1000 });
  expect(said.splice(0)).toEqual(['first']);
  return { become, second };
}

it('notices within seconds that nothing arrives any more, and when it does again', async () => {
  const { second } = await playing();
  for (let i = 0; i < 2; i++) await second({});
  expect(said).toEqual([]);
  // The browser has its doubts before we do.
  state = 'in-progress';
  for (let i = 0; i < 5; i++) await second({});
  // A frozen video goes on telling the time.
  paint();
  expect(said).toEqual(['quiet']);
  state = 'succeeded';
  await second({ heard: 100 });
  expect(said).toEqual(['quiet', 'first']);
});

it('does not take the first sign of a lost connection for its return', async () => {
  const { become, second } = await playing();
  for (let i = 0; i < 3; i++) await second({});
  // Browsers tell about the network first, and only then change the state of the whole connection.
  pc.oniceconnectionstatechange?.();
  become('disconnected');
  expect(said).toEqual(['quiet']);
});

it('leaves a picture that stands still alone', async () => {
  const { second } = await playing();
  for (let i = 0; i < 20; i++) await second({ heard: 120 });
  expect(said).toEqual([]);
});

it('says so when a connection that was given up comes back', async () => {
  vi.useFakeTimers();
  try {
    const { become } = await playing();
    become('disconnected');
    await vi.advanceTimersByTimeAsync(2000);
    become('connected');
    expect(said).toEqual(['ice', 'first']);
  } finally {
    vi.useRealTimers();
  }
});

it('blames the decoder only for pictures that arrived whole', async () => {
  const { second } = await playing();
  for (let i = 0; i < 6; i++) await second({ heard: 90_000, bytes: 90_000, packets: 90, lost: 10 });
  expect(said).toEqual([]);
  for (let i = 0; i < 3; i++) await second({ heard: 90_000, bytes: 90_000, packets: 90 });
  expect(said).toEqual(['decode']);
});
