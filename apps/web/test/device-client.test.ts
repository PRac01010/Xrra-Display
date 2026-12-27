import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DEFAULT_PREFS,
  fromB64,
  HostHandshake,
  type HostMsg,
  Hub,
  HubClient,
  inviteId,
  parseHandshake,
  type RejectReason,
  randomBytes,
  roomForKey,
  type SocketLike,
  toB64,
} from '@xrra/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { attachRelay } from '../../../server/src/relay.ts';
import type { DeviceClient } from '../src/device/client.ts';

const NOWHERE = 'ws://127.0.0.1:9/';
const HERE = '192.168.1.4:7575';
const NAME = 'desk.local:7575';
const real = setTimeout;
const pause = (ms: number) => new Promise((r) => real(r, ms));

/** Says what it waited for in vain. */
async function until<T>(what: string, get: () => T, ms = 4000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ; await pause(5)) {
    const v = get();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}

/** A computer with a relay of its own. Whoever has the key has the room. Only secrets prove more than that. */
class Computer {
  /** What devices sent to get in. */
  readonly tries: string[] = [];
  readonly secrets: string[] = [];
  refuses: RejectReason | null = null;
  answers = true;
  url = '';
  private readonly stops: Array<() => unknown> = [];

  constructor(
    readonly name: string,
    readonly key = toB64(randomBytes(32)),
  ) {}
  get room(): string {
    return roomForKey(this.key);
  }
  token(): Uint8Array {
    const t = randomBytes(32);
    this.secrets.push(toB64(t));
    return t;
  }
  async start(): Promise<this> {
    const server = createServer();
    const hub = new Hub({ media: true, onlyDefaultRoom: true, defaultRoom: () => this.room });
    const relay = attachRelay(server, hub, {});
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    this.url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/ws`;
    let shake: HostHandshake;
    let digits = false;
    const host: HubClient = new HubClient({
      url: this.url,
      makeSocket: (u) => new WebSocket(u) as unknown as SocketLike,
      role: { host: { key: this.key } },
      events: {
        message: (from, d) => {
          if (!d.startsWith('{')) return;
          const m = parseHandshake(JSON.parse(d));
          const say = (reply: unknown) => host.send(JSON.stringify(reply), from);
          if (m.h === 1) {
            this.tries.push(m.mode);
            if (!this.answers) return;
            const secret = this.secrets.find((s) => inviteId(fromB64(s)) === m.pid);
            digits = m.mode === 'sas';
            const err = this.refuses ?? (digits || secret ? null : 'unknown-device');
            if (err) return say({ h: 0, err });
            shake = new HostHandshake(m, secret ? fromB64(secret) : undefined);
            say(shake.reply);
          } else if (m.h === 3) {
            const { channel } = shake.finish(m);
            // Whoever asks is let in, without anybody pressing Allow.
            for (const w of [...(digits ? [{ t: 'pending' } as const] : []), this.welcome()])
              host.send(channel.seal(JSON.stringify(w)), from);
          }
        },
      },
    }).start();
    this.stops.push(
      () => host.stop(),
      () => relay.close(),
      () => server.closeAllConnections(),
      () => server.close(),
    );
    running.push(this);
    await until('the relay', () => host.isReady);
    return this;
  }
  private welcome(): HostMsg {
    const caps = { extend: true, input: true, touch: false, pen: false, audio: false };
    const host = { id: this.name, name: this.name, os: 'linux' as const };
    const secret = toB64(this.token());
    return { t: 'welcome', v: 1, host, secret, caps, prefs: DEFAULT_PREFS, displays: [], tint: 0, stable: NAME };
  }
  async stop(): Promise<void> {
    for (const stop of this.stops.splice(0)) await stop();
  }
}

const running: Computer[] = [];
const pages: DeviceClient[] = [];
const store = new Map<string, string>();
/** Who is reached at the address the page came from, and who by the name of the computer. */
const at: Record<string, Computer | null> = {};
let dials: string[] = [];

async function open(o: { token?: Uint8Array; room?: string } = {}): Promise<DeviceClient> {
  vi.resetModules();
  const { DeviceClient } = await import('../src/device/client.ts');
  const { Memory } = await import('../src/device/env.ts');
  const client = new DeviceClient({
    url: `ws://${HERE}/api/ws`,
    room: o.room ?? '',
    token: o.token ?? null,
    memory: new Memory(),
    screen: () => ({ w: 1194, h: 834, dpr: 2 }),
    stage: { appendChild() {} } as unknown as HTMLElement,
  });
  pages.push(client);
  await client.start();
  return client;
}
const connected = (c: DeviceClient, to: Computer) =>
  until(`a connection to ${to.name}`, () => c.state.hostName === to.name && c.state.stage === 'preparing');

