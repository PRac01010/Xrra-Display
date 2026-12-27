import { createServer, type Server } from 'node:http';
import { type AddressInfo, createServer as createListener } from 'node:net';
import {
  DEFAULT_PREFS,
  DeviceHandshake,
  type DeviceMsg,
  fromB64,
  HostHandshake,
  type HostMsg,
  Hub,
  HubClient,
  inviteId,
  parseHandshake,
  parseHostMsg,
  type RejectReason,
  randomBytes,
  roomForKey,
  type SecureChannel,
  type SocketLike,
  toB64,
} from '@xrra/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { attachRelay, type Relay } from '../../../server/src/relay.ts';
import { HostEngine } from '../src/host/engine.ts';
import { seenHere, stageOf } from '../src/host/help.ts';
import type { HostData, HostPlatform } from '../src/host/platform.ts';
import type { DeviceSession, Signal } from '../src/host/session.ts';

let server: Server;
let relay: Relay;
let url: string;
let engine: HostEngine;
let saved: HostData;
let closed: string[];
let inputs: string[];
let stable: string | undefined;
let changed: () => void;
let grace: number;
const devices: Device[] = [];
const makeSocket = (u: string) => new WebSocket(u) as unknown as SocketLike;

async function until<T>(what: string, get: () => T, ms = 3000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 5))) {
    const v = get();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}

/** The device side of pairing without a page around it. */
class Device {
  readonly got: HostMsg[] = [];
  readonly refused: RejectReason[] = [];
  page = toB64(randomBytes(12));
  sas = '';
  private channel: SecureChannel | null = null;
  private hs: DeviceHandshake | null = null;
  readonly hub: HubClient;

  constructor(
    readonly id: string,
    psk?: Uint8Array,
  ) {
    this.hub = new HubClient({
      url,
      role: { join: '' },
      makeSocket,
      events: {
        host: (on) => on && this.shake(psk),
        message: (_f, d) => this.hear(d),
      },
    }).start();
    devices.push(this);
  }
  shake(psk?: Uint8Array): void {
    this.channel = null;
    this.hs = psk ? new DeviceHandshake('psk', inviteId(psk), psk) : new DeviceHandshake('sas');
    this.hub.send(JSON.stringify(this.hs.offer));
  }
  private hear(d: string): void {
    if (!d.startsWith('{')) {
      if (this.channel) this.got.push(parseHostMsg(this.channel.open(d)));
      return;
    }
    const m = parseHandshake(JSON.parse(d));
    if (m.h === 0) this.refused.push(m.err);
    else if (m.h === 2 && this.hs) {
      const hello: DeviceMsg = {
        ...{ t: 'hello', v: 1, id: this.id, name: 'iPad', kind: 'tablet', os: 'iPadOS', browser: 'Safari' },
        screen: { w: 1194, h: 834, dpr: 2 },
        caps: { rtc: false, decoders: [], touch: 5, apple: true },
        page: this.page,
      };
      const { channel, sas, reveal } = this.hs.finish(m, JSON.stringify(hello));
      this.channel = channel;
      this.sas = sas;
      this.hub.send(JSON.stringify(reveal));
    }
  }
  send(m: DeviceMsg): void {
    if (this.channel) this.hub.send(this.channel.seal(JSON.stringify(m)));
  }
  find<T extends HostMsg['t']>(t: T): Extract<HostMsg, { t: T }> | undefined {
    return this.got.find((m) => m.t === t) as Extract<HostMsg, { t: T }> | undefined;
  }
  welcome() {
    return until('a welcome', () => this.find('welcome'));
  }
}

