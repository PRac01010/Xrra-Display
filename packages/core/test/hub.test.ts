import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  type Backplane,
  frameFor,
  Hub,
  HubClient,
  type HubOptions,
  type HubOut,
  MemoryBackplane,
  randomBytes,
  readFrame,
  roomForKey,
  type SocketLike,
  toB64,
} from '../src/index.ts';

function client(hub: Hub) {
  const got: HubOut[] = [];
  const bin: Uint8Array[] = [];
  let closed = '';
  const conn = hub.connect({
    send: (d) => (typeof d === 'string' ? got.push(JSON.parse(d)) : bin.push(d)),
    close: (_c, r) => {
      closed = r;
    },
  });
  return {
    got,
    bin,
    conn,
    closed: () => closed,
    say: (m: unknown) => conn.message(typeof m === 'string' ? m : JSON.stringify(m)),
    last: () => got[got.length - 1],
    msgs: () => got.filter((m) => m.t === 'msg'),
  };
}
const key = () => toB64(randomBytes(32));
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('hub', () => {
  it('connects a device to its host whichever arrives first, and tells both when one leaves', async () => {
    for (const deviceFirst of [true, false]) {
      const hub = new Hub();
      const k = key();
      const h = client(hub);
      const d = client(hub);
      const host = () => h.say({ t: 'host', v: 1, key: k });
      const join = () => d.say({ t: 'join', v: 1, room: roomForKey(k) });
      if (deviceFirst) {
        await join();
        expect(d.got.map((m) => m.t)).toEqual(['ok']);
        await host();
      } else {
        await host();
        await join();
      }
      expect(h.got.filter((m) => m.t === 'peer')).toHaveLength(1);
      expect(d.last()).toEqual({ t: 'host', on: true });
      const peer = (h.got.find((m) => m.t === 'peer') as { id: string }).id;
      await d.say({ t: 'msg', d: 'up' });
      expect(h.last()).toEqual({ t: 'msg', from: peer, d: 'up' });
      await h.say({ t: 'msg', to: peer, d: 'down' });
      expect(d.last()).toEqual({ t: 'msg', from: 'host', d: 'down' });
      d.conn.closed();
      expect(h.last()).toEqual({ t: 'peer', id: peer, on: false });
    }
  });

  it('resolves short codes, and an unknown code looks just like an offline host', async () => {
    const hub = new Hub();
    const h = client(hub);
    await h.say({ t: 'host', v: 1, key: key(), code: 'ABCD2345' });
    const good = client(hub);
    await good.say({ t: 'join', v: 1, room: 'ABCD2345' });
    expect(good.last()).toEqual({ t: 'host', on: true });
    const bad = client(hub);
    await bad.say({ t: 'join', v: 1, room: 'ZZZZ9999' });
    expect(bad.got.map((m) => m.t)).toEqual(['ok']);
    const thief = client(hub);
    await thief.say({ t: 'host', v: 1, key: key(), code: 'ABCD2345' });
    expect(thief.last()).toEqual({ t: 'err', code: 'code-taken' });
  });

  it('keeps rooms apart: a host cannot reach a device in another room', async () => {
    const hub = new Hub();
    const a = client(hub);
    const b = client(hub);
    const ka = key();
    await a.say({ t: 'host', v: 1, key: ka });
    await b.say({ t: 'host', v: 1, key: key() });
    const d = client(hub);
    await d.say({ t: 'join', v: 1, room: roomForKey(ka) });
    const id = (a.got.find((m) => m.t === 'peer') as { id: string }).id;
    await b.say({ t: 'msg', to: id, d: 'intrusion' });
    expect(d.msgs()).toHaveLength(0);
    expect(b.got.some((m) => m.t === 'peer')).toBe(false);
  });

  it('a reconnecting host replaces its stale socket and rediscovers waiting devices', async () => {
    const hub = new Hub();
    const k = key();
    const old = client(hub);
    await old.say({ t: 'host', v: 1, key: k, code: 'ABCD2345' });
    const d = client(hub);
    await d.say({ t: 'join', v: 1, room: 'ABCD2345' });
    const fresh = client(hub);
    await fresh.say({ t: 'host', v: 1, key: k, code: 'ABCD2345' });
    expect(old.closed()).toBe('replaced');
    expect(fresh.got.some((m) => m.t === 'peer' && m.on)).toBe(true);
    // The new connection still owns the code after the old one is cleaned up.
    const e = client(hub);
    await e.say({ t: 'join', v: 1, room: 'ABCD2345' });
    expect(e.last()).toEqual({ t: 'host', on: true });
    // The device ends up online, not told "offline" by the late goodbye of the old socket.
    expect(d.last()).toEqual({ t: 'host', on: true });
  });

  it('drops garbage, floods, oversized text and idle sockets', async () => {
    let now = 0;
    const hub = new Hub({ now: () => now, messagesPerSecond: 5 });
    for (const m of ['{', '[]', '{"t":"nope"}', '{"t":"host","v":1}', '{"t":"msg","d":1}', 'null']) {
      const c = client(hub);
      await c.say(m);
      expect(c.last()).toEqual({ t: 'err', code: 'bad-message' });
    }
    const flood = client(hub);
    for (let i = 0; i < 21; i++) await flood.say({ t: 'ping' });
    expect(flood.last()).toEqual({ t: 'err', code: 'rate' });
    const big = client(hub);
    await big.say(`{"t":"msg","d":"${'x'.repeat(200_000)}"}`);
    expect(big.last()).toEqual({ t: 'err', code: 'too-big' });
    const idle = client(hub);
    now += 60_000;
    hub.sweep();
    expect(idle.closed()).toBe('idle');
    expect(hub.size).toBe(0);
  });

  it('never lets strangers use up the share of the computer that owns the relay', async () => {
    const k = key();
    const own = new Hub({
      now: () => 0,
      messagesPerSecond: 5,
      onlyDefaultRoom: true,
      defaultRoom: () => roomForKey(k),
    });
    const h = client(own);
    await h.say({ t: 'host', v: 1, key: k });
    for (let i = 0; i < 1000; i++) await h.say({ t: 'msg', to: 'x', d: 'reply' });
    expect(h.closed()).toBe('');
  });

  it('lets everyone announce themselves again after messages may have been missed', async () => {
    const shared = new MemoryBackplane();
    const hub = new Hub({ backplane: shared });
    const h = client(hub);
    await h.say({ t: 'host', v: 1, key: key() });
    shared.onGap?.();
    expect(h.closed()).toMatch(/unavailable/);
    expect(hub.size).toBe(0);
  });

  it('relays media only when enabled, only from the host, only within the room', async () => {
    const k = key();
    const opts: HubOptions = { media: true, onlyDefaultRoom: true, defaultRoom: () => roomForKey(k) };
    const hub = new Hub(opts);
    const h = client(hub);
    await h.say({ t: 'host', v: 1, key: k });
    const d = client(hub);
    await d.say({ t: 'join', v: 1, room: '' });
    const id = (h.got.find((m) => m.t === 'peer') as { id: string }).id;
    await h.conn.message(frameFor(id, new Uint8Array([7, 8])));
    expect(d.bin.map((b) => [...b])).toEqual([[7, 8]]);
    await d.conn.message(new Uint8Array([1, 0, 1]));
    expect(d.closed()).toBe('bad-message');
    const stranger = client(hub);
    await stranger.say({ t: 'host', v: 1, key: key() });
    expect(stranger.last()).toEqual({ t: 'err', code: 'bad-key' });
    expect(readFrame(new Uint8Array([1, 9, 1]))).toBeNull();
  });

  it('never lets a picture overtake the message that was sent before it', async () => {
    const k = key();
    const hub = new Hub({ media: true, onlyDefaultRoom: true, defaultRoom: () => roomForKey(k) });
    const h = client(hub);
    await h.say({ t: 'host', v: 1, key: k });
    const order: string[] = [];
    const d = hub.connect({ send: (m) => order.push(typeof m === 'string' ? JSON.parse(m).t : 'picture'), close() {} });
    await d.message(JSON.stringify({ t: 'join', v: 1, room: '' }));
    const id = (h.got.find((m) => m.t === 'peer') as { id: string }).id;
    order.length = 0;
    // Both can arrive in one packet, and are then handed over without a pause.
    void h.conn.message(frameFor(id, new Uint8Array([1])));
    void h.say({ t: 'msg', to: id, d: 'another size' });
    await h.conn.message(frameFor(id, new Uint8Array([2])));
    await settle();
    expect(order).toEqual(['picture', 'msg', 'picture']);
  });

  it('works across two instances that share only a pub/sub backplane', async () => {
    const shared = new MemoryBackplane();
    const slow: Backplane = {
      publish: (c, m) => void setTimeout(() => shared.publish(c, m), 1),
      subscribe: async (c, r) => {
        await settle();
        return shared.subscribe(c, r);
      },
      claimCode: (c, r) => shared.claimCode(c, r),
      releaseCode: (c, r) => shared.releaseCode(c, r),
      resolveCode: (c) => shared.resolveCode(c),
    };
    const one = new Hub({ backplane: slow });
    const two = new Hub({ backplane: slow });
    const h = client(one);
    const d = client(two);
    await Promise.all([
      h.say({ t: 'host', v: 1, key: key(), code: 'ABCD2345' }),
      settle().then(() => d.say({ t: 'join', v: 1, room: 'ABCD2345' })),
    ]);
    await vi.waitFor(() => expect(d.last()).toEqual({ t: 'host', on: true }));
    await d.say({ t: 'msg', d: 'hi' });
    await vi.waitFor(() => expect(h.last()).toMatchObject({ t: 'msg', d: 'hi' }));
    h.conn.closed();
    await vi.waitFor(() => expect(d.last()).toEqual({ t: 'host', on: false }));
    d.conn.closed();
    await new Promise((r) => setTimeout(r, 5));
    expect(shared.size).toBe(0);
  });
});

