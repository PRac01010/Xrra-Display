import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { toB64 } from '../../packages/core/src/bytes.ts';
import { HubClient, type HubClientEvents, type HubRole, type SocketLike } from '../../packages/core/src/hub/client.ts';
import { Hub, type HubOptions, MemoryBackplane } from '../../packages/core/src/hub/hub.ts';
import { MAX_TEXT } from '../../packages/core/src/hub/wire.ts';
import { attachRelay, type Relay, type RelayOptions } from '../src/relay.ts';

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function start(options: RelayOptions = {}, hubOptions: HubOptions = {}) {
  const server: Server = createServer();
  const hub = new Hub(hubOptions);
  const relay: Relay = attachRelay(server, hub, options);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const origin = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanup.push(async () => {
    await relay.close();
    server.close();
  });
  return { hub, relay, url: `ws://${origin}/api/ws`, origin };
}

function client(url: string, role: HubRole, events: HubClientEvents = {}) {
  const c = new HubClient({
    url,
    role,
    events,
    makeSocket: (u) => new WebSocket(u) as unknown as SocketLike,
  }).start();
  cleanup.push(() => c.stop());
  return c;
}

/** Resolves with 'open' or the HTTP status of a refused upgrade. */
function dial(url: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(url, { headers });
  cleanup.push(() => ws.terminate());
  const result = new Promise<'open' | number>((resolve) => {
    ws.on('open', () => resolve('open'));
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('error', () => resolve(0));
  });
  return { ws, result };
}

const key = toB64(new Uint8Array(32).fill(7));
const closeCode = (ws: WebSocket) => new Promise<number>((done) => ws.on('close', done));

describe('relay', () => {
  it('does not throw everybody out after this computer slept', async () => {
    const { hub } = await start({ sweepMs: 20 });
    let looks = 0;
    const real = performance.now.bind(performance);
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => {
      looks++;
      return real() + 3600_000;
    });
    const seen: number[] = [];
    vi.spyOn(hub, 'sweep').mockImplementation(() => seen.push(looks));
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
    clock.mockRestore();
    // Two looks at the clock each time. The first time was the one after the jump.
    expect(seen[0]).toBe(4);
  });

  it('pairs a host and a device and carries messages both ways', async () => {
    const { url, hub } = await start();
    const atHost: string[] = [];
    const atDevice: string[] = [];
    let peer = '';
    let hostSeen = false;
    const host = client(
      url,
      { host: { key, code: 'ABCD2345' } },
      {
        peer: (id, on) => {
          if (on) peer = id;
        },
        message: (_from, d) => atHost.push(d),
      },
    );
    await vi.waitFor(() => expect(host.isReady).toBe(true));
    const device = client(
      url,
      { join: 'ABCD2345' },
      {
        host: (on) => {
          hostSeen = on;
        },
        message: (_from, d) => atDevice.push(d),
      },
    );
    await vi.waitFor(() => expect(hostSeen && peer !== '').toBe(true));
    device.send('hello');
    host.send('welcome', peer);
    await vi.waitFor(() => expect([atHost, atDevice]).toEqual([['hello'], ['welcome']]));
    device.stop();
    host.stop();
    await vi.waitFor(() => expect(hub.size).toBe(0));
  });

  it('delivers pictures and messages in the order they were sent', async () => {
    const { url } = await start({}, { media: true });
    let peer = '';
    const got: string[] = [];
    const host = client(url, { host: { key, code: 'ABCD2345' } }, { peer: (id) => void (peer = id) });
    await vi.waitFor(() => expect(host.isReady).toBe(true));
    client(
      url,
      { join: 'ABCD2345' },
      { message: (_from, d) => got.push(d), binary: (b) => got.push(`picture ${b[0]}`) },
    );
    await vi.waitFor(() => expect(peer).not.toBe(''));
    const sent: string[] = [];
    for (let i = 0; i < 50; i++) {
      host.send(`size ${i}`, peer);
      host.sendBinary(peer, new Uint8Array([i]));
      sent.push(`size ${i}`, `picture ${i}`);
    }
    await vi.waitFor(() => expect(got).toHaveLength(100));
    expect(got).toEqual(sent);
  });

  it('closes a socket that sends an oversized message', async () => {
    const { url } = await start();
    const { ws, result } = dial(url);
    expect(await result).toBe('open');
    const closed = closeCode(ws);
    ws.send('x'.repeat(MAX_TEXT + 1));
    expect(await closed).toBe(1009);
  });

  it('answers 404 to other paths', async () => {
    const { url } = await start();
    expect(await dial(url.replace('/api/ws', '/api/other')).result).toBe(404);
  });

  it('allows only its own origin from browsers', async () => {
    const { url, origin } = await start();
    expect(await dial(url).result).toBe('open');
    expect(await dial(url, { origin: `http://${origin}` }).result).toBe('open');
    expect(await dial(url, { origin: 'app://xrra' }).result).toBe('open');
    expect(await dial(url, { origin: 'http://evil.example' }).result).toBe(403);
    expect(await dial(url, { origin: 'null' }).result).toBe(403);
    expect(await dial(url, { 'x-forwarded-host': 'evil.example', origin: 'http://evil.example' }).result).toBe(403);
  });

  it('takes a custom origin rule', async () => {
    const { url } = await start({ checkOrigin: (o) => o === 'app://xrra' });
    expect(await dial(url, { origin: 'app://xrra' }).result).toBe('open');
    expect(await dial(url).result).toBe(403);
  });

  it('caps connections per address and frees the slot again', async () => {
    const { url } = await start({ maxConnectionsPerIp: 2 });
    const first = dial(url);
    expect(await first.result).toBe('open');
    expect(await dial(url, { 'x-forwarded-for': '1.2.3.4' }).result).toBe('open');
    expect(await dial(url, { 'x-forwarded-for': '5.6.7.8' }).result).toBe(429);
    first.ws.close();
    await vi.waitFor(async () => expect(await dial(url).result).toBe('open'));
  });

  it('counts the address a trusted proxy appended', async () => {
    const { url } = await start({ maxConnectionsPerIp: 1, trustProxy: true });
    expect(await dial(url, { 'x-forwarded-for': '9.9.9.9, 1.2.3.4' }).result).toBe('open');
    expect(await dial(url, { 'x-forwarded-for': '8.8.8.8, 1.2.3.4' }).result).toBe(429);
    expect(await dial(url, { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' }).result).toBe('open');
  });

  it('closes with 1013 when the backplane fails', async () => {
    const backplane = new MemoryBackplane();
    backplane.subscribe = () => Promise.reject(new Error('down'));
    const { url, hub } = await start({}, { backplane });
    const { ws, result } = dial(url);
    await result;
    const closed = closeCode(ws);
    ws.send(JSON.stringify({ t: 'host', v: 1, key }));
    expect(await closed).toBe(1013);
    expect(hub.size).toBe(0);
  });

  it('shuts down cleanly with clients attached', async () => {
    const { url, relay } = await start();
    const { ws, result } = dial(url);
    await result;
    const closed = closeCode(ws);
    await relay.close();
    expect(await closed).toBe(1001);
  });
});
