import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStatic, securityHeaders } from '../src/static.ts';

const base = mkdtempSync(join(tmpdir(), 'xrra-static-'));
const root = join(base, 'web');
let server: Server;
let port = 0;

/** Sends the path exactly as written; `fetch` would normalise away the attacks. */
function get(path: string, method = 'GET', headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>(
    (resolve, reject) => {
      request({ port, host: '127.0.0.1', path, method, headers }, (res) => {
        let body = '';
        res.on('data', (c) => {
          body += c;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      })
        .on('error', reject)
        .end();
    },
  );
}

beforeAll(async () => {
  mkdirSync(join(root, 'assets'), { recursive: true });
  writeFileSync(join(root, 'index.html'), '<p>device</p>');
  writeFileSync(join(root, 'host.html'), '<p>host</p>');
  writeFileSync(join(root, 'assets', 'app-1a2b.js'), 'export {}');
  writeFileSync(join(root, '.env'), 'SECRET');
  writeFileSync(join(base, 'secret.txt'), 'SECRET');
  symlinkSync(join(base, 'secret.txt'), join(root, 'leak.txt'));
  symlinkSync(base, join(root, 'up'));
  server = createServer(createStatic(root, { trustProxy: true }));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.close();
  rmSync(base, { recursive: true, force: true });
});

describe('static files', () => {
  it('serves the two pages and hashed assets with the right types and caching', async () => {
    expect(await get('/')).toMatchObject({ status: 200, body: '<p>device</p>' });
    const host = await get('/host?x=1');
    expect(host).toMatchObject({ status: 200, body: '<p>host</p>' });
    expect(host.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(host.headers['cache-control']).toBe('no-cache');
    const js = await get('/assets/app-1a2b.js');
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(js.headers['content-length']).toBe('9');
  });

  it('revalidates and answers HEAD without a body', async () => {
    const first = await get('/');
    const etag = first.headers.etag as string;
    expect((await get('/', 'GET', { 'if-none-match': etag })).status).toBe(304);
    const modified = first.headers['last-modified'] as string;
    expect((await get('/', 'GET', { 'if-modified-since': modified })).status).toBe(304);
    expect((await get('/', 'GET', { 'if-none-match': '"other"' })).status).toBe(200);
    const head = await get('/', 'HEAD');
    expect(head).toMatchObject({ status: 200, body: '' });
    expect(head.headers['content-length']).toBe('13');
    expect((await get('/', 'POST')).status).toBe(405);
  });

  it.each([
    '/../secret.txt',
    '/%2e%2e/secret.txt',
    '/..%2fsecret.txt',
    '/assets/..%2f..%2fsecret.txt',
    '/assets/%2e%2e%2f%2e%2e%2fsecret.txt',
    '/..%5csecret.txt',
    `/${encodeURIComponent(join(base, 'secret.txt'))}`,
    `/${join(base, 'secret.txt')}`,
    '/index.html%00.js',
    '/%E0%A4%A',
    '/leak.txt',
    '/up/secret.txt',
    '/.env',
    '/C:/x',
    '/assets',
    '/assets/',
    '/nope.js',
  ])('refuses %s', async (path) => {
    expect(await get(path)).toMatchObject({ status: 404, body: 'Not found\n' });
  });

  it('sends security headers, and HSTS only behind https', async () => {
    for (const path of ['/', '/nope']) {
      const res = await get(path);
      expect(res.headers['content-security-policy']).toContain("script-src 'self';");
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['permissions-policy']).toContain('display-capture=(self)');
      expect(res.headers['strict-transport-security']).toBeUndefined();
    }
    const secure = await get('/', 'GET', { 'x-forwarded-proto': 'https' });
    expect(secure.headers['strict-transport-security']).toBe('max-age=31536000');
  });

  it('matches the headers Vercel is told to send', () => {
    const config = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'));
    const sent = config.headers[0].headers.map((h: { key: string; value: string }) => [h.key, h.value]);
    expect(Object.fromEntries(sent)).toEqual(securityHeaders(true));
  });
});