beforeEach(async () => {
  closed = [];
  inputs = [];
  grace = 0.1;
  stable = undefined;
  const key = toB64(randomBytes(32));
  saved = { key, id: 'host', devices: [] };
  const hub = new Hub({ media: true, onlyDefaultRoom: true, defaultRoom: () => roomForKey(key) });
  server = createServer();
  relay = attachRelay(server, hub, {});
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/ws`;
  vi.stubGlobal('WebSocket', WebSocket);
  const platform: HostPlatform = {
    os: 'linux',
    name: 'Desk',
    caps: { extend: true, input: true, touch: false, pen: false, audio: false },
    relays: [{ id: 'lan', url, onDemand: false }],
    addresses: [],
    displays: [],
    problems: [],
    get grace() {
      return grace;
    },
    shown: true,
    load: () => Promise.resolve(saved),
    save: (d) => {
      saved = structuredClone(d);
    },
    get stable() {
      return stable;
    },
    onChange: (listener) => {
      changed = listener;
      return () => {};
    },
    open: () => Promise.resolve({ displayId: '1', mode: 'extend', w: 100, h: 100, fps: 60, rev: 1 }),
    close: (k) => {
      closed.push(k);
      return Promise.resolve();
    },
    capture: () => Promise.reject(new Error('no screen in a test')),
    input: (k, e) => inputs.push(`${k}:${e.length}`),
    release: () => {},
    fix: () => Promise.resolve(),
  };
  engine = await new HostEngine(platform).start();
  await until('the relay', () => engine.relays[0]?.state === 'ready');
});
afterEach(async () => {
  for (const d of devices.splice(0)) d.hub.stop();
  await engine.stop();
  await relay.close();
  server.closeAllConnections();
  server.close();
  vi.unstubAllGlobals();
});

const token = (): Uint8Array => {
  engine.openPairing();
  return fromB64(engine.inviteToken);
};

describe('pairing with a scanned code', () => {
  it('lets one device in, once, and gives it a secret of its own', async () => {
    const t = token();
    const a = new Device('a', t);
    const secret = (await a.welcome()).secret;
    expect(secret).toBeTruthy();
    expect(saved.devices).toMatchObject([{ id: 'a', name: 'iPad', secrets: [secret] }]);
    const b = new Device('b', t);
    await until('a refusal', () => b.refused.length);
    expect(b.refused).toEqual(['expired']);
    expect(saved.devices).toHaveLength(1);
    expect(engine.inviteToken).not.toBe(toB64(t));
  });
  it('gives the second iPad another name and colour', async () => {
    await new Device('a', token()).welcome();
    await new Device('b', token()).welcome();
    expect(saved.devices.map((d) => [d.name, d.tint])).toEqual([
      ['iPad', 0],
      ['iPad 2', 1],
    ]);
  });
  it('knows a returning device by its secret, also with pairing closed', async () => {
    const a = new Device('a', token());
    const { secret = '' } = await a.welcome();
    engine.closePairing();
    a.hub.stop();
    const again = new Device('whatever it claims', fromB64(secret));
    expect((await again.welcome()).secret).toBeUndefined();
    expect(saved.devices.map((d) => d.id)).toEqual(['a']);
  });
  it('refuses a made-up secret', async () => {
    const x = new Device('x', randomBytes(32));
    await until('a refusal', () => x.refused.length);
    expect(x.refused).toEqual(['unknown-device']);
  });
  it('refuses the code once the panel is closed', async () => {
    const t = token();
    engine.closePairing();
    const x = new Device('x', t);
    await until('a refusal', () => x.refused.length);
    expect(engine.sessions.size).toBe(0);
  });
});

describe('how far a device has come', () => {
  const stage = () => stageOf(engine).is;
  it('follows one from connecting to being let in and leaving', async () => {
    const before = new Device('early', randomBytes(32));
    await until('a refusal', () => before.refused.length);
    await new Promise((r) => setTimeout(r, 5));
    const t = token();
    // Whoever came before the code went up does not count.
    expect(stage()).toBe('waiting');
    const silent = new HubClient({ url, role: { join: '' }, makeSocket, events: {} }).start();
    await until('a caller', () => stage() === 'connected');
    silent.stop();
    await until('nobody', () => stage() === 'waiting');
    await new Device('b', t).welcome();
    expect(stage()).toBe('paired');
    expect(stageOf(engine).session?.device.id).toBe('b');
    engine.disconnect('b');
    await until('an end', () => stage() === 'next');
  });
  it('remembers why the last one was turned away, until another gets in', async () => {
    const t = token();
    const x = new Device('x', randomBytes(32));
    await until('a refusal', () => x.refused.length);
    expect(stage()).toBe('removed');
    x.hub.stop();
    await until('it to leave', () => engine.callers.length === 0);
    expect(stage()).toBe('removed');
    await new Device('a', t).welcome();
    expect(stage()).toBe('paired');
    engine.disconnect('a');
    await until('an end', () => stage() === 'next');
  });
  it('is still known after a look at the connection, but not when the code goes up anew', async () => {
    token();
    const since = engine.pairingSince;
    const x = new Device('x', randomBytes(32));
    await until('a refusal', () => x.refused.length);
    x.hub.stop();
    engine.closePairing();
    await new Promise((r) => setTimeout(r, 5));
    engine.openPairing(since);
    expect(stage()).toBe('removed');
    engine.closePairing();
    engine.openPairing();
    expect(stage()).toBe('waiting');
  });
  it('does not take a device with an old code for one that was removed', async () => {
    const old = token();
    engine.closePairing();
    token();
    const x = new Device('x', old);
    await until('a refusal', () => x.refused.length);
    expect(x.refused).toEqual(['expired']);
    expect(stage()).toBe('connected');
  });
  it('tells a question that nobody answered from Deny', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    engine.openPairing();
    const a = new Device('a');
    await until('a question', () => engine.approval);
    const timeout = timers.mock.calls.find(([, ms]) => ms === 120_000)?.[0] as () => void;
    timers.mockRestore();
    timeout();
    await until('a refusal', () => a.refused.length);
    expect([a.refused, stage()]).toEqual([['denied'], 'unanswered']);
    a.shake();
    (await until('a question', () => engine.approval)).deny();
    await until('a refusal', () => a.refused.length === 2);
    expect(stage()).toBe('denied');
  });
  it('tells the app where a new device came in, and not where a known one came back', async () => {
    const told: string[] = [];
    engine.platform.newcomer = (peer) => told.push(peer);
    engine.platform.settle = () => told.push('settle');
    const a = new Device('a', token());
    const { secret = '' } = await a.welcome();
    expect(told).toHaveLength(1);
    a.hub.stop();
    await new Device('a', fromB64(secret)).welcome();
    expect(told).toHaveLength(1);
    const b = new Device('b');
    (await until('a question', () => engine.approval)).allow();
    await b.welcome();
    expect(told).toHaveLength(2);
    engine.closePairing();
    engine.closePairing();
    expect(told.slice(2)).toEqual(['settle']);
  });
  it('is told in the report without names or secrets', async () => {
    const { secret } = await new Device('a', token()).welcome();
    engine.rename('a', "Philippa's tablet");
    const text = JSON.stringify(seenHere(engine));
    expect(text).toContain('"os":"iPadOS"');
    for (const private_ of ['Philippa', secret as string, engine.inviteToken, saved.key])
      expect(text).not.toContain(private_);
  });
});

describe('pairing by comparing digits', () => {
  it('needs an open panel', async () => {
    const x = new Device('x');
    await until('a refusal', () => x.refused.length);
    expect(x.refused).toEqual(['pairing-closed']);
  });
  it('shows the same digits on both sides and waits for Allow', async () => {
    engine.openPairing();
    const a = new Device('a');
    const approval = await until('a question', () => engine.approval);
    await until('pending', () => a.find('pending'));
    expect(approval.digits).toBe(a.sas);
    expect(engine.sessions.size).toBe(0);
    a.send({ t: 'input', e: [{ k: 'u', n: 1 }] });
    const b = new Device('b');
    await until('a refusal', () => b.refused.length);
    expect(b.refused).toEqual(['busy']);
    expect(inputs).toEqual([]);
    approval.allow();
    await a.welcome();
    expect(engine.approval).toBeNull();
  });
  it('turns the device away on Deny, and forgets the question when it leaves', async () => {
    engine.openPairing();
    const a = new Device('a');
    (await until('a question', () => engine.approval)).deny();
    await until('a refusal', () => a.refused.length);
    expect(a.refused).toEqual(['denied']);
    expect(saved.devices).toEqual([]);
    const b = new Device('b');
    await until('a question', () => engine.approval);
    b.hub.stop();
    await until('no question', () => !engine.approval);
  });
});

describe('sessions', () => {
  it('sets the same device up in a second place with a ticket', async () => {
    const a = new Device('a', token());
    await a.welcome();
    a.send({ t: 'ticket' });
    const { token: ticket } = await until('a ticket', () => a.find('ticket'));
    const home = new Device('home screen copy', fromB64(ticket));
    expect((await home.welcome()).secret).toBeTruthy();
    expect(saved.devices).toHaveLength(1);
    expect(saved.devices[0]?.secrets).toHaveLength(2);
    // The newest page wins.
    await until('a goodbye', () => a.find('bye'));
    expect(a.find('bye')?.why).toBe('elsewhere');
    expect(engine.sessions.size).toBe(1);
  });
  it('keeps the monitor for a while after the device vanished, then takes it down', async () => {
    grace = 0.3;
    const a = new Device('a', token());
    const { secret = '' } = await a.welcome();
    await until('a session', () => engine.sessions.get('a'));
    a.hub.stop();
    await until('away', () => engine.sessions.get('a')?.phase === 'away');
    const back = new Device('a', fromB64(secret));
    await back.welcome();
    await new Promise((r) => setTimeout(r, 400));
    expect(closed).toEqual([]);
    back.hub.stop();
    await until('the end', () => closed.length);
    expect(closed).toEqual(['a']);
    expect(engine.sessions.size).toBe(0);
  });
  it('ends at once when the device says goodbye', async () => {
    grace = 60;
    const a = new Device('a', token());
    await a.welcome();
    a.send({ t: 'bye' });
    await until('the end', () => closed.length);
  });
  it('passes input on only from paired devices, and settings both ways', async () => {
    const a = new Device('a', token());
    await a.welcome();
    a.send({ t: 'input', e: [{ k: 'm', n: 1, x: 0, y: 0, b: 0 }] });
    await until('input', () => inputs.length);
    expect(inputs).toEqual(['a:1']);
    a.send({ t: 'prefs', patch: { quality: 'data-saver' } });
    await until('saved settings', () => saved.devices[0]?.prefs.quality === 'data-saver');
    engine.setPrefs('a', { audio: true });
    await until('settings on the device', () => a.got.some((m) => m.t === 'prefs' && m.prefs.audio));
  });
  it('forgets a removed device completely', async () => {
    const a = new Device('a', token());
    const { secret = '' } = await a.welcome();
    a.send({ t: 'ticket' });
    const { token: ticket } = await until('a ticket', () => a.find('ticket'));
    engine.remove('a');
    await until('a goodbye', () => a.find('bye'));
    expect(a.find('bye')?.why).toBe('removed');
    for (const key of [secret, ticket]) {
      const x = new Device('a', fromB64(key));
      await until('a refusal', () => x.refused.length);
    }
    expect(saved.devices).toEqual([]);
  });
});

describe('the key for the Home Screen', () => {
  async function paired(): Promise<{ a: Device; key: Uint8Array }> {
    const a = new Device('a', token());
    await a.welcome();
    a.send({ t: 'ticket' });
    return { a, key: fromB64((await until('a ticket', () => a.find('ticket'))).token) };
  }
  async function restart(closed = () => {}): Promise<void> {
    await engine.stop();
    saved = JSON.parse(JSON.stringify(saved));
    closed();
    engine = await new HostEngine(engine.platform).start();
    await until('the relay', () => engine.relays[0]?.state === 'ready');
  }
  async function answer(key: Uint8Array): Promise<RejectReason | undefined> {
    const x = new Device('x', key);
    await until('an answer', () => x.refused.length || x.find('welcome'));
    return x.refused[0];
  }
  it('works after a restart too, but only once', async () => {
    const { key } = await paired();
    await restart();
    const home = new Device('home screen copy', key);
    expect((await home.welcome()).secret).toBeTruthy();
    expect(saved.devices.map((d) => [d.id, d.secrets.length])).toEqual([['a', 2]]);
    expect(await answer(key)).toBe('expired');
    await restart();
    expect(await answer(key)).toBe('unknown-device');
  });
  it('runs out after a week, and does not stay in the file', async () => {
    const { key } = await paired();
    const day = 24 * 3600_000;
    const left = (saved.tickets?.[0]?.expires ?? 0) - Date.now();
    expect([left > 6.9 * day, left <= 7 * day]).toEqual([true, true]);
    await restart(() => {
      for (const t of saved.tickets ?? []) t.expires -= 7 * day;
    });
    expect(await answer(key)).toBe('expired');
    engine.rename('a', 'Kitchen');
    expect(saved.tickets).toEqual([]);
  });
  it('goes with the device when that is removed', async () => {
    const { key } = await paired();
    expect(saved.tickets).toHaveLength(1);
    engine.remove('a');
    expect(saved.tickets).toEqual([]);
    await restart();
    expect(await answer(key)).toBe('unknown-device');
    expect(saved.devices).toEqual([]);
  });
  it('is the only one-time key that is kept', async () => {
    await paired();
    const code = engine.inviteToken;
    engine.rename('a', 'Kitchen');
    expect(saved.tickets).toMatchObject([{ device: 'a' }]);
    expect(JSON.stringify(saved)).not.toContain(code);
  });
});

it('sends no pictures through a relay on the internet, even if that offers to carry them', async () => {
  const carries = async (os: HostPlatform['os'], id: 'lan' | 'web') => {
    Object.assign(engine.platform, { os, relays: [{ id, url: `${url}?${id}`, onDemand: false }] });
    engine.changed();
    await until('the relay', () => engine.relays[0]?.config.id === id && engine.relays[0].state === 'ready');
    const name = `${os} ${id}`;
    await new Device(name, token()).welcome();
    return (engine.sessions.get(name) as unknown as { signal: Signal }).signal.media;
  };
  expect(await carries('linux', 'lan')).toBe(true);
  expect(await carries('linux', 'web')).toBe(false);
  // The page of a browser host comes from the same place as its relay, so there is nobody to keep out.
  expect(await carries('browser', 'web')).toBe(true);
});

it('stays final when a device is removed', async () => {
  const a = new Device('a', token());
  await a.welcome();
  // Asks for a new way in at the very moment it is sent away.
  const session = engine.sessions.get('a');
  engine.remove('a');
  session?.receive({ t: 'ticket' }, null);
  await until('a goodbye', () => a.find('bye'));
  expect(a.find('ticket')).toBeUndefined();
});
it('refuses a device that was removed while it was introducing itself', async () => {
  const a = new Device('a', token());
  const { secret = '' } = await a.welcome();
  const lookup = engine.lookup.bind(engine);
  engine.lookup = (offer) => {
    const found = lookup(offer);
    engine.remove('a');
    return found;
  };
  const back = new Device('a', fromB64(secret));
  await until('a refusal', () => back.refused.length);
  expect(back.refused).toEqual(['unknown-device']);
  expect(saved.devices).toEqual([]);
});
it('lets nobody search for matching digits', () => {
  engine.openPairing();
  const ask = () => engine.lookup({ h: 1, v: 1, mode: 'sas', pid: '', commit: '' });
  const answers = Array.from({ length: 100 }, ask).filter((r) => 'psk' in r);
  expect(answers.length).toBeLessThan(7);
});

describe('the page on the device', () => {
  const store = new Map<string, string>();
  let screen = { w: 1194, h: 834, dpr: 2 };

  interface Page {
    token?: Uint8Array;
    room?: string;
    /** Where the n-th connection ends up. */
    route?: (n: number, url: string) => string;
    wrap?: (socket: SocketLike) => SocketLike;
    early?: (client: { setVisible(on: boolean): void }) => void;
  }
  async function open(o: Page = {}) {
    let dials = 0;
    vi.resetModules();
    vi.stubGlobal('window', {});
    const canvas = () => ({ getContext: () => ({ drawImage() {} }), remove() {} });
    vi.stubGlobal('document', { hidden: false, createElement: canvas });
    vi.stubGlobal('HTMLVideoElement', class {});
    vi.stubGlobal('location', new URL('http://192.168.1.4:7575/'));
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    });
    vi.stubGlobal(
      'WebSocket',
      Object.assign(
        function socket(u: string) {
          const to = o.route?.(dials++, u) ?? u;
          return o.wrap ? o.wrap(makeSocket(to)) : makeSocket(to);
        },
        { OPEN: 1 },
      ),
    );
    const { DeviceClient } = await import('../src/device/client.ts');
    const { Memory } = await import('../src/device/env.ts');
    const memory = new Memory();
    const client = new DeviceClient({
      ...{ url, room: o.room ?? '', token: o.token ?? null, memory, screen: () => screen },
      stage: { appendChild() {} } as unknown as HTMLElement,
    });
    o.early?.(client);
    await client.start();
    pages.push(client);
    return { client, memory };
  }
  const pages: Array<{ leave(): void }> = [];
  beforeEach(() => {
    store.clear();
    screen = { w: 1194, h: 834, dpr: 2 };
  });
  afterEach(async () => {
    for (const p of pages.splice(0)) p.leave();
    await new Promise((r) => setTimeout(r, 90));
  });
  const size = () => [...engine.sessions.values()][0]?.size;

  it('finds a computer that has another address now, by its name', async () => {
    let moved = false;
    const asked: string[] = [];
    const sockets: SocketLike[] = [];
    const { client } = await open({
      token: token(),
      route: (_, u) => {
        asked.push(new URL(u).host);
        // Nothing listens there.
        return u === url && moved ? 'ws://127.0.0.1:9/' : url;
      },
      wrap: (s) => {
        sockets.push(s);
        return s;
      },
    });
    await until('the computer', () => client.state.hostName === 'Desk');
    client.state.stable = 'desk.local:7575';
    moved = true;
    sockets[0]?.close();
    await until('the loss', () => client.state.stage === 'offline');
    await until('the computer again', () => client.state.stage !== 'offline');
    expect(asked.slice(1)).toEqual([new URL(url).host, 'desk.local:7575']);
  });
  it('learns the name also when the computer got it only after the page connected', async () => {
    const { client } = await open({ token: token() });
    await until('the computer', () => client.state.hostName === 'Desk');
    expect(client.state.stable).toBe('');
    stable = 'desk.local:7575';
    changed();
    await until('the name', () => client.state.stable === 'desk.local:7575');
  });
  it('is not held up by a name that nobody answers for', async () => {
    // On some networks looking up a name neither works nor fails. Here time passes ten times as fast.
    const silent = createListener(() => {});
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    const nowhere = `ws://127.0.0.1:${(silent.address() as AddressInfo).port}/`;
    let restarting = false;
    let asked = 0;
    const sockets: SocketLike[] = [];
    const { client } = await open({
      token: token(),
      route: (_, u) => {
        if (u !== url) asked++;
        return u !== url ? nowhere : restarting ? 'ws://127.0.0.1:9/' : url;
      },
      wrap: (s) => {
        // This library complains when it is told to give up. Browsers do not.
        (s as unknown as WebSocket).on('error', () => {});
        sockets.push(s);
        return s;
      },
    });
    await until('the computer', () => client.state.hostName === 'Desk');
    client.state.stable = 'desk.local:7575';
    const real = setTimeout;
    vi.stubGlobal('setTimeout', (f: () => void, ms: number) => real(f, ms / 10));
    try {
      restarting = true;
      sockets[0]?.close();
      await until('the loss', () => client.state.stage === 'offline');
      await new Promise((r) => real(r, 200));
      restarting = false;
      await until('the computer again', () => client.state.stage !== 'offline', 1000);
      expect(asked).toBeGreaterThan(0);
    } finally {
      vi.stubGlobal('setTimeout', real);
      silent.close();
    }
  });

  it('pairs, and comes back without a code', async () => {
    const { client } = await open({ token: token() });
    await until('the computer', () => client.state.hostName === 'Desk');
    engine.closePairing();
    client.leave();
    const again = await open();
    await until('the computer', () => again.client.state.hostName === 'Desk');
    expect(saved.devices).toHaveLength(1);
  });
  it('reports a rotation that happened while someone walked over to press Allow', async () => {
    engine.openPairing();
    const { client } = await open();
    await until('digits', () => client.state.stage === 'digits');
    screen = { w: 834, h: 1194, dpr: 2 };
    client.resized();
    (await until('a question', () => engine.approval)).allow();
    await until('the new size', () => size()?.h === 1194);
  });
  it('keeps its pairing when someone in between claims the computer does not know it', async () => {
    const first = await open({ token: token() });
    await until('the computer', () => first.client.state.hostName === 'Desk');
    engine.closePairing();
    first.client.leave();
    let forged = 0;
    const { client } = await open({
      wrap: (s) => {
        const { send } = s;
        s.send = (d) => {
          if (typeof d === 'string' && d.includes('commit')) {
            forged++;
            const [d0, from] = [JSON.stringify({ h: 0, err: 'unknown-device' }), 'host'];
            setTimeout(() => s.onmessage?.({ data: JSON.stringify({ t: 'msg', from, d: d0 }) } as never));
          } else send.call(s, d);
        };
        return s;
      },
    });
    // It must not go on to a pairing that needs no secret either.
    await until('the end', () => client.state.ended);
    expect([client.state.ended, forged]).toEqual(['removed', 1]);
    expect([...store.values()].join()).toContain('"secret"');
    const again = await open();
    await until('the computer', () => again.client.state.hostName === 'Desk');
  });
  it('does not introduce itself before it knows what it can do', async () => {
    let sockets = 0;
    const wrap = (s: SocketLike) => {
      sockets++;
      return s;
    };
    const early = (c: { setVisible(on: boolean): void }) => {
      c.setVisible(true);
      expect(sockets).toBe(0);
    };
    await open({ token: token(), early, wrap });
    expect(sockets).toBe(1);
  });
  it('says so when no more pictures will come through the relay', async () => {
    const { client } = await open({ token: token() });
    await until('the computer', () => client.state.hostName === 'Desk');
    const inside = client as unknown as { receive(m: HostMsg): void; promote(gen: number): void };
    inside.receive({ t: 'relay', gen: 900, codec: 'image', w: 4, h: 4 });
    (client.picture as unknown as { draw(s: unknown, w: number, h: number): void }).draw({}, 4, 4);
    expect(client.state.stage).toBe('live');
    inside.receive({ t: 'state', phase: 'connecting' });
    expect(client.state.stage).toBe('reconnecting');
    inside.receive({ t: 'state', phase: 'live' });
    expect(client.state.stage).toBe('live');
    // The last message of a connection must not cover the end.
    client.leave();
    const { stage } = client.state;
    inside.receive({ t: 'state', phase: 'connecting' });
    inside.promote(900);
    expect(client.state.stage).toBe(stage);
  });
  it('says that the picture is stuck, gets the relay ready, and lets it go again afterwards', async () => {
    const { client } = await open({ token: token() });
    await until('the computer', () => client.state.hostName === 'Desk');
    const said: unknown[] = [];
    const inside = client as unknown as {
      current: unknown;
      hub: HubClient | null;
      events(gen: number): { first(): void; quiet(): void };
      receive(m: HostMsg): void;
    };
    inside.current = { kind: 'rtc', gen: 900, el: {}, send: (m: unknown) => said.push(m), close() {} };
    const on = inside.events(900);
    on.first();
    expect(client.state.stage).toBe('live');
    const poke = vi.spyOn(inside.hub as HubClient, 'poke');
    on.quiet();
    expect([client.state.stage, poke.mock.calls.length]).toEqual(['reconnecting', 1]);
    // Said through the relay while the direct connection is still silent.
    inside.receive({ t: 'state', phase: 'live' });
    expect(client.state.stage).toBe('reconnecting');
    const timers = vi.spyOn(globalThis, 'setTimeout');
    on.first();
    expect(client.state.stage).toBe('live');
    expect(said.at(-1)).toEqual({ t: 'shown', gen: 900, f: 0 });
    expect(timers.mock.calls.some(([, ms]) => ms === 30_000)).toBe(true);
    timers.mockRestore();
  });
  it('tells the computer when only the direct way is blocked, and when it is not any more', async () => {
    const { client } = await open({ token: token() });
    await until('the computer', () => client.state.hostName === 'Desk');
    const inside = client as unknown as { current: unknown; events(gen: number): { first(): void; quiet(): void } };
    // It swallows everything, as connections do before anyone has noticed that they are dead.
    inside.current = {
      kind: 'rtc',
      gen: 900,
      el: {},
      send: () => true,
      close() {},
      stats: () => Promise.resolve(null),
    };
    const heard: unknown[] = [];
    const session = [...engine.sessions.values()][0] as DeviceSession;
    const { receive } = session;
    session.receive = (m, from) => {
      if (m.t === 'trouble' || m.t === 'shown') heard.push(m);
      receive.call(session, m, from);
    };
    const on = inside.events(900);
    on.first();
    on.quiet();
    await until('the complaint', () => heard.length > 0);
    expect(heard).toEqual([{ t: 'trouble', gen: 900, why: 'quiet' }]);
    on.first();
    await until('the all-clear', () => heard.length > 1);
    expect(heard[1]).toEqual({ t: 'shown', gen: 900, f: 0 });
    on.first();
    await new Promise((r) => setTimeout(r, 50));
    expect(heard).toHaveLength(2);
  });
  it('tells the computer what is changed while the picture is stuck', async () => {
    const { client } = await open({ token: token() });
    await until('the computer', () => client.state.hostName === 'Desk');
    const swallowed: string[] = [];
    const inside = client as unknown as {
      current: unknown;
      hub: HubClient | null;
      events(gen: number): { first(): void; quiet(): void; lost(why: string): void };
    };
    const send = (m: DeviceMsg) => swallowed.push(m.t) > 0;
    inside.current = { kind: 'rtc', gen: 900, el: {}, send, close() {}, stats: () => Promise.resolve(null) };
    const on = inside.events(900);
    on.first();
    on.quiet();
    client.setPrefs({ link: 'relay' });
    screen = { w: 834, h: 1194, dpr: 2 };
    client.resized();
    await until('the change', () => saved.devices[0]?.prefs.link === 'relay');
    await until('the turn', () => size()?.w === 834);
    // If the old way recovers, it delivers what it kept: maybe an earlier choice or turn, so it needs these too.
    expect(swallowed.slice(-2)).toEqual(['prefs', 'screen']);
    // Also when it has been given up already.
    on.lost('ice');
    client.setPrefs({ link: 'auto' });
    expect(swallowed.at(-1)).toBe('prefs');
    on.first();
    on.quiet();
    // And maybe the press of a key, so its release must not go ahead through the relay.
    client.input([{ k: 'k', n: 1, c: 'ControlLeft', d: false }], false);
    expect(swallowed.at(-1)).toBe('input');
    expect(inputs).toEqual([]);
    // Without a relay the old way is still the best there is.
    inside.hub?.stop();
    swallowed.length = 0;
    client.setPrefs({ size: 'larger' });
    expect(swallowed).toEqual(['prefs']);
  });
  it('answers an offer the way it came, not through a connection whose other end is gone', async () => {
    const { client } = await open({ token: token() });
    await until('the computer', () => client.state.hostName === 'Desk');
    const old: DeviceMsg[] = [];
    const inside = client as unknown as {
      current: unknown;
      healthy: boolean;
      events(gen: number, relayed: boolean): { signal(m: DeviceMsg): void };
    };
    inside.current = { kind: 'rtc', gen: 1, send: (m: DeviceMsg) => old.push(m), close() {} };
    inside.healthy = true;
    const heard = vi.spyOn([...engine.sessions.values()][0] as DeviceSession, 'receive');
    inside.events(2, true).signal({ t: 'answer', gen: 2, sdp: 'x' });
    await until('the answer', () => heard.mock.calls.length);
    expect([heard.mock.calls[0]?.[0], old]).toEqual([{ t: 'answer', gen: 2, sdp: 'x' }, []]);
    inside.events(3, false).signal({ t: 'answer', gen: 3, sdp: 'x' });
    expect(old).toHaveLength(1);
  });
  it('believes no welcome before the digits', async () => {
    // Someone who controls the relay plays a computer that skips the question.
    await engine.stop();
    let shake: HostHandshake;
    let sent = false;
    const fake: HubClient = new HubClient({
      ...{ url, makeSocket, role: { host: { key: saved.key } } },
      events: {
        message: (from, d) => {
          const m = parseHandshake(JSON.parse(d));
          if (m.h === 1) {
            shake = new HostHandshake(m, new Uint8Array(32));
            fake.send(JSON.stringify(shake.reply), from);
          } else if (m.h === 3) {
            const caps = { extend: true, input: true, touch: false, pen: false, audio: false };
            const host = { id: 'x', name: 'Not your computer', os: 'linux' };
            const welcome = { t: 'welcome', v: 1, host, caps, prefs: DEFAULT_PREFS, displays: [], tint: 0 };
            fake.send(shake.finish(m).channel.seal(JSON.stringify(welcome)), from);
            sent = true;
          }
        },
      },
    }).start();
    try {
      const { client } = await open();
      await until('the fake welcome', () => sent);
      await new Promise((r) => setTimeout(r, 50));
      expect(client.state.hostName).toBe('');
    } finally {
      fake.stop();
    }
  });
  it('finds its computer again under a new code', async () => {
    // Codes change with every start of the app. The page remembers where the code led.
    const joins: string[] = [];
    const { client } = await open({
      token: token(),
      wrap: (s) => {
        const { send } = s;
        s.send = (d) => {
          if (typeof d === 'string' && d.includes('"join"')) joins.push(JSON.parse(d).room);
          send.call(s, d);
        };
        return s;
      },
    });
    await until('the computer', () => client.state.hostName === 'Desk');
    // What parking the relay does.
    const page = client as unknown as { hub: HubClient | null; unpark(): void };
    page.hub?.stop();
    page.hub = null;
    page.unpark();
    await until('a second visit', () => joins.length > 1);
    expect(joins).toEqual(['', roomForKey(saved.key)]);
  });
  it('finds a computer that is on another copy of a hosted relay', async () => {
    const other = createServer();
    const copy = attachRelay(other, new Hub(), {});
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    const lost = `ws://127.0.0.1:${(other.address() as AddressInfo).port}/api/ws`;
    const real = setTimeout;
    vi.stubGlobal('setTimeout', (f: () => void, ms: number) => real(f, ms / 100));
    try {
      const at: number[] = [];
      const route = () => (at.push(Date.now()) < 10 ? lost : url);
      const { client } = await open({ token: token(), room: roomForKey(saved.key), route });
      await until('the first look', () => client.state.stage === 'offline');
      await until('the computer', () => client.state.hostName === 'Desk', 8000);
      // Less and less often, up to a limit.
      const gaps = at.slice(1).map((t, i) => t - (at[i] ?? 0));
      expect(gaps).toHaveLength(9);
      expect(gaps[0]).toBeLessThan(200);
      expect(gaps[7]).toBeGreaterThan(550);
      expect(gaps[8]).toBeLessThan(800);
    } finally {
      vi.stubGlobal('setTimeout', real);
      await copy.close();
      other.closeAllConnections();
      other.close();
    }
  }, 10_000);
  it('gets in through a relay that is slower than its patience', async () => {
    // Only the first answer is late. It must not be taken for the answer to the second question.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true, advanceTimeDelta: 20 });
    try {
      let late: (() => void) | null = null;
      const { client } = await open({
        token: token(),
        wrap: (s) => {
          const real = s as unknown as { on(ev: string, l: (d: Buffer, binary: boolean) => void): void };
          let first = true;
          let onmessage: ((e: never) => unknown) | null = null;
          real.on('message', (data) => {
            const pass = () => onmessage?.({ data: String(data) } as never);
            if (first && String(data).includes('h\\":2')) {
              first = false;
              late = pass;
            } else pass();
          });
          return new Proxy(s, {
            get: (t, k) => {
              const v = Reflect.get(t, k);
              return typeof v === 'function' ? v.bind(t) : v;
            },
            set: (t, k, v) => {
              if (k === 'onmessage') onmessage = v;
              else Reflect.set(t, k, v);
              return true;
            },
          });
        },
      });
      await vi.waitFor(() => expect(late).not.toBeNull(), 3000);
      // The page asks again after six seconds, and just then the first answer arrives.
      await vi.advanceTimersByTimeAsync(6050);
      (late as (() => void) | null)?.();
      await vi.waitFor(() => expect(client.state.hostName).toBe('Desk'), 3000);
      expect(client.state.stage).not.toBe('ended');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('sharing the processor', () => {
  let now: number;
  /** Half of the processor makes 30 pictures a second for two of these, however many cores it has. */
  const busy = (hardware?: boolean, phase = 'live') => {
    const encodeMs = (1000 * (navigator.hardwareConcurrency || 4)) / 2 / 2 / 30;
    const kick = vi.fn();
    const session = { phase, wantedFps: 60, sendStats: { fps: 60, encodeMs, hardware }, kick };
    engine.sessions.set(`busy ${engine.sessions.size}`, session as unknown as DeviceSession);
    return kick;
  };
  const look = () => {
    now += 1000;
    return engine.measured();
  };
  beforeEach(() => {
    now = performance.now();
    vi.spyOn(performance, 'now').mockImplementation(() => now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    engine.sessions.clear();
  });
  it('slows down everybody it encodes for, and has them take note', async () => {
    // Nobody knows what encodes for the second one.
    const kicks = [busy(false), busy(), busy(true)];
    await look();
    expect(engine.pace.limit).toBeCloseTo(30);
    expect(kicks.map((k) => k.mock.calls.length)).toEqual([1, 1, 1]);
    // The next device says something in the same second. Nothing new can be known yet.
    engine.sessions.clear();
    await engine.measured();
    expect(engine.pace.limit).toBeCloseTo(30);
    await look();
    expect(engine.pace.limit).toBe(Number.POSITIVE_INFINITY);
  });
  it('leaves out devices for which the graphics chip encodes, and those that show nothing right now', async () => {
    const kicks = [busy(false), busy(true), busy(true), busy(false, 'paused')];
    await look();
    expect(engine.pace.limit).toBe(Number.POSITIVE_INFINITY);
    expect(kicks.map((k) => k.mock.calls.length)).toEqual([0, 0, 0, 0]);
  });
  it('goes by the processor time where the platform knows it', async () => {
    engine.platform.worked = () => Promise.resolve(5);
    busy();
    busy();
    await look();
    expect(engine.pace.limit).toBeCloseTo(30);
    // All that time and no work: the encoders were only waiting for others.
    await look();
    expect(engine.pace.limit).toBeGreaterThan(40);
  });
});

it('replaces the code on screen before it runs out', async () => {
  vi.useFakeTimers();
  try {
    engine.openPairing();
    const first = engine.inviteToken;
    let seen = first;
    engine.subscribe(() => {
      seen = engine.inviteToken;
    });
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(seen).toBe(first);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(seen).not.toBe(first);
    // Someone who scanned the old one in its last second still gets in.
    expect(engine.lookup({ h: 1, v: 1, mode: 'psk', pid: inviteId(fromB64(first)), commit: '' })).toHaveProperty('psk');
    engine.closePairing();
    for (const t of [first, seen])
      expect(engine.lookup({ h: 1, v: 1, mode: 'psk', pid: inviteId(fromB64(t)), commit: '' })).toHaveProperty(
        'reject',
      );
  } finally {
    vi.useRealTimers();
  }
});
