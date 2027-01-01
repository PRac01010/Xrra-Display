import { DEFAULT_PREFS, type DeviceMsg, type Hello, type HostMsg } from '@xrra/core';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Quality } from '../src/host/link.ts';
import type { HostPlatform, KnownDevice, OpenScreen } from '../src/host/platform.ts';
import type { RtcOptions } from '../src/host/rtc-link.ts';
import type { DeviceSession, SessionHost, Signal } from '../src/host/session.ts';

/** Stands in for a connection. The test plays the network and the device. */
class FakeLink {
  open = true;
  frames = 0;
  codec = 'video/h265';
  readonly said: HostMsg[] = [];
  readonly gen: number;
  quality: Quality;
  video: MediaStreamTrack;
  audio: MediaStreamTrack | null;
  /** As in the real one, which reads its pictures from a copy and needs a moment to stop. */
  private copy: MediaStreamTrack | null = null;
  private gone = Promise.resolve();
  constructor(
    readonly kind: 'rtc' | 'relay',
    readonly o: RtcOptions,
  ) {
    this.gen = o.gen;
    this.quality = o.quality;
    this.video = o.video;
    this.audio = o.audio;
    if (kind === 'relay') this.copy = o.video.clone();
    links.push(this);
  }
  /** Whether pictures still come in. */
  get reads(): string {
    return (this.copy ?? this.video).readyState;
  }
  setVideo = async (track: MediaStreamTrack) => {
    if (!this.open) throw new Error('InvalidStateError');
    this.video = track;
    this.gone = this.stop();
    if (this.kind === 'relay') this.copy = track.clone();
    await this.gone;
  };
  letGo = (track = this.video) => {
    captures.push('let go');
    return track === this.video ? this.stop() : this.gone;
  };
  private async stop(): Promise<void> {
    const { copy } = this;
    if (copy?.readyState !== 'live') return;
    await new Promise((r) => setTimeout(r, 200));
    copy.stop();
  }
  setAudio = async (track: MediaStreamTrack | null) => {
    this.audio = track;
  };
  setPaused = () => Promise.resolve();
  setQuality = (q: Quality) => {
    this.quality = q;
    return Promise.resolve();
  };
  acknowledge(): void {}
  send(m: HostMsg): boolean {
    if (this.kind === 'relay' || !this.open) return false;
    this.said.push(m);
    return true;
  }
  stats = () =>
    Promise.resolve({
      codec: this.codec,
      frames: this.frames,
      encoder: '',
      hardware: true,
      limit: 'none',
      fps: 60,
      encodeMs: 1,
    });
  close(): void {
    this.open = false;
    this.copy?.stop();
  }
}
/** A captured track. In Chromium the display is captured for as long as it or any copy of it lives. */
class Track extends EventTarget {
  readyState = 'live';
  onended = null;
  private readonly copies: Track[] = [];
  clone(): Track {
    const c = new Track();
    c.readyState = this.readyState;
    this.copies.push(c);
    return c;
  }
  stop(): void {
    this.readyState = 'ended';
  }
  get alive(): number {
    return this.copies.reduce((sum, c) => sum + c.alive, this.readyState === 'live' ? 1 : 0);
  }
}
const links: FakeLink[] = [];
vi.doMock('../src/host/rtc-link.ts', () => ({
  RtcLink: class extends FakeLink {
    constructor(o: RtcOptions) {
      super('rtc', { ...o, banned: new Set(o.banned) });
    }
  },
}));
vi.doMock('../src/host/relay-link.ts', () => ({
  RelayLink: class extends FakeLink {
    constructor(o: RtcOptions) {
      super('relay', o);
    }
  },
}));

const { DeviceSession: Session } = await import('../src/host/session.ts');
const { CapturePool } = await import('../src/host/capture.ts');

const hello = (o: Partial<Hello> = {}): Hello => ({
  ...{ t: 'hello', v: 1, id: 'a', name: 'iPad', kind: 'tablet', os: 'iPadOS', browser: 'Safari', page: 'one' },
  screen: { w: 1194, h: 834, dpr: 2 },
  caps: { rtc: true, decoders: [], touch: 5, apple: true },
  ...o,
});
const wire = (media: boolean) => {
  const said: HostMsg[] = [];
  const signal: Signal = {
    via: media ? 'lan' : 'web',
    media,
    send: (m) => said.push(m) > 0,
    frame: () => true,
    close: () => {},
  };
  return { said, signal };
};
const settle = () => vi.advanceTimersByTimeAsync(0);
const byes = (...lists: HostMsg[][]) => lists.flat().filter((m) => m.t === 'bye');

