import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toB64 } from '../../packages/core/src/bytes.ts';
import { Hub } from '../../packages/core/src/hub/hub.ts';
import { encodeCommand, parseReply, RedisBackplane, type RedisOptions } from '../src/redis.ts';

/** Enough of Redis for the backplane, with `EVAL` recognised by what each script does. */
class FakeRedis {
  private server!: Server;
  private readonly sockets = new Map<Socket, Set<string>>();
  readonly values = new Map<string, string>();
  readonly log: string[][] = [];
  port = 0;
  mute = false;

  async start(port = 0): Promise<this> {
    this.server = createServer((socket) => {
      this.sockets.set(socket, new Set());
      let buffer = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
          const r = parseReply(buffer);
          if (!r) return;
          buffer = buffer.subarray(r.end);
          this.run(socket, r.value as string[]);
        }
      });
      socket.on('error', () => {});
      socket.on('close', () => this.sockets.delete(socket));
    });
    await new Promise<void>((done) => this.server.listen(port, '127.0.0.1', done));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  private run(socket: Socket, [name, ...args]: string[]): void {
    this.log.push([name as string, ...args]);
    if (this.mute) return;
    const channels = this.sockets.get(socket) as Set<string>;
    const [a = '', b = ''] = args;
    if (name === 'PING') socket.write(channels.size ? '*2\r\n$4\r\npong\r\n$0\r\n\r\n' : '+PONG\r\n');
    else if (name === 'AUTH') socket.write(args.at(-1) === 'sesame' ? '+OK\r\n' : '-WRONGPASS\r\n');
    else if (name === 'SELECT') socket.write('+OK\r\n');
    else if (name === 'SUBSCRIBE' || name === 'UNSUBSCRIBE') {
      if (name === 'SUBSCRIBE') channels.add(a);
      else channels.delete(a);
      const kind = name.toLowerCase();
      socket.write(`*3\r\n$${kind.length}\r\n${kind}\r\n$${a.length}\r\n${a}\r\n:${channels.size}\r\n`);
    } else if (name === 'PUBLISH') {
      let n = 0;
      for (const [other, subscribed] of this.sockets) {
        if (!subscribed.has(a)) continue;
        other.write(encodeCommand(['message', a, b]));
        n++;
      }
      socket.write(`:${n}\r\n`);
    } else if (name === 'GET') {
      const v = this.values.get(a);
      socket.write(v === undefined ? '$-1\r\n' : `$${v.length}\r\n${v}\r\n`);
    } else if (name === 'EVAL') {
      const [script, , key = '', room = ''] = args as [string, string, string, string];
      const current = this.values.get(key);
      let result = 0;
      if (script.includes("'NX'") && current === undefined) {
        this.values.set(key, room);
        result = 1;
      } else if (current === room) {
        if (script.includes("'del'")) this.values.delete(key);
        result = 1;
      }
      socket.write(`:${result}\r\n`);
    } else socket.write('-ERR unknown\r\n');
  }

  async stop(): Promise<void> {
    for (const s of this.sockets.keys()) s.destroy();
    await new Promise((done) => this.server.close(done));
  }
}

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function fake(): Promise<FakeRedis> {
  const redis = await new FakeRedis().start();
  cleanup.push(() => redis.stop().catch(() => {}));
  return redis;
}

async function backplane(url: string, options: RedisOptions = {}): Promise<RedisBackplane> {
  const b = new RedisBackplane(url, options);
  cleanup.push(() => b.close());
  await vi.waitFor(() => expect(b.ready).toBe(true), { interval: 5 });
  return b;
}

/** The behaviour the hub relies on, run against the fake and against a real server. */
async function contract(url: string): Promise<void> {
  const one = await backplane(url);
  const two = await backplane(url);
  const got: string[] = [];
  const stop = await one.subscribe('chan', (m) => got.push(m));
  const also = await one.subscribe('chan', (m) => got.push(`also ${m}`));
  two.publish('chan', 'h\r\né ✓');
  await vi.waitFor(() => expect(got).toEqual(['h\r\né ✓', 'also h\r\né ✓']));
  stop();
  also();
  const last: string[] = [];
  await one.subscribe('chan', (m) => last.push(m));
  two.publish('chan', 'again');
  await vi.waitFor(() => expect(last).toEqual(['again']));
  expect(got).toHaveLength(2);

  expect(await one.claimCode('ABCD2345', 'room1')).toBe(true);
  expect(await two.claimCode('ABCD2345', 'room2')).toBe(false);
  expect(await two.claimCode('ABCD2345', 'room1')).toBe(true);
  expect(await two.resolveCode('ABCD2345')).toBe('room1');
  two.releaseCode('ABCD2345', 'room2');
  expect(await two.resolveCode('ABCD2345')).toBe('room1');
  two.releaseCode('ABCD2345', 'room1');
  await vi.waitFor(async () => expect(await one.resolveCode('ABCD2345')).toBeNull());
}

