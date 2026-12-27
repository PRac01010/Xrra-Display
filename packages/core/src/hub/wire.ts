import { sha256 } from '@noble/hashes/sha2.js';
import { concat, fromB64, toBase32, utf8 } from '../bytes.ts';

/** Messages between a client (host app or device page) and the relay. The relay never sees inside `d`. */
export type HubIn =
  | { t: 'host'; v: 1; key: string; code?: string }
  | { t: 'join'; v: 1; room: string }
  | { t: 'msg'; to?: string; d: string }
  | { t: 'ping' };

export type HubErrorCode =
  'version' | 'bad-message' | 'rate' | 'too-big' | 'replaced' | 'bad-key' | 'code-taken' | 'full';

export type HubOut =
  | { t: 'ok'; self: string; room: string; media: boolean }
  | { t: 'peer'; id: string; on: boolean }
  | { t: 'host'; on: boolean }
  | { t: 'msg'; from: string; d: string }
  | { t: 'err'; code: HubErrorCode }
  | { t: 'pong' };

export const MAX_TEXT = 128 * 1024;
export const MAX_BINARY = 8 * 1024 * 1024;

/** A room is named by the hash of a key only its host holds, so nobody else can claim it. */
export function roomForKey(key: string): string {
  const raw = fromB64(key);
  if (raw.length !== 32) throw new Error('host key must be 32 bytes');
  return toBase32(sha256(concat(utf8('xrra-room-1'), raw)).slice(0, 15));
}

export function parseHubIn(text: string): HubIn | null {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof m !== 'object' || m === null) return null;
  switch (m.t) {
    case 'ping':
      return { t: 'ping' };
    case 'msg':
      if (typeof m.d !== 'string') return null;
      if (m.to !== undefined && typeof m.to !== 'string') return null;
      return m.to === undefined ? { t: 'msg', d: m.d } : { t: 'msg', to: m.to, d: m.d };
    case 'host':
      if (m.v !== 1 || typeof m.key !== 'string') return null;
      if (m.code !== undefined && !(typeof m.code === 'string' && /^[0-9A-Z]{6,12}$/.test(m.code))) return null;
      return m.code === undefined ? { t: 'host', v: 1, key: m.key } : { t: 'host', v: 1, key: m.key, code: m.code };
    case 'join':
      if (m.v !== 1 || typeof m.room !== 'string' || m.room.length > 32) return null;
      return { t: 'join', v: 1, room: m.room };
    default:
      return null;
  }
}

/** Host-to-device media frame: [1][peer id length][peer id][payload]. */
export function frameFor(peer: string, payload: Uint8Array): Uint8Array {
  const id = utf8(peer);
  return concat(new Uint8Array([1, id.length]), id, payload);
}

export function readFrame(data: Uint8Array): { peer: string; payload: Uint8Array } | null {
  if (data.length < 2 || data[0] !== 1) return null;
  const n = data[1] as number;
  if (data.length < 2 + n) return null;
  let peer = '';
  for (let i = 0; i < n; i++) peer += String.fromCharCode(data[2 + i] as number);
  return { peer, payload: data.subarray(2 + n) };
}