let host: SessionHost;
let session: DeviceSession;
let forgotten: number;
let measured: number;
let captures: string[];
let pace: { limit: number; choppy: boolean };
const known = (id: string) =>
  ({
    ...{ id, name: 'iPad', kind: 'tablet', os: 'iPadOS', browser: 'Safari', secrets: [], tint: 0, seen: 0 },
    prefs: { ...DEFAULT_PREFS },
  }) as KnownDevice;
beforeEach(() => {
  pace = { limit: Number.POSITIVE_INFINITY, choppy: false };
  vi.useFakeTimers();
  links.length = 0;
  forgotten = measured = 0;
  captures = [];
  host = {
    platform: {
      ...{ os: 'linux', caps: { audio: true }, displays: [], grace: 30, input: () => {}, release: () => {} },
      open: ({ screen: { w, h } }: { screen: Hello['screen'] }) =>
        Promise.resolve({ displayId: '1', mode: 'extend', w: w * 2, h: h * 2, fps: 60, rev: 1 }),
      close: () => Promise.resolve(),
    },
    captures: {
      video: ({ w, h }: { w: number; h: number }) => {
        captures.push(`start ${w}x${h}`);
        const track = new Track();
        const release = () => {
          track.stop();
          captures.push(`stop ${w}x${h}`);
        };
        return Promise.resolve({ track, release });
      },
      audio: () => Promise.resolve({ track: new Track(), release: () => {} }),
      forget: () => forgotten++,
    },
    sessions: new Map(),
    pace,
    measured: () => measured++,
    ...{ changed: () => {}, saved: () => {}, ended: () => {}, ticket: () => '', identity: { id: 'h', name: 'Desk' } },
  } as unknown as SessionHost;
  session = new Session(known('a'), host, hello());
  return () => {
    session.end();
    vi.useRealTimers();
  };
});
const last = () => links.at(-1) as FakeLink;
const hear = (m: DeviceMsg) => session.receive(m, null);
async function live(media = true) {
  const w = wire(media);
  session.attach(w.signal, hello());
  await settle();
  const link = last();
  link.o.events.connected();
  hear({ t: 'shown', gen: link.gen, f: 0 });
  await settle();
  expect(session.phase).toBe('live');
  return { ...w, link };
}

