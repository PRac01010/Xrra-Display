import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PREFS,
  KEY_CODES,
  nativeKey,
  packRelayFrame,
  parseDeviceMsg,
  parseHostMsg,
  translateKey,
  unpackRelayFrame,
} from '../src/index.ts';

const d = (v: unknown) => parseDeviceMsg(JSON.stringify(v));

describe('messages', () => {
  const hello = {
    t: 'hello',
    v: 1,
    id: 'abc',
    name: 'iPad',
    kind: 'tablet',
    os: 'iPadOS',
    browser: 'Safari',
    screen: { w: 1194, h: 834, dpr: 2 },
    caps: { rtc: true, decoders: [], touch: 5, apple: true },
    page: 'one',
  };
  it('keeps known fields and drops unknown ones', () => {
    expect(d({ ...hello, future: 1 })).toEqual(hello);
  });
  it.each([
    [{}],
    [{ t: 'nope' }],
    [{ t: 'constructor' }],
    [{ t: '__proto__' }],
    [{ ...hello, screen: { w: 1e9, h: 1, dpr: 1 } }],
    [{ ...hello, name: 'x'.repeat(81) }],
    [{ ...hello, kind: 'fridge' }],
    [{ t: 'input', e: [{ k: 'm', n: 1, x: 'a', y: 0, b: 0 }] }],
    [{ t: 'input', e: [{ k: 'm', n: 1, x: 0, y: 0, b: 64 }] }],
    [{ t: 'input', e: Array(300).fill({ k: 'u', n: 1 }) }],
    [{ t: 'input', e: [{ k: 'k', n: 1.5, c: 'KeyA', d: true }] }],
    [[]],
    [null],
    ['x'],
  ])('rejects %j', (v) => {
    expect(() => d(v)).toThrow();
  });
  it('clamps coordinates instead of dropping the event, and refuses NaN', () => {
    expect(d({ t: 'input', e: [{ k: 'm', n: 1, x: 1.2, y: -3, b: 1 }] })).toEqual({
      t: 'input',
      e: [{ k: 'm', n: 1, x: 1, y: 0, b: 1 }],
    });
    expect(() => parseDeviceMsg('{"t":"input","e":[{"k":"m","n":1,"x":null,"y":0,"b":0}]}')).toThrow();
  });
  it('a preference patch contains only what was sent', () => {
    expect(d({ t: 'prefs', patch: { fps: 30, bogus: 1 } })).toEqual({ t: 'prefs', patch: { fps: 30 } });
    expect(() => d({ t: 'prefs', patch: { fps: 'fast' } })).toThrow();
  });
  it('parses host messages', () => {
    const caps = { extend: true, input: true, touch: false, pen: false, audio: false };
    expect(parseHostMsg(JSON.stringify({ t: 'prefs', prefs: DEFAULT_PREFS, displays: [], caps }))).toMatchObject({
      t: 'prefs',
    });
    expect(() => parseHostMsg('{"t":"hello"}')).toThrow();
  });
  it('round-trips relay frames', () => {
    const f = { kind: 'delta' as const, gen: 7, frame: 4_000_000_000, data: new Uint8Array([1, 2, 3]) };
    expect(unpackRelayFrame(packRelayFrame(f))).toEqual(f);
    const piece = { ...f, kind: 'piece' as const, y: 1024 };
    expect(unpackRelayFrame(packRelayFrame(piece))).toEqual(piece);
    expect(unpackRelayFrame(new Uint8Array(5))).toBeNull();
    expect(unpackRelayFrame(new Uint8Array(20).fill(9))).toBeNull();
  });
});

describe('keymap', () => {
  it('has no two keys sharing a native code on any system', () => {
    for (const os of ['mac', 'windows', 'linux'] as const) {
      const seen = KEY_CODES.map((c) => nativeKey(c, os)).filter((v) => v !== null);
      expect(new Set(seen).size).toBe(seen.length);
    }
  });
  it('spot checks against the platform headers', () => {
    expect(nativeKey('KeyA', 'linux')).toBe(38);
    expect(nativeKey('KeyA', 'mac')).toBe(0);
    expect(nativeKey('ArrowUp', 'windows')).toBe(0x148);
    expect(nativeKey('toString', 'windows')).toBeNull();
  });
  it('swaps Cmd and Ctrl only when the two sides disagree', () => {
    expect(translateKey('MetaLeft', true, 'windows')).toBe('ControlLeft');
    expect(translateKey('ControlLeft', false, 'mac')).toBe('MetaLeft');
    expect(translateKey('MetaLeft', true, 'mac')).toBe('MetaLeft');
    expect(translateKey('ControlLeft', false, 'windows')).toBe('ControlLeft');
    expect(translateKey('KeyC', true, 'windows')).toBe('KeyC');
  });
});

it('understands messages without functions that older iPads do not have', () => {
  const { hasOwn } = Object;
  Object.assign(Object, { hasOwn: undefined });
  let got: unknown;
  try {
    got = parseHostMsg('{"t":"pending"}');
  } finally {
    Object.assign(Object, { hasOwn });
  }
  expect(got).toEqual({ t: 'pending' });
});