describe('RESP', () => {
  it('waits for whole replies', () => {
    const whole = Buffer.from('*3\r\n$7\r\nmessage\r\n$1\r\nc\r\n$4\r\na\r\nb\r\n');
    for (let i = 0; i < whole.length; i++) expect(parseReply(whole.subarray(0, i))).toBeNull();
    expect(parseReply(whole)).toEqual({ value: ['message', 'c', 'a\r\nb'], end: whole.length });
    expect(() => parseReply(Buffer.from('?x\r\n'))).toThrow();
  });
});

describe('redis backplane', () => {
  it('publishes, subscribes and holds codes', async () => {
    const redis = await fake();
    await contract(`redis://:sesame@127.0.0.1:${redis.port}/2`);
    expect(redis.log).toContainEqual(['AUTH', 'sesame']);
    expect(redis.log).toContainEqual(['SELECT', '2']);
  });

  it('rejects other schemes and a wrong password', async () => {
    expect(() => new RedisBackplane('http://x')).toThrow(/redis:\/\//);
    const redis = await fake();
    const b = new RedisBackplane(`redis://:nope@127.0.0.1:${redis.port}`);
    cleanup.push(() => b.close());
    await expect(b.claimCode('ABCD2345', 'r')).rejects.toThrow();
  });

  it('fails fast while Redis is down, then reconnects, resubscribes and reclaims', async () => {
    const redis = await fake();
    const b = await backplane(`redis://127.0.0.1:${redis.port}`);
    const got: string[] = [];
    await b.subscribe('chan', (m) => got.push(m));
    await b.claimCode('ABCD2345', 'room1');
    await redis.stop();
    await vi.waitFor(() => expect(b.ready).toBe(false));
    const before = Date.now();
    await expect(b.claimCode('WXYZ2345', 'room2')).rejects.toThrow(/unreachable/);
    await expect(b.subscribe('other', () => {})).rejects.toThrow(/unreachable/);
    b.publish('chan', 'lost');
    expect(Date.now() - before).toBeLessThan(100);

    redis.values.clear();
    await redis.start(redis.port);
    await vi.waitFor(() => expect(b.ready).toBe(true), { timeout: 6000, interval: 20 });
    await vi.waitFor(async () => expect(await b.resolveCode('ABCD2345')).toBe('room1'));
    await vi.waitFor(() => {
      b.publish('chan', 'back');
      expect(got).toContain('back');
    });
    expect(got).not.toContain('lost');
  }, 10_000);

  it('reports a gap when messages may have been missed, and not on the first connection', async () => {
    const redis = await fake();
    const b = await backplane(`redis://127.0.0.1:${redis.port}`);
    const gap = vi.fn();
    b.onGap = gap;
    await b.subscribe('chan', () => {});
    expect(gap).not.toHaveBeenCalled();
    await redis.stop();
    await redis.start(redis.port);
    await vi.waitFor(() => expect(gap).toHaveBeenCalledTimes(1), { timeout: 6000, interval: 20 });
  }, 10_000);

  it('times out a server that stops answering', async () => {
    const redis = await fake();
    const b = await backplane(`redis://127.0.0.1:${redis.port}`, { timeoutMs: 50 });
    redis.mute = true;
    await expect(b.resolveCode('ABCD2345')).rejects.toThrow(/timed out/);
  });

  it('keeps a held code alive and forgets one that was released elsewhere', async () => {
    const redis = await fake();
    const b = await backplane(`redis://127.0.0.1:${redis.port}`, { codeTtlMs: 60 });
    await b.claimCode('ABCD2345', 'room1');
    const refreshes = () => redis.log.filter((c) => c[0] === 'EVAL' && !c[1]?.includes("'NX'")).length;
    await vi.waitFor(() => expect(refreshes()).toBeGreaterThan(2));
    redis.values.clear();
    await new Promise((done) => setTimeout(done, 80));
    const settled = refreshes();
    await new Promise((done) => setTimeout(done, 80));
    expect(refreshes()).toBe(settled);
    expect(redis.values.size).toBe(0);
  });

  it('lets a hub refuse a host cleanly when Redis is unreachable', async () => {
    const b = new RedisBackplane('redis://127.0.0.1:1');
    cleanup.push(() => b.close());
    const hub = new Hub({ backplane: b });
    const conn = hub.connect({ send: () => {}, close: () => {} });
    const key = toB64(new Uint8Array(32).fill(1));
    await expect(conn.message(JSON.stringify({ t: 'host', v: 1, key }))).rejects.toThrow();
    conn.closed();
    expect(hub.size).toBe(0);
  });
});

const installed = spawnSync('redis-server', ['--version']).status === 0;

describe.skipIf(!installed)('redis backplane against redis-server', () => {
  it('behaves the same', async () => {
    const probe = createServer();
    await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
    const { port } = probe.address() as AddressInfo;
    await new Promise((done) => probe.close(done));
    const child: ChildProcess = spawn('redis-server', [
      ...['--port', String(port), '--bind', '127.0.0.1'],
      ...['--save', '', '--appendonly', 'no', '--requirepass', 'sesame'],
    ]);
    cleanup.push(() => child.kill('SIGKILL'));
    await contract(`redis://:sesame@127.0.0.1:${port}`);
  });
});