it('does not tell a page that lost its connection for a moment that another one took over', async () => {
  const { link, signal, said } = await live(false);
  // The relay was let go long ago, then the Wi-Fi drops.
  session.detach(signal);
  link.o.events.wobble();
  await settle();
  const again = wire(false);
  session.attach(again.signal, hello());
  await settle();
  expect(byes(link.said, said, again.said)).toEqual([]);
  expect(last()).not.toBe(link);
});
it('does tell the first of two pages', async () => {
  const { link } = await live();
  session.attach(wire(true).signal, hello({ page: 'two' }));
  expect(byes(link.said)).toEqual([{ t: 'bye', why: 'elsewhere' }]);
});
it('keeps a direct connection that recovers by itself, even without a relay', async () => {
  const { link, signal } = await live(false);
  session.detach(signal);
  link.o.events.wobble();
  await settle();
  expect(session.phase).toBe('away');
  expect(link.open).toBe(true);
  link.o.events.connected();
  await settle();
  expect(session.phase).toBe('live');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(session.phase).toBe('live');
  expect(links).toHaveLength(1);
});
it('falls back when the connection works but no picture ever appears', async () => {
  session.attach(wire(true).signal, hello());
  await settle();
  const first = last();
  first.o.events.connected();
  first.frames = 100;
  hear({ t: 'trouble', gen: first.gen, why: 'no-frames' });
  await settle();
  expect(first.open).toBe(false);
  expect(last().kind).toBe('relay');
  expect(session.phase).toBe('live');
  // Later it tries again, with a format the device may handle.
  await vi.advanceTimersByTimeAsync(31_000);
  expect(last().kind).toBe('rtc');
  expect([...last().o.banned]).toEqual(['video/h265']);
});
const shows = async (link: FakeLink) => {
  link.o.events.connected();
  link.frames = 1;
  // The picture takes a moment longer than the connection.
  await vi.advanceTimersByTimeAsync(300);
  hear({ t: 'shown', gen: link.gen, f: 0 });
  return settle();
};
const showsNothing = (link: FakeLink) => {
  link.codec = 'video/h264';
  link.o.events.connected();
  link.frames = 1;
  hear({ t: 'trouble', gen: link.gen, why: 'no-frames' });
  return settle();
};
it('gives all pixels another chance behind a smaller picture that works', async () => {
  session.attach(wire(false).signal, hello());
  await settle();
  await showsNothing(last());
  await vi.advanceTimersByTimeAsync(1000);
  const small = last();
  expect(small.quality.maxPixels).toBe(1920 * 1200);
  await shows(small);
  await vi.advanceTimersByTimeAsync(10_000);
  const full = last();
  expect(full).not.toBe(small);
  full.o.events.connected();
  session.kick();
  await settle();
  // Until the device shows it, the one that works stays as it is.
  expect([small.open, small.quality.maxPixels, full.quality.maxPixels]).toEqual([true, 1920 * 1200, Infinity]);
  await shows(full);
  await vi.advanceTimersByTimeAsync(600_000);
  expect([small.open, full.open, full.quality.maxPixels, last()]).toEqual([false, true, Infinity, full]);
  expect(session.phase).toBe('live');
});
it('returns to the better format along with all pixels', async () => {
  session.attach(wire(false).signal, hello());
  await settle();
  await showsNothing(last());
  await vi.advanceTimersByTimeAsync(1000);
  await showsNothing(last());
  await vi.advanceTimersByTimeAsync(3000);
  expect([...last().o.banned]).toEqual(['video/h264']);
  await shows(last());
  await vi.advanceTimersByTimeAsync(10_000);
  expect([last().quality.maxPixels, last().o.banned.size]).toEqual([Infinity, 0]);
  await shows(last());
  // Also for the connection after this one.
  last().o.events.failed();
  await settle();
  expect([last().quality.maxPixels, last().o.banned.size]).toEqual([Infinity, 0]);
});
it('leaves a device alone that really cannot show all pixels', async () => {
  session.attach(wire(false).signal, hello());
  await settle();
  await showsNothing(last());
  await vi.advanceTimersByTimeAsync(1000);
  const small = last();
  await shows(small);
  for (let i = 0; i < 600; i++) {
    if (last() !== small && last().open) await showsNothing(last());
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect([small.open, small.quality.maxPixels, session.phase, forgotten]).toEqual([true, 1920 * 1200, 'live', 0]);
  // After 10 seconds, then 40, 160 and so on.
  expect(links).toHaveLength(5);
  expect(links.slice(2).every((l) => l.quality.maxPixels === Infinity && l.o.banned.size === 0)).toBe(true);
  // When the small one fails now, it is replaced as quickly as ever.
  const before = links.length;
  small.o.events.failed();
  await settle();
  expect(links.length).toBe(before + 1);
});
it('starts with all pixels again while the relay shows the picture', async () => {
  session.attach(wire(true).signal, hello());
  await settle();
  await showsNothing(last());
  const relay = last();
  expect(relay.kind).toBe('relay');
  await vi.advanceTimersByTimeAsync(31_000);
  expect([last().kind, last().quality.maxPixels]).toEqual(['rtc', Infinity]);
  await showsNothing(last());
  await vi.advanceTimersByTimeAsync(5000);
  expect([relay.open, last().open]).toEqual([true, false]);
  await vi.advanceTimersByTimeAsync(31_000);
  expect([last().kind, last().quality.maxPixels, last().o.banned.size]).toEqual(['rtc', 1920 * 1200, 0]);
  await shows(last());
  expect(relay.open).toBe(false);
});
it('waits longer between attempts when there is nothing to fall back to', async () => {
  session.attach(wire(false).signal, hello());
  await settle();
  for (let i = 0; i < 40; i++) {
    const link = last();
    if (link.open) {
      link.o.events.connected();
      link.frames = 1;
      hear({ t: 'trouble', gen: link.gen, why: 'no-frames' });
    }
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(links.length).toBeGreaterThan(3);
  expect(links.length).toBeLessThan(8);
  expect(session.note).toContain('no picture');
});
it('soon says that there is no direct path when only that is allowed', async () => {
  const { said, signal } = wire(true);
  session.attach(signal, hello());
  hear({ t: 'prefs', patch: { link: 'rtc' } });
  await settle();
  for (let i = 0; i < 2; i++) {
    last().o.events.failed();
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(links.map((l) => l.kind)).not.toContain('relay');
  expect(session.phase).toBe('error');
  expect(said.at(-1)).toMatchObject({ t: 'state', phase: 'error' });
});
it('blames the capture, not the device, when nothing was sent', async () => {
  session.attach(wire(true).signal, hello());
  await settle();
  last().o.events.connected();
  hear({ t: 'trouble', gen: last().gen, why: 'no-frames' });
  await vi.advanceTimersByTimeAsync(31_000);
  expect(last().kind).toBe('rtc');
  expect([...last().o.banned]).toEqual([]);
  // The old capture is still in use at that moment, so it has to be asked for by name.
  expect(forgotten).toBe(1);
});
it('keeps the picture through the relay until the direct one is on screen', async () => {
  session.attach(wire(true).signal, hello());
  await settle();
  last().o.events.failed();
  await settle();
  const relay = last();
  expect(relay.kind).toBe('relay');
  await vi.advanceTimersByTimeAsync(31_000);
  const direct = last();
  direct.o.events.connected();
  await settle();
  expect([relay.open, session.path]).toEqual([true, 'relay']);
  hear({ t: 'shown', gen: direct.gen, f: 0 });
  await settle();
  expect([relay.open, session.path, session.phase]).toEqual([false, 'direct', 'live']);
});
it('says in plain words when the app cannot find the display, and tries again', async () => {
  const { video } = host.captures;
  host.captures.video = () => Promise.reject(new DOMException('Invalid capture constraints', 'AbortError'));
  session.attach(wire(true).signal, hello());
  await settle();
  expect(session.phase).toBe('error');
  expect(session.note).toBe('The screen could not be captured. Trying again.');
  host.captures.video = video;
  await vi.advanceTimersByTimeAsync(1_500);
  expect(session.phase).not.toBe('error');
});
it('stops the old capture before starting one in a new shape', async () => {
  await live();
  hear({ t: 'screen', screen: { w: 834, h: 1194, dpr: 2 } });
  await settle();
  expect(captures.slice(0, 4)).toEqual(['start 2388x1668', 'let go', 'stop 2388x1668', 'start 1668x2388']);
});

/** Devices that copy the same display. Each is given its picture directly or through the relay. */
async function sharing(...kinds: Array<'rtc' | 'relay'>) {
  const started: Array<{ track: Track; displayId: string }> = [];
  /** How much of the old captures of the same display was still alive when each new one started. */
  const alive: number[] = [];
  let rev = 1;
  const platform = {
    ...host.platform,
    open: () => Promise.resolve({ displayId: '1', mode: 'mirror', w: 1920, h: 1080, fps: 60, rev }),
    capture: ({ displayId }: OpenScreen) => {
      alive.push(started.reduce((sum, s) => sum + (s.displayId === displayId ? s.track.alive : 0), 0));
      const track = new Track();
      started.push({ track, displayId });
      return Promise.resolve({ getVideoTracks: () => [track], getTracks: () => [track] });
    },
  } as unknown as HostPlatform;
  const shared = { ...host, platform, captures: new CapturePool(platform) };
  const sessions: DeviceSession[] = [];
  for (const [i, kind] of kinds.entries()) {
    const about = hello({ caps: { rtc: kind === 'rtc', decoders: [], touch: 5, apple: true } });
    const s = new Session(known(`${i}`), shared, about);
    s.attach(wire(true).signal, about);
    await settle();
    if (kind === 'rtc') last().o.events.connected();
    await settle();
    sessions.push(s);
  }
  expect(links.map((l) => l.kind)).toEqual(kinds);
  return {
    sessions,
    shared,
    alive,
    resize: () => {
      rev++;
    },
    seen: () => links.filter((l) => l.open).map((l) => l.reads),
  };
}
it.each([
  [
    ['rtc', 'relay'],
    [0, 1],
  ],
  [
    ['relay', 'rtc'],
    [0, 1],
  ],
  [
    ['relay', 'relay'],
    [0, 1],
  ],
  // Only the one that was turned knows of it at first.
  [['relay', 'relay'], [1]],
] as const)(
  'captures a display of another size only once nobody holds the old picture: %j, told %j',
  async (kinds, told) => {
    const { sessions, alive, resize, seen } = await sharing(...kinds);
    resize();
    for (const i of told) sessions[i]?.refresh();
    await vi.advanceTimersByTimeAsync(1000);
    expect(alive).toEqual([0, 0]);
    expect(seen()).toEqual(['live', 'live']);
    for (const s of sessions) s.end();
  },
);
it('replaces a capture that died only once nobody holds it any more', async () => {
  const { sessions, alive, seen } = await sharing('rtc', 'relay');
  sessions[0]?.receive({ t: 'trouble', gen: links[0]?.gen ?? 0, why: 'no-frames' }, null);
  await vi.advanceTimersByTimeAsync(1000);
  expect(alive).toEqual([0, 0]);
  expect(seen()).toEqual(['live', 'live']);
  for (const s of sessions) s.end();
});
it('waits for a device too that has just left the display, and leaves it its new picture', async () => {
  const { sessions, shared, alive, seen } = await sharing('relay', 'rtc');
  const screens = { 0: { displayId: '2', rev: 2 }, 1: { displayId: '1', rev: 3 } };
  shared.platform.open = ({ key }) =>
    Promise.resolve({ mode: 'mirror', w: 1920, h: 1080, fps: 60, ...screens[key as '0' | '1'] });
  sessions[0]?.refresh();
  await vi.advanceTimersByTimeAsync(50);
  sessions[1]?.refresh();
  await vi.advanceTimersByTimeAsync(1000);
  expect(alive).toEqual([0, 0, 0]);
  expect(seen()).toEqual(['live', 'live']);
  for (const s of sessions) s.end();
});
it('keeps the new picture when the display that a device has just left is captured afresh', async () => {
  const { sessions, shared, seen } = await sharing('relay');
  const before = { displayId: '1', mode: 'mirror', w: 1920, h: 1080, fps: 60, rev: 1 } as const;
  shared.platform.open = () => Promise.resolve({ ...before, displayId: '2', rev: 2 });
  const [link] = links as [FakeLink];
  const { setVideo } = link;
  link.setVideo = async (track) => {
    await setVideo(track);
    shared.captures.forget(before);
  };
  sessions[0]?.refresh();
  await vi.advanceTimersByTimeAsync(1000);
  expect(seen()).toEqual(['live']);
  sessions[0]?.end();
});

/** The relay carries the picture while a direct connection is tried, and is slow to take what it is given. */
async function between(what: 'setVideo' | 'setAudio') {
  session.attach(wire(true).signal, hello());
  await settle();
  last().o.events.failed();
  await vi.advanceTimersByTimeAsync(31_000);
  const [relay, direct] = links.slice(-2) as [FakeLink, FakeLink];
  expect([relay.kind, direct.kind]).toEqual(['relay', 'rtc']);
  let given = false;
  relay[what] = () => {
    given = true;
    return new Promise((r) => setTimeout(r, 10));
  };
  if (what === 'setVideo') hear({ t: 'screen', screen: { w: 834, h: 1194, dpr: 2 } });
  else session.setPrefs({ audio: true });
  while (!given) await vi.advanceTimersByTimeAsync(1);
  return direct;
}
it.each(['setVideo', 'setAudio'] as const)('takes a connection along that takes over during %s', async (what) => {
  const direct = await between(what);
  hear({ t: 'shown', gen: direct.gen, f: 0 });
  expect(session.path).toBe('direct');
  await vi.advanceTimersByTimeAsync(100);
  expect(session.phase).toBe('live');
  expect(direct.reads).toBe('live');
  if (what === 'setAudio') expect(direct.audio).not.toBeNull();
});
it('does not mind a connection that fails while the picture is replaced', async () => {
  const direct = await between('setVideo');
  const phases = new Set<string>();
  host.changed = () => phases.add(session.phase);
  direct.close();
  direct.o.events.failed();
  await vi.advanceTimersByTimeAsync(100);
  host.changed();
  expect([...phases]).toEqual(['live']);
});

it('sends images when the device cannot decode video through the relay', async () => {
  session.attach(wire(true).signal, hello({ caps: { rtc: false, decoders: ['avc1.42e02a'], touch: 5, apple: false } }));
  await settle();
  const decoders = () => (last().o as unknown as { decoders: string[] }).decoders;
  expect(decoders()).toEqual(['avc1.42e02a']);
  hear({ t: 'trouble', gen: last().gen, why: 'decode' });
  await vi.advanceTimersByTimeAsync(1000);
  expect(links).toHaveLength(2);
  expect(decoders()).toEqual([]);
});
it('replaces a stream whose decoder gave up, at once', async () => {
  const { link } = await live();
  hear({ t: 'trouble', gen: link.gen, why: 'decode' });
  await settle();
  expect(last()).not.toBe(link);
  expect(last().kind).toBe('rtc');
  expect([...last().o.banned]).toEqual(['video/h265']);
});
it('shows the picture through the relay while a direct path is still being looked for', async () => {
  session.attach(wire(true).signal, hello());
  await settle();
  const direct = last();
  await vi.advanceTimersByTimeAsync(1500);
  expect(links).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect([last().kind, direct.open, session.path, session.phase]).toEqual(['relay', true, 'relay', 'live']);
  // It was only slow. The better path still wins.
  direct.o.events.connected();
  hear({ t: 'shown', gen: direct.gen, f: 0 });
  await settle();
  expect([last().open, session.path]).toEqual([false, 'direct']);
});
it('takes the relay at once where no direct path was found before', async () => {
  session.attach(wire(true).signal, hello());
  await settle();
  last().o.events.failed();
  await settle();
  session.attach(wire(true).signal, hello());
  await settle();
  expect(links.slice(-2).map((l) => l.kind)).toEqual(['rtc', 'relay']);
  expect(session.phase).toBe('live');
});
it('gives a direct connection that went quiet time to come back, and then keeps it', async () => {
  for (const back of [
    (l: FakeLink) => l.o.events.connected(),
    // The computer may not have noticed anything.
    (l: FakeLink) => hear({ t: 'shown', gen: l.gen, f: 0 }),
  ]) {
    const { link } = await live();
    hear({ t: 'trouble', gen: link.gen, why: 'ice' });
    await vi.advanceTimersByTimeAsync(3000);
    const spare = last();
    expect([link.open, spare.kind]).toEqual([true, 'rtc']);
    expect(spare).not.toBe(link);
    back(link);
    await settle();
    expect([link.open, spare.open, session.phase]).toEqual([true, false, 'live']);
  }
});
it('takes the relay soon when the device hears it there but no longer directly', async () => {
  const { link } = await live();
  hear({ t: 'trouble', gen: link.gen, why: 'quiet' });
  await vi.advanceTimersByTimeAsync(1500);
  // Something new may work, for example at a new address, and the old connection may only have been slow.
  expect([link.open, last().kind, links.length]).toEqual([true, 'rtc', 2]);
  await vi.advanceTimersByTimeAsync(1000);
  expect([link.open, last().kind, session.path, session.phase]).toEqual([false, 'relay', 'relay', 'live']);
  // What it says about the old connection does not matter any more.
  hear({ t: 'trouble', gen: link.gen, why: 'quiet' });
  await settle();
  expect([links.length, session.phase]).toEqual([3, 'live']);
});
it('keeps the direct connection when the device hears it again in time', async () => {
  const { link } = await live();
  hear({ t: 'trouble', gen: link.gen, why: 'quiet' });
  await vi.advanceTimersByTimeAsync(1000);
  hear({ t: 'shown', gen: link.gen, f: 0 });
  await vi.advanceTimersByTimeAsync(5000);
  expect([link.open, session.path, session.phase, links.length]).toEqual([true, 'direct', 'live', 2]);
  // The next silence is judged by itself.
  link.o.events.wobble();
  await vi.advanceTimersByTimeAsync(3000);
  expect([link.open, last().kind]).toEqual([true, 'rtc']);
});
it('slows down with everybody else and says why', async () => {
  const { link, said } = await live();
  // This is how the limit hears of new numbers.
  hear({ t: 'stats', s: {} } as DeviceMsg);
  await settle();
  expect(measured).toBe(1);
  pace = Object.assign(pace, { limit: 14.4, choppy: true });
  session.kick();
  await settle();
  expect(link.quality.fps).toBe(14);
  expect(session.note).toContain('a lot of work');
  expect([...said, ...link.said].at(-1)).toMatchObject({ t: 'state', phase: 'live', note: session.note });
  Object.assign(pace, { limit: Number.POSITIVE_INFINITY, choppy: false });
  session.kick();
  await settle();
  expect([link.quality.fps, session.note]).toEqual([60, '']);
});
