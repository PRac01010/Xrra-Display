/**
 * Pairing handshake.
 *
 * Signaling passes through a relay we do not trust, and LAN pages are served over plain http, so
 * everything after this handshake is sealed end to end. WebRTC's own DTLS fingerprints travel
 * inside those sealed messages, which is what authenticates the video and input channels.
 *
 *   device -> host   Offer   commit = SHA256(devicePub || deviceNonce)
 *   host   -> device Reply   hostPub, hostNonce, and the commitment it answers
 *   device -> host   Reveal  devicePub, deviceNonce, sealed first message
 *
 * Two ways to authenticate it:
 *   psk  A secret both sides already share: from a scanned QR code, or saved by an earlier pairing.
 *        It is mixed into the key derivation, so a man in the middle derives different keys.
 *   sas  No shared secret. Both screens show a 6-digit number derived from the transcript and the
 *        person confirms they match. The commitment is sent before the host reveals its key, so an
 *        attacker in the middle cannot compute a match. Searching for one takes many tries, and both
 *        sides allow only one every few seconds, whatever the other side asks for.
 */
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import nacl from 'tweetnacl';
import { concat, equalBytes, fromB64, randomBytes, toB64, utf8 } from '../bytes.ts';
import { SecureChannel } from './channel.ts';

export type PairMode = 'psk' | 'sas';

export interface OfferMsg {
  h: 1;
  v: 1;
  mode: PairMode;
  /** Which shared secret the device intends to use. Empty for sas. */
  pid: string;
  commit: string;
}
export interface ReplyMsg {
  h: 2;
  /** The commitment this answers. On a slow network a reply can arrive after the device has started over. */
  to: string;
  e: string;
  n: string;
}
export interface RevealMsg {
  h: 3;
  e: string;
  n: string;
  box: string;
}
export type RejectReason = 'unknown-device' | 'expired' | 'pairing-closed' | 'busy' | 'denied' | 'version';
export interface RejectMsg {
  h: 0;
  err: RejectReason;
}
export type HandshakeMsg = OfferMsg | ReplyMsg | RevealMsg | RejectMsg;

const REJECT_REASONS: readonly string[] = ['unknown-device', 'expired', 'pairing-closed', 'busy', 'denied', 'version'];
const PUB = 32;
const NONCE = 16;
const ZERO = new Uint8Array(32);

export class HandshakeError extends Error {
  override name = 'HandshakeError';
}

interface Ephemeral {
  pub: Uint8Array;
  secret: Uint8Array;
  nonce: Uint8Array;
}

function ephemeral(): Ephemeral {
  // Drawn from our own randomBytes: tweetnacl's PRNG lookup varies by bundler and context.
  const kp = nacl.box.keyPair.fromSecretKey(randomBytes(32));
  return { pub: kp.publicKey, secret: kp.secretKey, nonce: randomBytes(NONCE) };
}

const commitTo = (pub: Uint8Array, nonce: Uint8Array): Uint8Array => sha256(concat(utf8('xrra-commit-1'), pub, nonce));

function lengthPrefixed(...parts: Uint8Array[]): Uint8Array {
  const framed: Uint8Array[] = [];
  for (const p of parts) framed.push(new Uint8Array([p.length >> 8, p.length & 255]), p);
  return concat(...framed);
}

export interface HandshakeResult {
  channel: SecureChannel;
  /** Six digits to compare. Only meaningful in sas mode. */
  sas: string;
}

interface Transcript {
  mode: PairMode;
  pid: string;
  commit: Uint8Array;
  hostPub: Uint8Array;
  hostNonce: Uint8Array;
  devicePub: Uint8Array;
  deviceNonce: Uint8Array;
}

function derive(role: 'host' | 'device', dh: Uint8Array, psk: Uint8Array, t: Transcript): HandshakeResult {
  // An all-zero result means the peer sent a low-order point to force a predictable key.
  if (equalBytes(dh, ZERO)) throw new HandshakeError('invalid public key');
  const transcript = sha256(
    lengthPrefixed(
      utf8('xrra-handshake-1'),
      utf8(t.mode),
      utf8(t.pid),
      t.commit,
      t.hostPub,
      t.hostNonce,
      t.devicePub,
      t.deviceNonce,
    ),
  );
  const okm = hkdf(sha256, concat(dh, psk), transcript, utf8('xrra-keys-1'), 72);
  const toHost = okm.slice(0, 32);
  const toDevice = okm.slice(32, 64);
  let n = 0;
  // 48 bits reduced mod 10^6 keeps bias far below the 1e-6 guess probability; exact in a double.
  for (let i = 64; i < 70; i++) n = n * 256 + (okm[i] as number);
  const sas = String(n % 1_000_000).padStart(6, '0');
  return {
    channel: role === 'host' ? new SecureChannel(toDevice, toHost) : new SecureChannel(toHost, toDevice),
    sas,
  };
}

