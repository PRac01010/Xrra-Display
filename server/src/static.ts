// Only node:* imports: the desktop app reuses this for its LAN server.
import { type FileHandle, open, realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, extname, join, sep } from 'node:path';
import { pipeline } from 'node:stream';

export interface StaticOptions {
  /** Believe `X-Forwarded-Proto` (only set this behind a reverse proxy you control). */
  trustProxy?: boolean;
  /** Lower-case names of files that exist but are not for visitors. */
  hidden?: readonly string[];
}

export type StaticHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src blob: 'self'",
  "connect-src 'self' ws: wss:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export function securityHeaders(https: boolean): Record<string, string> {
  return {
    'Content-Security-Policy': CSP,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Permissions-Policy':
      'display-capture=(self), fullscreen=(self), screen-wake-lock=(self), autoplay=(self), clipboard-write=(self), ' +
      'camera=(), microphone=(), geolocation=()',
    ...(https ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
  };
}

/** Path segments under the web root, or null for anything that is not a plain relative file name. */
function segments(url: string): string[] | null {
  let path: string;
  try {
    path = decodeURIComponent(url.split(/[?#]/, 1)[0] ?? '');
  } catch {
    return null;
  }
  if (!path.startsWith('/') || path.includes('\0') || path.includes('\\')) return null;
  if (path === '/') return ['index.html'];
  const parts = path.slice(1).split('/');
  // Leading dot covers `.`, `..` and dotfiles; a colon is a drive or stream name on Windows.
  if (parts.some((p) => p === '' || p.startsWith('.') || p.includes(':'))) return null;
  return parts;
}

async function openInside(
  dir: string,
  parts: string[],
  hidden: readonly string[],
): Promise<{ handle: FileHandle; name: string } | null> {
  const last = parts[parts.length - 1] as string;
  const names = extname(last) ? [parts] : [parts, [...parts.slice(0, -1), `${last}.html`]];
  for (const name of names) {
    let handle: FileHandle | undefined;
    try {
      const root = await realpath(dir);
      const file = await realpath(join(root, ...name));
      if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) return null;
      // Compared after the system resolved it, so no other spelling of the name gets through.
      const plain = basename(file)
        .toLowerCase()
        .replace(/[. ]+$/, '');
      if (hidden.includes(plain)) return null;
      handle = await open(file, 'r');
      if ((await handle.stat()).isFile()) return { handle, name: name[name.length - 1] as string };
    } catch {}
    await handle?.close();
  }
  return null;
}

export function createStatic(dir: string, options: StaticOptions = {}): StaticHandler {
  return async (req, res) => {
    const https =
      (req.socket as { encrypted?: boolean }).encrypted === true ||
      (options.trustProxy === true && req.headers['x-forwarded-proto'] === 'https');
    for (const [k, v] of Object.entries(securityHeaders(https))) res.setHeader(k, v);

    const plain = (status: number, text: string) => {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : text);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return plain(405, 'Method not allowed\n');
    }
    const parts = segments(req.url ?? '');
    const found = parts && (await openInside(dir, parts, options.hidden ?? []));
    if (!parts || !found) return plain(404, 'Not found\n');
    const { handle, name } = found;

    try {
      const info = await handle.stat();
      const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
      const headers = {
        'Content-Type': TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream',
        'Cache-Control': parts[0] === 'assets' ? 'public, max-age=31536000, immutable' : 'no-cache',
        ETag: etag,
        'Last-Modified': info.mtime.toUTCString(),
      };
      const match = req.headers['if-none-match'];
      const since = Date.parse(req.headers['if-modified-since'] ?? '');
      const fresh = match
        ? match.split(',').some((t) => t.trim() === etag)
        : since >= Math.floor(info.mtimeMs / 1000) * 1000;
      if (fresh) {
        res.writeHead(304, headers);
        res.end();
      } else {
        res.writeHead(200, { ...headers, 'Content-Length': info.size });
        if (req.method === 'HEAD' || info.size === 0) res.end();
        else {
          // The stream takes over the handle and closes it. `end` keeps a growing file within Content-Length.
          pipeline(handle.createReadStream({ end: info.size - 1 }), res, () => {});
          return;
        }
      }
    } catch {
      res.destroy();
    }
    await handle.close();
  };
}
