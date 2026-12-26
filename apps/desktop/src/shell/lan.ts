import { createServer, type IncomingMessage, type Server } from 'node:http';
import { Hub, roomForKey } from '@xrra/core';
import { attachRelay, type Relay, sameOrigin } from '../../../../server/src/relay.ts';
import { createStatic } from '../../../../server/src/static.ts';

export const APP_ORIGIN = 'app://xrra';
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
}

/** Serves the device page on the local network, and carries the messages between devices and this app. */
export class LanServer {
  port = 0;
  private server: Server | null = null;
  private relay: Relay | null = null;

  constructor(private readonly options: LanOptions) {}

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
    const pages = createStatic(webDir);
    const server = createServer((req, res) => {
      // The host window is for this computer only.
      if (req.url?.startsWith('/host')) {
        res.writeHead(404).end();
        return;
      }
      void pages(req, res);
    });
    this.server = server;
    this.relay = attachRelay(server, hub, {
      checkOrigin: (origin: string | undefined, req: IncomingMessage) =>
        origin === APP_ORIGIN || sameOrigin(origin, req) || hosts().some((h) => origin === `http://${h}:${this.port}`),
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