function decode(text: unknown, length: number, what: string): Uint8Array {
  if (typeof text !== 'string') throw new HandshakeError(`missing ${what}`);
  let bytes: Uint8Array;
  try {
    bytes = fromB64(text);
  } catch {
    throw new HandshakeError(`malformed ${what}`);
  }
  if (bytes.length !== length) throw new HandshakeError(`wrong ${what} length`);
  return bytes;
}

export function parseHandshake(value: unknown): HandshakeMsg {
  if (typeof value !== 'object' || value === null) throw new HandshakeError('not a handshake message');
  const m = value as Record<string, unknown>;
  switch (m.h) {
    case 0:
      if (typeof m.err !== 'string' || !REJECT_REASONS.includes(m.err)) throw new HandshakeError('bad reject');
      return { h: 0, err: m.err as RejectReason };
    case 1:
      if (m.v !== 1) throw new HandshakeError('version');
      if (m.mode !== 'psk' && m.mode !== 'sas') throw new HandshakeError('bad mode');
      if (typeof m.pid !== 'string' || m.pid.length > 64) throw new HandshakeError('bad pid');
      if (typeof m.commit !== 'string') throw new HandshakeError('bad commit');
      return { h: 1, v: 1, mode: m.mode, pid: m.pid, commit: m.commit };
    case 2:
      return { h: 2, to: String(m.to), e: String(m.e), n: String(m.n) };
    case 3:
      if (typeof m.box !== 'string') throw new HandshakeError('missing box');
      return { h: 3, e: String(m.e), n: String(m.n), box: m.box };
    default:
      throw new HandshakeError('unknown handshake step');
  }
}

/** Public identifier for a QR secret. Reveals nothing about the secret itself. */
export function inviteId(secret: Uint8Array): string {
  return toB64(sha256(concat(utf8('xrra-invite-1'), secret)).slice(0, 12));
}

export class DeviceHandshake {
  readonly offer: OfferMsg;
  private readonly eph = ephemeral();
  private readonly commit: Uint8Array;
  private done = false;

  constructor(
    private readonly mode: PairMode,
    private readonly pid = '',
    private readonly psk: Uint8Array = ZERO,
  ) {
    if (mode === 'psk' && psk.length !== 32) throw new HandshakeError('psk must be 32 bytes');
    this.commit = commitTo(this.eph.pub, this.eph.nonce);
    this.offer = { h: 1, v: 1, mode, pid, commit: toB64(this.commit) };
  }

  /** `first` is sealed into the final handshake message, saving a round trip. */
  finish(reply: ReplyMsg, first: string): HandshakeResult & { reveal: RevealMsg } {
    if (this.done) throw new HandshakeError('handshake already finished');
    this.done = true;
    const hostPub = decode(reply.e, PUB, 'host key');
    const hostNonce = decode(reply.n, NONCE, 'host nonce');
    const result = derive('device', nacl.scalarMult(this.eph.secret, hostPub), this.mode === 'psk' ? this.psk : ZERO, {
      mode: this.mode,
      pid: this.pid,
      commit: this.commit,
      hostPub,
      hostNonce,
      devicePub: this.eph.pub,
      deviceNonce: this.eph.nonce,
    });
    const reveal: RevealMsg = {
      h: 3,
      e: toB64(this.eph.pub),
      n: toB64(this.eph.nonce),
      box: result.channel.seal(first),
    };
    return { ...result, reveal };
  }
}

export class HostHandshake {
  readonly reply: ReplyMsg;
  private readonly eph = ephemeral();
  private readonly commit: Uint8Array;
  private done = false;

  constructor(
    private readonly offer: OfferMsg,
    private readonly psk: Uint8Array = ZERO,
  ) {
    if (offer.mode === 'psk' && psk.length !== 32) throw new HandshakeError('psk must be 32 bytes');
    this.commit = decode(offer.commit, 32, 'commitment');
    this.reply = { h: 2, to: offer.commit, e: toB64(this.eph.pub), n: toB64(this.eph.nonce) };
  }

  /** Throws unless the device kept its commitment and, in psk mode, really knows the secret. */
  finish(reveal: RevealMsg): HandshakeResult & { first: string } {
    if (this.done) throw new HandshakeError('handshake already finished');
    this.done = true;
    const devicePub = decode(reveal.e, PUB, 'device key');
    const deviceNonce = decode(reveal.n, NONCE, 'device nonce');
    if (!equalBytes(commitTo(devicePub, deviceNonce), this.commit)) throw new HandshakeError('commitment mismatch');
    const result = derive(
      'host',
      nacl.scalarMult(this.eph.secret, devicePub),
      this.offer.mode === 'psk' ? this.psk : ZERO,
      {
        mode: this.offer.mode,
        pid: this.offer.pid,
        commit: this.commit,
        hostPub: this.eph.pub,
        hostNonce: this.eph.nonce,
        devicePub,
        deviceNonce,
      },
    );
    return { ...result, first: result.channel.open(reveal.box) };
  }
}