beforeEach(() => {
  store.clear();
  dials = [];
  Object.assign(at, { [HERE]: null, [NAME]: null });
  vi.stubGlobal('window', {});
  vi.stubGlobal('document', { hidden: false });
  vi.stubGlobal('HTMLVideoElement', class {});
  vi.stubGlobal('location', new URL(`http://${HERE}/`));
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
  });
  const socket = function socket(u: string) {
    const { host } = new URL(u);
    dials.push(host);
    const ws = new WebSocket(at[host]?.url ?? NOWHERE);
    // This library complains when it is told to give up. Browsers do not.
    ws.on('error', () => {});
    return ws;
  };
  vi.stubGlobal('WebSocket', Object.assign(socket, { OPEN: 1 }));
  // Time passes twenty times as fast.
  vi.stubGlobal('setTimeout', (f: () => void, ms = 0) => real(f, ms / 20));
});
afterEach(async () => {
  for (const p of pages.splice(0)) p.leave();
  await pause(20);
  for (const c of running.splice(0)) await c.stop();
  vi.unstubAllGlobals();
});

/** A page that is paired with a computer reached both ways. */
async function paired(): Promise<{ desk: Computer; page: DeviceClient }> {
  const desk = await new Computer('Desk').start();
  at[HERE] = at[NAME] = desk;
  const page = await open({ token: desk.token() });
  await connected(page, desk);
  return { desk, page };
}

it('tells nothing to another computer that has the name of its own, and returns to its own', async () => {
  const { desk, page } = await paired();
  const other = await new Computer('Other').start();
  at[HERE] = null;
  at[NAME] = other;
  await desk.stop();
  await until('two visits to the other one', () => dials.filter((d) => d === NAME).length > 1);
  await until('a word about it', () => page.state.stage === 'other');
  expect(page.state).toMatchObject({ other: other.room, room: desk.room, hostName: 'Desk' });
  expect(store.get('xrra-device')).not.toContain(other.room);
  at[HERE] = await desk.start();
  await connected(page, desk);
  expect(other.tries).toEqual([]);
});

it('does not change to another computer by itself, even one it was paired with before', async () => {
  const other = await new Computer('Other').start();
  at[HERE] = other;
  const before = await open({ token: other.token() });
  await connected(before, other);
  before.leave();
  const { desk, page } = await paired();
  at[HERE] = at[NAME] = other;
  await desk.stop();
  await until('a word about it', () => page.state.stage === 'other');
  expect(other.tries).toEqual(['psk']);
});

it('finds its computer by name when the old address belongs to another one now', async () => {
  const { desk, page } = await paired();
  const other = await new Computer('Other').start();
  await desk.stop();
  at[HERE] = other;
  at[NAME] = await desk.start();
  await connected(page, desk);
  expect(other.tries).toEqual([]);
});

it('knows its computer again when the page is opened anew', async () => {
  const { desk, page } = await paired();
  page.leave();
  const other = await new Computer('Other').start();
  Object.assign(at, { [HERE]: other, [NAME]: null });
  dials = [];
  const again = await open();
  // Looking up a name can take seconds, so the address goes first.
  expect(dials).toEqual([HERE]);
  await until('a word about the other one', () => again.state.stage === 'other');
  // The page remembers the name of its computer as well.
  at[NAME] = desk;
  await connected(again, desk);
  expect(other.tries).toEqual([]);
});

it('pairs with a computer that was set up anew when the person wants to', async () => {
  const { desk, page } = await paired();
  await desk.stop();
  const anew = await new Computer('Desk').start();
  at[HERE] = at[NAME] = anew;
  await until('a word about it', () => page.state.stage === 'other');
  await pause(300);
  expect([page.state.stage, anew.tries]).toEqual(['other', []]);
  page.leave();
  const chosen = await open({ room: page.state.other });
  await connected(chosen, anew);
  expect(anew.tries).toEqual(['sas']);
  // The app's own relay leads to one computer only. Naming it in the address would tie an icon to the present key.
  expect(chosen.state.address).toBe('');
});

