import { createServer, get, type IncomingMessage, type Server } from 'node:http';
import { isIP } from 'node:net';
import { hostname } from 'node:os';
import { Hub, roomForKey } from '@xrra/core';
import { APP_ORIGIN, attachRelay, type Relay, sameOrigin } from '../../../../server/src/relay.ts';
import { createStatic } from '../../../../server/src/static.ts';
import type { Visit } from '../../../web/src/host/platform.ts';

export { APP_ORIGIN };
export const DEFAULT_PORT = 7575;

export interface LanOptions {
  webDir: string;
  /** The port used last time comes first, because saved bookmarks contain it. */
  port: number;
  /** Secret key of this computer. The relay serves this computer's room and nothing else. */
  key: string;
  /** This computer's own names and addresses. A page loaded from one may look for the others. */
  hosts: () => string[];
  /** `127.0.0.1` in tests. */
  host?: string;
  /** A device opened the page, or its page called back. */
  visited?: () => void;
}

const MAX_VISITS = 40;
const plain = (address = ''): string => address.replace(/^::ffff:/, '');

/** Browsers from before the ones the device page is built for. They show an empty page. */
export function tooOld(agent: string): boolean {
  const ios = /(?:iPhone|iPad|iPod).* OS (\d+)_/.exec(agent)?.[1];
  const chrome = /Chrome\/(\d+)/.exec(agent)?.[1];
  return ios ? Number(ios) < 12 : chrome ? Number(chrome) < 64 : /MSIE|Trident/.test(agent);
}

/**
 * Whether a page can only have been asked for by a name of this network. A website could point its own name at this
 * computer (DNS rebinding) and would then look like our page.
 */
export function localHost(header: string | undefined, own = hostname()): boolean {
  if (!header) return false;
  let name: string;
  try {
    name = new URL(`http://${header}`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return false;
  }
  const [first = '', ...rest] = name.split('.');
  return !rest.length || isIP(name) > 0 || rest.at(-1) === 'local' || first === own.split('.')[0]?.toLowerCase();
}

/** Serves the device page on the local network, and carries the messages between devices and this app. */
export class LanServer {
  port = 0;
  private server: Server | null = null;
  private relay: Relay | null = null;
  /** The last call of each device, the newest one last. */
  private readonly callers = new Map<string, Visit>();
  /** Both ends of every open connection to the relay. */
  private readonly calls = new Map<string, Pick<Visit, 'from' | 'to'>>();

  constructor(private readonly options: LanOptions) {}

  get visits(): Visit[] {
    return [...this.callers.values()];
  }

  /** Where a connection came in, by the id that the app's window knows it by. */
  callOf(id: string): Pick<Visit, 'from' | 'to'> | undefined {
    return this.calls.get(id);
  }

  private visit(req: IncomingMessage, calledBack: boolean): void {
    const from = plain(req.socket.remoteAddress);
    const last = this.callers.get(from);
    this.callers.delete(from);
    this.callers.set(from, {
      at: calledBack && last ? last.at : Date.now(),
      from,
      to: plain(req.socket.localAddress),
      calledBack,
      old: tooOld(req.headers['user-agent'] ?? ''),
    });
    for (const key of this.callers.keys()) if (this.callers.size > MAX_VISITS) this.callers.delete(key);
    this.options.visited?.();
  }

  /** Whether this app can open its own page at an address of this computer. */
  answers(ip: string, ms = 2000): Promise<boolean> {
    return new Promise((resolve) => {
      const req = get({ host: ip, port: this.port, path: '/', timeout: ms }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(false));
    });
  }

  async start(): Promise<void> {
    const { webDir, key, host, hosts } = this.options;
    const room = roomForKey(key);
    const hub = new Hub({
      media: true,
      onlyDefaultRoom: true,
      defaultRoom: () => room,
      // 60 pen or mouse messages a second per device, with room for bursts, when there is no direct connection.
      messagesPerSecond: 500,
    });
    // The host window is for this computer only.
    const pages = createStatic(webDir, { hidden: ['host.html'] });
    const server = createServer((req, res) => {
      const page = req.method === 'GET' && /^\/(index\.html)?([?#]|$)/.test(req.url ?? '');
      // Only browsers ask for a page like this. Our own checks and programs that look for open ports do not count.
      if (page && req.headers.accept?.includes('text/html')) this.visit(req, false);
      void pages(req, res);
    });
    this.server = server;
    this.relay = attachRelay(server, hub, {
      checkOrigin: (origin: string | undefined, req: IncomingMessage) => {
        if (origin === APP_ORIGIN) return true;
        const ok =
          (localHost(req.headers.host) && sameOrigin(origin, req)) ||
          hosts().some((h) => origin === `http://${h}:${this.port}`);
        if (ok) this.visit(req, true);
        return ok;
      },
      connected: (id, { socket }) => {
        this.calls.set(id, { from: plain(socket.remoteAddress), to: plain(socket.localAddress) });
        socket.once('close', () => this.calls.delete(id));
      },
    });
    const tries = [this.options.port, ...Array.from({ length: 10 }, (_, i) => DEFAULT_PORT + i), 0];
    for (const port of tries) {
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen({ port, ...(host && { host }) }, () => {
            server.off('error', reject);
            resolve();
          });
        });
        break;
      } catch (e) {
        if (port === 0) throw e;
      }
    }
    server.on('error', (e) => console.error('LAN server:', e.message));
    const at = server.address();
    this.port = typeof at === 'object' && at ? at.port : 0;
  }

  async stop(): Promise<void> {
    this.server?.close();
    await this.relay?.close();
    this.server?.closeAllConnections();
  }
}
