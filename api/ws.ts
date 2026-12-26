// Vercel Function serving `/api/ws` (https://vercel.com/docs/functions/websockets).
// Core is imported by path: Vercel rewrites relative `.ts` imports but not a package that exports `.ts` files.
import { createServer } from 'node:http';
import { Hub } from '../packages/core/src/hub/hub.ts';
import { RedisBackplane } from '../server/src/redis.ts';
import { attachRelay } from '../server/src/relay.ts';

const redis = process.env.REDIS_URL ? new RedisBackplane(process.env.REDIS_URL) : undefined;
const warning = redis
  ? undefined
  : 'REDIS_URL is not set: the computer and the device can land on different instances and never see each other.';
if (warning) console.warn(warning);

const server = createServer((_req, res) => {
  res.writeHead(426, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Upgrade: 'websocket' });
  res.end(JSON.stringify({ error: 'WebSocket endpoint', warning, ...(redis ? { redis: redis.ready } : {}) }));
});

attachRelay(server, new Hub(redis ? { backplane: redis } : {}), { trustProxy: true });

export default server;
