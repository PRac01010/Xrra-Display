import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hub } from '../../packages/core/src/hub/hub.ts';
import { RedisBackplane } from './redis.ts';
import { attachRelay } from './relay.ts';
import { createStatic } from './static.ts';

const env = process.env;
const port = Number(env.PORT || 8080);
const trustProxy = env.TRUST_PROXY === '1' || env.TRUST_PROXY === 'true';
// Same relative depth from src/ and dist/.
const webDir = env.WEB_DIR || fileURLToPath(new URL('../../apps/web/dist', import.meta.url));
if (!existsSync(join(webDir, 'index.html'))) {
  console.warn(`No web build at ${webDir}: pages will be 404. Run "npm run build -w @xrra/web" or set WEB_DIR.`);
}

const redis = env.REDIS_URL ? new RedisBackplane(env.REDIS_URL) : undefined;
const serveStatic = createStatic(webDir, { trustProxy });

const server = createServer((req, res) => {
  if (req.url?.split('?', 1)[0] !== '/healthz') return void serveStatic(req, res);
  // Stays 200 while Redis is away: restarting this process would not bring it back.
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ ok: true, ...(redis ? { redis: redis.ready } : {}) }));
});

const relay = attachRelay(server, new Hub(redis ? { backplane: redis } : {}), { trustProxy });

server.on('error', (error) => {
  console.error(error.message);
  process.exit(1);
});
server.listen(port, env.HOST || undefined, () => console.log(`Xrra relay listening on port ${port}`));

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(1), 5000).unref();
  server.close();
  await relay.close();
  server.closeAllConnections();
  redis?.close();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