it('pairs with a computer that it met only under the name', async () => {
  const { desk, page } = await paired();
  await desk.stop();
  const anew = await new Computer('Desk').start();
  Object.assign(at, { [HERE]: null, [NAME]: anew });
  await until('a word about it', () => page.state.stage === 'other');
  page.leave();
  await connected(await open({ room: page.state.other }), anew);
});

it('returns to its own when the computer it was to pair with instead is gone', async () => {
  const { desk, page } = await paired();
  page.leave();
  const other = await new Computer('Other').start();
  other.refuses = 'pairing-closed';
  at[HERE] = other;
  const chosen = await open({ room: other.room });
  await until('an answer', () => chosen.state.stage === 'locked');
  at[HERE] = desk;
  await other.stop();
  await connected(chosen, desk);
});

it('stops talking about another computer when nobody answers any more', async () => {
  const { desk, page } = await paired();
  const other = await new Computer('Other').start();
  Object.assign(at, { [HERE]: other, [NAME]: null });
  await desk.stop();
  await until('a word about it', () => page.state.stage === 'other');
  at[HERE] = null;
  await until('silence', () => page.state.stage === 'offline');
});

it('takes a new code from another computer without a question', async () => {
  const { desk, page } = await paired();
  page.leave();
  await desk.stop();
  const anew = await new Computer('New').start();
  at[HERE] = at[NAME] = anew;
  await connected(await open({ token: anew.token() }), anew);
  expect(anew.tries).toEqual(['psk']);
});

it('does not fall back to digits when another computer refuses its old code', async () => {
  const { page } = await paired();
  page.leave();
  const other = await new Computer('Other').start();
  at[HERE] = at[NAME] = other;
  // Icons on the Home Screen keep the one-time key they were made with.
  const again = await open({ token: randomBytes(32) });
  await until('a word about the other one', () => again.state.stage === 'other');
  expect(other.tries).toEqual(['psk']);
});

it('is not stopped by what another computer says to its old code', async () => {
  for (const why of ['denied', 'version'] as const) {
    const { desk, page } = await paired();
    page.leave();
    const other = await new Computer('Other').start();
    other.refuses = why;
    Object.assign(at, { [HERE]: other, [NAME]: null });
    const again = await open({ token: randomBytes(32) });
    await until('a word about the other one', () => again.state.stage === 'other');
    // The name shown is that of our own, and only a tap on "Pair with it" may lead to the other one.
    expect(again.state).toMatchObject({ room: desk.room, other: other.room, ended: null });
    at[NAME] = desk;
    await connected(again, desk);
    expect(new Set(other.tries)).toEqual(new Set(['psk']));
  }
});

it('is not stopped for good by someone who poses as its computer and sends it away', async () => {
  const { desk, page } = await paired();
  await desk.stop();
  const fake = new Computer('Fake', desk.key);
  at[HERE] = at[NAME] = await fake.start();
  for (const why of ['unknown-device', 'denied', 'version'] as const) {
    fake.refuses = why;
    page.wake();
    await until(why, () => page.state.ended === (why === 'unknown-device' ? 'removed' : why));
  }
  expect(new Set(fake.tries)).toEqual(new Set(['psk']));
  await fake.stop();
  // What it said stays readable while the page goes on looking and finds nobody.
  dials = [];
  page.wake();
  await until('a look at both places', () => new Set(dials).size > 1);
  expect(page.state).toMatchObject({ stage: 'ended', ended: 'version' });
  at[HERE] = at[NAME] = await desk.start();
  await connected(page, desk);
  expect(page.state.ended).toBeNull();
});

it('does not wait for someone who poses as its computer and says nothing', async () => {
  const { desk, page } = await paired();
  await desk.stop();
  const fake = new Computer('Fake', desk.key);
  fake.answers = false;
  at[HERE] = null;
  at[NAME] = await fake.start();
  await until('a try', () => fake.tries.length);
  at[HERE] = await desk.start();
  await connected(page, desk);
  expect(new Set(fake.tries)).toEqual(new Set(['psk']));
});

it('is not kept waiting by someone who says again and again that its computer is off', async () => {
  const { desk, page } = await paired();
  const relay = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => relay.once('listening', r));
  relay.on('connection', (ws) => {
    const say = (m: unknown) => ws.send(JSON.stringify(m));
    say({ t: 'ok', self: 'x', room: desk.room, media: false });
    const again = setInterval(() => say({ t: 'host', on: false }), 50);
    ws.on('close', () => clearInterval(again));
  });
  try {
    at[HERE] = null;
    at[NAME] = { url: `ws://127.0.0.1:${(relay.address() as AddressInfo).port}/` } as Computer;
    await desk.stop();
    await until('a visit', () => relay.clients.size);
    at[HERE] = await desk.start();
    await connected(page, desk);
  } finally {
    for (const c of relay.clients) c.terminate();
    relay.close();
  }
});

