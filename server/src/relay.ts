import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { type WebSocket, WebSocketServer } from 'ws';
import type { Hub } from '../../packages/core/src/hub/hub.ts';
import { MAX_BINARY, MAX_TEXT } from '../../packages/core/src/hub/wire.ts';

/** Where the desktop app's own window is loaded from. No website can have this origin. */
export const APP_ORIGIN = 'app://xrra';

export interface RelayOptions {
  path?: string;
  /** Replaces the default rule: no Origin, the desktop app, or the host that was requested. `false` accepts any. */
  checkOrigin?: false | ((origin: string | undefined, req: IncomingMessage) => boolean);
  maxConnectionsPerIp?: number;
  /** Exactly one reverse proxy sits in front: take the client address and host from its forwarding headers. */
  trustProxy?: boolean;
  sweepMs?: number;
  /** Someone connected. The host will know a device by this id. */
  connected?: (id: string, req: IncomingMessage) => void;
}

export interface Relay {
  close(): Promise<void>;
}

const MAX_BUFFERED = 32 * 1024 * 1024;
const LOOPBACK = /^(::ffff:)?127\.|^::1$/;

export function sameOrigin(origin: string | undefined, req: IncomingMessage, trustProxy = false): boolean {
  if (origin === undefined) return true;
  const forwarded = trustProxy ? req.headers['x-forwarded-host'] : undefined;
  const host = typeof forwarded === 'string' ? forwarded : req.headers.host;
  try {
    const url = new URL(origin);
    // Re-parsing with the Origin's scheme drops default ports on both sides.
    return url.host === new URL(`${url.protocol}//${host}`).host;
  } catch {
    return false;
  }
}

function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  const header = trustProxy ? req.headers['x-forwarded-for'] : undefined;
  // The last entry is the one our proxy appended; earlier ones are whatever the client sent.
  const last = typeof header === 'string' ? header.split(',').pop()?.trim() : undefined;
  return last || req.socket.remoteAddress || '';
}

function refuse(socket: Duplex, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

/** Works with any `http` or `https` server. */
export function attachRelay(server: Server, hub: Hub, options: RelayOptions = {}): Relay {
  const path = options.path ?? '/api/ws';
  const trustProxy = options.trustProxy ?? false;
  const perIp = options.maxConnectionsPerIp ?? 32;
  const allowed =
    options.checkOrigin === false
      ? () => true
      : (options.checkOrigin ??
        ((o: string | undefined, r: IncomingMessage) => o === APP_ORIGIN || sameOrigin(o, r, trustProxy)));
  const counts = new Map<string, number>();
  const sockets = (maxPayload: number) =>
    new WebSocketServer({ noServer: true, maxPayload, perMessageDeflate: false, clientTracking: true });
  const small = sockets(MAX_TEXT);
  // Only the app's own window sends pictures. Anyone else could fill the memory with half-sent ones.
  const large = sockets(MAX_BINARY);

  const accept = (ws: WebSocket, req: IncomingMessage) => {
    const conn = hub.connect({
      send: (data) => {
        if (ws.readyState !== ws.OPEN) return;
        if (ws.bufferedAmount > MAX_BUFFERED) ws.terminate();
        else ws.send(data);
      },
      close: (code, reason) => ws.close(code, reason),
      bufferedAmount: () => ws.bufferedAmount,
    });
    options.connected?.(conn.id, req);
    ws.on('message', (data: Buffer, isBinary) => {
      // Only a failing backplane can reject. The client reconnects with backoff.
      conn.message(isBinary ? data : data.toString()).catch(() => {
        conn.closed();
        ws.close(1013, 'relay backplane unavailable');
      });
    });
    ws.on('close', () => conn.closed());
    ws.on('error', () => {});
  };

  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if ((req.url ?? '').split('?', 1)[0] !== path) {
      // Someone else's upgrade handler may own this path.
      if (server.listenerCount('upgrade') === 1) refuse(socket, '404 Not Found');
      return;
    }
    socket.on('error', () => socket.destroy());
    if (!allowed(req.headers.origin, req)) return refuse(socket, '403 Forbidden');
    const ip = clientIp(req, trustProxy);
    const n = counts.get(ip) ?? 0;
    if (n >= perIp) return refuse(socket, '429 Too Many Requests');
    counts.set(ip, n + 1);
    socket.once('close', () => {
      const left = (counts.get(ip) ?? 1) - 1;
      if (left > 0) counts.set(ip, left);
      else counts.delete(ip);
    });
    const own = hub.options.media && LOOPBACK.test(req.socket.remoteAddress ?? '');
    (own ? large : small).handleUpgrade(req, socket, head, accept);
  };

  server.on('upgrade', upgrade);
  const sweepMs = options.sweepMs ?? 5000;
  let swept = performance.now();
  const timer = setInterval(() => {
    const late = performance.now() - swept > 3 * sweepMs;
    swept = performance.now();
    // Late means that this computer slept. What the others said meanwhile has not been read yet.
    if (!late) hub.sweep();
  }, sweepMs);
  timer.unref();

  return {
    async close() {
      clearInterval(timer);
      server.off('upgrade', upgrade);
      hub.closeAll();
      const open = [...small.clients, ...large.clients];
      const force = setTimeout(() => {
        for (const ws of open) ws.terminate();
      }, 1000);
      await Promise.all(open.map((ws) => new Promise((done) => ws.once('close', done))));
      clearTimeout(force);
    },
  };
}
