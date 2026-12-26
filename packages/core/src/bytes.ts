/** Byte helpers with no DOM or Node dependency, so they run on every receiver. */

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_INV: Record<string, number> = {};
for (let i = 0; i < B64.length; i++) B64_INV[B64.charAt(i)] = i;

/** Unpadded base64url. */
export function toB64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] as number;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += B64.charAt(a >> 2) + B64.charAt(((a & 3) << 4) | ((b ?? 0) >> 4));
    if (b !== undefined) out += B64.charAt(((b & 15) << 2) | ((c ?? 0) >> 6));
    if (c !== undefined) out += B64.charAt(c & 63);
  }
  return out;
}

/** Strict inverse of {@link toB64}: throws on any character or length it would not produce. */
export function fromB64(text: string): Uint8Array {
  if (text.length % 4 === 1) throw new Error('bad base64url length');
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < text.length; i++) {
    const v = B64_INV[text.charAt(i)];
    if (v === undefined) throw new Error('bad base64url character');
    acc = ((acc << 6) | v) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  if (bits > 0 && (acc & ((1 << bits) - 1)) !== 0) throw new Error('non-canonical base64url');
  return out;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function fromUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/** Length-independent only in content, which is all we need: every caller compares fixed sizes. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

export function randomBytes(n: number): Uint8Array {
  // getRandomValues, unlike crypto.subtle, is available on plain-http LAN pages.
  return crypto.getRandomValues(new Uint8Array(n));
}

/** `Object.hasOwn` is missing on iPads before 15.4, which are the ones most likely to have become a spare screen. */
export function hasOwn(o: object, key: string): boolean {
  // biome-ignore lint/suspicious/noPrototypeBuiltins: see above
  return Object.prototype.hasOwnProperty.call(o, key);
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function toBase32(bytes: Uint8Array): string {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CROCKFORD.charAt((acc >> bits) & 31);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += CROCKFORD.charAt((acc << (5 - bits)) & 31);
  return out;
}

/** Short human-typable code. Crockford alphabet: no I, L, O or U to misread. */
export function randomCode(length: number): string {
  let out = '';
  // 32 symbols divide 256 evenly, so masking introduces no bias.
  for (const b of randomBytes(length)) out += CROCKFORD.charAt(b & 31);
  return out;
}

/** Accepts what people actually type: lowercase, spaces, dashes, O for 0, I/L for 1. */
export function normalizeCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}
