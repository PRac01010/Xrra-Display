import nacl from 'tweetnacl';
import { fromB64, fromUtf8, toB64, utf8 } from '../bytes.ts';

export class ChannelError extends Error {
  override name = 'ChannelError';
}

/** 24-byte secretbox nonce carrying the message counter. Each direction has its own key. */
function nonceFor(counter: number, kind: number): Uint8Array {
  const n = new Uint8Array(24);
  n[0] = kind;
  new DataView(n.buffer).setUint32(8, Math.floor(counter / 0x100000000));
  new DataView(n.buffer).setUint32(12, counter >>> 0);
  return n;
}

const TEXT = 1;
const BINARY = 2;
const HEADER = 8;

/**
 * Sealed, ordered messages in both directions (XSalsa20-Poly1305).
 *
 * Counters only move forward, so a relay can drop messages but can never replay, reorder, forge or
 * reflect them. Gaps are allowed: the relay may shed video frames under load.
 */
export class SecureChannel {
  private sent = 0;
  private receivedText = 0;
  private receivedBinary = 0;

  constructor(
    private readonly sendKey: Uint8Array,
    private readonly receiveKey: Uint8Array,
  ) {}

  private sealRaw(kind: number, plain: Uint8Array): Uint8Array {
    const counter = ++this.sent;
    const box = nacl.secretbox(plain, nonceFor(counter, kind), this.sendKey);
    const out = new Uint8Array(HEADER + box.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, Math.floor(counter / 0x100000000));
    view.setUint32(4, counter >>> 0);
    out.set(box, HEADER);
    return out;
  }

  private openRaw(kind: number, sealed: Uint8Array): Uint8Array {
    if (sealed.length < HEADER + nacl.secretbox.overheadLength) throw new ChannelError('message too short');
    const view = new DataView(sealed.buffer, sealed.byteOffset, sealed.byteLength);
    const counter = view.getUint32(0) * 0x100000000 + view.getUint32(4);
    const last = kind === TEXT ? this.receivedText : this.receivedBinary;
    if (counter <= last) throw new ChannelError('replayed or out-of-order message');
    const plain = nacl.secretbox.open(sealed.subarray(HEADER), nonceFor(counter, kind), this.receiveKey);
    if (!plain) throw new ChannelError('message failed authentication');
    // Only advance once authenticated, otherwise a forged counter could mute the channel.
    if (kind === TEXT) this.receivedText = counter;
    else this.receivedBinary = counter;
    return plain;
  }

  seal(text: string): string {
    return toB64(this.sealRaw(TEXT, utf8(text)));
  }

  open(sealed: string): string {
    let bytes: Uint8Array;
    try {
      bytes = fromB64(sealed);
    } catch {
      throw new ChannelError('malformed message');
    }
    return fromUtf8(this.openRaw(TEXT, bytes));
  }

  sealBytes(plain: Uint8Array): Uint8Array {
    return this.sealRaw(BINARY, plain);
  }

  openBytes(sealed: Uint8Array): Uint8Array {
    return this.openRaw(BINARY, sealed);
  }
}