describe('hub client', () => {
  afterEach(() => vi.useRealTimers());

  function rig(hub: Hub) {
    const sockets: Array<{ kill: () => void; freeze: () => void }> = [];
    const makeSocket = (): SocketLike => {
      let frozen = false;
      const s = { binaryType: '', readyState: 0, bufferedAmount: 0 } as unknown as SocketLike & {
        readyState: number;
        onmessage: ((e: unknown) => void) | null;
        onclose: ((e: unknown) => void) | null;
        onopen: ((e: unknown) => void) | null;
      };
      const conn = hub.connect({
        send: (d) => {
          if (!frozen) queueMicrotask(() => s.onmessage?.({ data: typeof d === 'string' ? d : d.slice().buffer }));
        },
        close: () => queueMicrotask(() => s.onclose?.({})),
      });
      s.send = (d) => {
        if (!frozen) void conn.message(d as string);
      };
      s.close = () => {
        s.readyState = 3;
        conn.closed();
      };
      queueMicrotask(() => {
        s.readyState = 1;
        s.onopen?.({});
      });
      sockets.push({
        kill: () => {
          conn.closed();
          s.readyState = 3;
          s.onclose?.({});
        },
        freeze: () => {
          frozen = true;
        },
      });
      return s;
    };
    return { sockets, makeSocket };
  }

  it('reconnects by itself after a drop', async () => {
    const hub = new Hub();
    const { sockets, makeSocket } = rig(hub);
    const states: string[] = [];
    const c = new HubClient({
      url: 'x',
      role: { host: { key: key() } },
      events: { state: (s) => states.push(s) },
      makeSocket,
    }).start();
    await vi.waitFor(() => expect(c.isReady).toBe(true));
    sockets[0]?.kill();
    expect(c.isReady).toBe(false);
    await vi.waitFor(() => expect(c.isReady).toBe(true));
    expect(states).toEqual(['ready', 'waiting', 'ready']);
    c.stop();
    expect(hub.size).toBe(0);
  });

  it('can stop before its connection is open, also outside a browser', async () => {
    // A failure is an error that nobody catches, which fails the whole run.
    const makeSocket = (url: string) => new WebSocket(url) as unknown as SocketLike;
    new HubClient({ url: 'ws://127.0.0.1:9/', role: { join: 'ABCD2345' }, events: {}, makeSocket }).start().stop();
    await new Promise((done) => setTimeout(done, 50));
  });

  it('poke() replaces a zombie socket within about two seconds, and is a no-op on a healthy one', async () => {
    vi.useFakeTimers();
    const hub = new Hub();
    const { sockets, makeSocket } = rig(hub);
    const c = new HubClient({ url: 'x', role: { join: 'ABCD2345' }, events: {}, makeSocket }).start();
    await vi.advanceTimersByTimeAsync(10);
    c.poke();
    await vi.advanceTimersByTimeAsync(3000);
    expect(sockets).toHaveLength(1);
    sockets[0]?.freeze();
    c.poke();
    await vi.advanceTimersByTimeAsync(2600);
    expect(sockets).toHaveLength(2);
    expect(c.isReady).toBe(true);
    c.stop();
  });

  it('dials afresh when a connection does not open, soon on the same network', async () => {
    vi.useFakeTimers();
    for (const [url, least, most, soon] of [
      ['ws://192.168.1.4:7575/api/ws', 10, 20, 2000],
      ['wss://example.com/api/ws', 1, 3, 21_000],
    ] as const) {
      const { makeSocket } = rig(new Hub());
      let dials = 0;
      let wifi = false;
      const c = new HubClient({
        url,
        role: { join: 'ABCD2345' },
        events: {},
        // Without a network nothing ever happens to a new socket.
        makeSocket: () => {
          dials++;
          return wifi ? makeSocket() : ({ readyState: 0, send() {}, close() {} } as unknown as SocketLike);
        },
      }).start();
      await vi.advanceTimersByTimeAsync(9500);
      if (url.startsWith('ws:')) expect(dials).toBeGreaterThanOrEqual(4);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(dials).toBeGreaterThanOrEqual(least);
      expect(dials).toBeLessThanOrEqual(most);
      wifi = true;
      await vi.advanceTimersByTimeAsync(soon + 3000);
      expect(c.isReady).toBe(true);
      const before = dials;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(dials).toBe(before);
      c.stop();
    }
  });

  it('takes its time when the computer is off, and with a relay that is slow to answer', async () => {
    vi.useFakeTimers();
    const { makeSocket } = rig(new Hub());
    let dials = 0;
    let refuse = true;
    const c = new HubClient({
      url: 'ws://192.168.1.4:7575/api/ws',
      role: { join: 'ABCD2345' },
      events: {},
      makeSocket: () => {
        dials++;
        if (!refuse) {
          // Opens at once, and says something 5 seconds later.
          const s = makeSocket();
          const { send } = s;
          s.send = (d) => void setTimeout(() => send.call(s, d), 5000);
          return s;
        }
        const s = { readyState: 0, send() {}, close() {} } as unknown as SocketLike;
        queueMicrotask(() => s.onclose?.({} as never));
        return s;
      },
    }).start();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(dials).toBeLessThan(40);
    refuse = false;
    await vi.advanceTimersByTimeAsync(14_000);
    expect(c.isReady).toBe(true);
    c.stop();
  });

  it('stops for good when another copy of the host takes over', async () => {
    const hub = new Hub();
    const { makeSocket } = rig(hub);
    const k = key();
    const errors: string[] = [];
    const a = new HubClient({
      url: 'x',
      role: { host: { key: k } },
      events: { error: (e) => errors.push(e) },
      makeSocket,
    }).start();
    await vi.waitFor(() => expect(a.isReady).toBe(true));
    const b = new HubClient({ url: 'x', role: { host: { key: k } }, events: {}, makeSocket }).start();
    await vi.waitFor(() => expect(b.isReady).toBe(true));
    await vi.waitFor(() => expect(errors).toEqual(['replaced']));
    await new Promise((r) => setTimeout(r, 400));
    expect(b.isReady).toBe(true);
    b.stop();
  });

  it('keeps a working connection when the clock jumps, and replaces a dead one all the same', async () => {
    vi.useFakeTimers();
    const hub = new Hub();
    const { sockets, makeSocket } = rig(hub);
    const c = new HubClient({ url: 'x', role: { join: 'ABCD2345' }, events: {}, makeSocket }).start();
    await vi.advanceTimersByTimeAsync(10);
    for (const hour of [3600_000, -7200_000]) {
      vi.setSystemTime(Date.now() + hour);
      await vi.advanceTimersByTimeAsync(15_000);
      hub.sweep();
      expect([sockets.length, c.isReady]).toEqual([1, true]);
    }
    sockets[0]?.freeze();
    vi.setSystemTime(Date.now() - 3600_000);
    await vi.advanceTimersByTimeAsync(13_000);
    expect([sockets.length, c.isReady]).toEqual([2, true]);
    c.stop();
  });
});