it('moves to the name only when that leads to the same computer', async () => {
  const { desk } = await paired();
  const { answers } = await import('../src/device/env.ts');
  expect(await answers(NAME, desk.room)).toBe(true);
  at[NAME] = await new Computer('Other').start();
  expect(await answers(NAME, desk.room)).toBe(false);
  at[NAME] = null;
  expect(await answers(NAME, desk.room)).toBe(false);
});

it('does not let anyone in between draw digits until two numbers match', async () => {
  // Whoever answers here learns the digits of each try, and says at once that the computer is there again.
  const seen: string[] = [];
  const relay = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => relay.once('listening', r));
  relay.on('connection', (ws) => {
    const say = (m: unknown) => ws.send(JSON.stringify(m));
    let shake: HostHandshake;
    ws.on('message', (data) => {
      const m = JSON.parse(String(data));
      if (m.t === 'join') {
        say({ t: 'ok', self: 'x', room: 'SOMEWHERE', media: true });
        say({ t: 'host', on: true });
      } else if (m.t === 'msg') {
        const h = parseHandshake(JSON.parse(m.d));
        if (h.h === 1) {
          shake = new HostHandshake(h);
          say({ t: 'msg', from: 'host', d: JSON.stringify(shake.reply) });
        } else if (h.h === 3) {
          seen.push(shake.finish(h).sas);
          say({ t: 'host', on: true });
        }
      }
    });
  });
  const from = performance.now();
  const now = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => now() * 20);
  try {
    at[HERE] = { url: `ws://127.0.0.1:${(relay.address() as AddressInfo).port}/` } as Computer;
    await open();
    await pause(1200);
    // Five at once, and then one every three seconds, as on the computer.
    const most = 5 + ((now() - from) * 20) / 3000;
    expect(seen.length).toBeGreaterThan(6);
    expect(seen.length).toBeLessThanOrEqual(Math.ceil(most));
  } finally {
    vi.restoreAllMocks();
    for (const c of relay.clients) c.terminate();
    relay.close();
  }
});

it('does not explain a stuck picture with what the computer said about a running one', async () => {
  const { page } = await paired();
  const inside = page as unknown as {
    current: unknown;
    events(gen: number): { first(): void; quiet(): void; lost(why: string): void };
    receive(m: HostMsg): void;
  };
  inside.current = { kind: 'rtc', gen: 900, el: {}, send: () => true, close() {}, stats: () => Promise.resolve(null) };
  const on = inside.events(900);
  const shown = () => [page.state.stage, page.state.note];
  on.first();
  inside.receive({ t: 'state', phase: 'live', note: 'Choppy.' });
  expect(shown()).toEqual(['live', 'Choppy.']);
  on.quiet();
  expect(shown()).toEqual(['reconnecting', '']);
  inside.receive({ t: 'state', phase: 'live', note: 'No sound.' });
  expect(shown()).toEqual(['reconnecting', '']);
  on.first();
  expect(shown()).toEqual(['live', 'No sound.']);
  on.lost('ice');
  expect(shown()).toEqual(['reconnecting', '']);
  inside.receive({ t: 'state', phase: 'error', note: 'Turn off the VPN.' });
  expect(shown()).toEqual(['reconnecting', 'Turn off the VPN.']);
});

it('does not take an on-screen keyboard for a smaller screen', async () => {
  const { screenWithout } = await import('../src/device/env.ts');
  let box = { width: 800, height: 1200 };
  const field = {} as HTMLElement;
  const screen = screenWithout(field, { getBoundingClientRect: () => box } as unknown as HTMLElement);
  const size = () => [screen().w, screen().h];
  Object.assign(document, { activeElement: field });
  box = { width: 800, height: 700 };
  expect(size()).toEqual([800, 1200]);
  // Turned while typing.
  box = { width: 1200, height: 400 };
  expect(size()).toEqual([1200, 400]);
  Object.assign(document, { activeElement: null });
  box = { width: 800, height: 700 };
  expect(size()).toEqual([800, 700]);
});
