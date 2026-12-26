import { describe, expect, it } from 'vitest';
import {
  concat,
  DeviceHandshake,
  fromB64,
  HostHandshake,
  inviteId,
  normalizeCode,
  type OfferMsg,
  parseHandshake,
  randomBytes,
  randomCode,
  SecureChannel,
  toB64,
  toBase32,
} from '../src/index.ts';

function pair(mode: 'psk' | 'sas', devicePsk?: Uint8Array, hostPsk?: Uint8Array) {
  const d = new DeviceHandshake(mode, mode === 'psk' ? 'id' : '', devicePsk);
  const h = new HostHandshake(d.offer, hostPsk);
  const df = d.finish(h.reply, '{"hello":1}');
  const hf = h.finish(df.reveal);
  return { df, hf };
}

describe('bytes', () => {
  it('round-trips base64url at every length', () => {
    for (let n = 0; n < 70; n++) {
      const b = randomBytes(n);
      expect(toB64(b)).toBe(Buffer.from(b).toString('base64url'));
      expect([...fromB64(toB64(b))]).toEqual([...b]);
    }
  });
  it.each(['A', 'AB=', 'A+/A', 'AB', 'AAB\n'])('rejects non-canonical base64url %j', (s) => {
    expect(() => fromB64(s)).toThrow();
  });
  it('normalizes codes the way people type them', () => {
    expect(normalizeCode(' k7o-2il ')).toBe('K70211');
    expect(randomCode(8)).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(toBase32(new Uint8Array([255, 255, 255, 255, 255]))).toBe('ZZZZZZZZ');
  });
});

describe('handshake', () => {
  it('sas: both sides derive the same six digits and working channels', () => {
    const { df, hf } = pair('sas');
    expect(df.sas).toMatch(/^\d{6}$/);
    expect(df.sas).toBe(hf.sas);
    expect(hf.first).toBe('{"hello":1}');
    expect(df.channel.open(hf.channel.seal('héllo ✓'))).toBe('héllo ✓');
    expect(hf.channel.open(df.channel.seal('back'))).toBe('back');
  });

  it('psk: succeeds with the shared secret and fails with any other', () => {
    const psk = randomBytes(32);
    expect(pair('psk', psk, psk).hf.first).toBe('{"hello":1}');
    expect(() => pair('psk', psk, randomBytes(32))).toThrow(/authentication/);
  });

  it('rejects a device that changes its key after seeing the host key', () => {
    const d = new DeviceHandshake('sas');
    const h = new HostHandshake(d.offer);
    const other = new DeviceHandshake('sas').finish(h.reply, 'x').reveal;
    expect(() => h.finish(other)).toThrow(/commitment/);
  });

  it('a relay in the middle produces different numbers on the two screens', () => {
    let matches = 0;
    for (let i = 0; i < 25; i++) {
      const device = new DeviceHandshake('sas');
      const evilHost = new HostHandshake(device.offer);
      const a = device.finish(evilHost.reply, 'x');
      const evilDevice = new DeviceHandshake('sas');
      const host = new HostHandshake(evilDevice.offer);
      const b = host.finish(evilDevice.finish(host.reply, 'x').reveal);
      if (a.sas === b.sas) matches++;
    }
    expect(matches).toBe(0);
  });

  it('a tampered mode or pid breaks authentication (no downgrade)', () => {
    const psk = randomBytes(32);
    const d = new DeviceHandshake('psk', 'invite', psk);
    const tampered: OfferMsg = { ...d.offer, mode: 'sas', pid: '' };
    const h = new HostHandshake(tampered);
    expect(() => h.finish(d.finish(h.reply, 'x').reveal)).toThrow(/authentication/);
  });

  it('rejects low-order public keys', () => {
    const d = new DeviceHandshake('sas');
    expect(() => d.finish({ h: 2, to: '', e: toB64(new Uint8Array(32)), n: toB64(randomBytes(16)) }, 'x')).toThrow(
      /invalid/,
    );
  });

  it('a handshake cannot be finished twice', () => {
    const d = new DeviceHandshake('sas');
    const h = new HostHandshake(d.offer);
    const { reveal } = d.finish(h.reply, 'x');
    h.finish(reveal);
    expect(() => h.finish(reveal)).toThrow(/already/);
    expect(() => d.finish(h.reply, 'x')).toThrow(/already/);
  });

  it.each([null, 1, {}, { h: 9 }, { h: 1, v: 2 }, { h: 1, v: 1, mode: 'x' }, { h: 0, err: 'nope' }, { h: 3 }])(
    'parseHandshake rejects %j',
    (v) => {
      expect(() => parseHandshake(v)).toThrow();
    },
  );

  it('invite id does not depend on anything but the secret', () => {
    const s = randomBytes(32);
    expect(inviteId(s)).toBe(inviteId(s));
    expect(inviteId(s)).not.toBe(inviteId(randomBytes(32)));
  });
});

describe('secure channel', () => {
  const link = () => {
    const a = randomBytes(32);
    const b = randomBytes(32);
    return [new SecureChannel(a, b), new SecureChannel(b, a)] as const;
  };

  it('refuses replays, reordering and reflection but tolerates loss', () => {
    const [x, y] = link();
    const m1 = x.seal('1');
    const m2 = x.seal('2');
    const m3 = x.seal('3');
    expect(y.open(m1)).toBe('1');
    expect(() => y.open(m1)).toThrow(/replayed/);
    expect(y.open(m3)).toBe('3');
    expect(() => y.open(m2)).toThrow(/replayed/);
    expect(() => x.open(x.seal('4'))).toThrow(/authentication/);
  });

  it('a forged counter cannot mute the channel', () => {
    const [x, y] = link();
    const forged = fromB64(x.seal('a'));
    forged[3] = 0xff;
    expect(() => y.open(toB64(forged))).toThrow(/authentication/);
    expect(y.open(x.seal('still works'))).toBe('still works');
  });

  it('keeps text and binary separate, so neither can stand in for the other', () => {
    const [x, y] = link();
    const frame = x.sealBytes(new Uint8Array([1, 2, 3]));
    expect(() => y.open(toB64(frame))).toThrow(/authentication/);
    const text = x.seal('late');
    expect([...y.openBytes(frame)]).toEqual([1, 2, 3]);
    expect(y.open(text)).toBe('late');
  });

  it('any flipped bit is detected', () => {
    const [x, y] = link();
    const sealed = x.sealBytes(new Uint8Array([9, 9, 9]));
    for (let i = 0; i < sealed.length; i++) {
      const bad = concat(sealed);
      bad[i] = (bad[i] as number) ^ 1;
      expect(() => y.openBytes(bad)).toThrow();
    }
    expect(y.openBytes(sealed).length).toBe(3);
  });
});
