import type { InputEvent } from '@xrra/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceInput } from '../src/device/input.ts';

type Listener = (e: object) => void;
class Target {
  readonly on = new Map<string, Listener[]>();
  value = '';
  addEventListener(type: string, fn: Listener): void {
    this.on.set(type, [...(this.on.get(type) ?? []), fn]);
  }
  removeEventListener(): void {}
  setPointerCapture(): void {}
  setSelectionRange(): void {}
  fire(type: string, e: object = {}): void {
    for (const fn of this.on.get(type) ?? []) fn({ type, preventDefault: vi.fn(), ...e });
  }
}

const IPAD =
  'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36';

let sent: Array<{ e: InputEvent; fast: boolean }>;
let win: Target;
let surface: Target;
let field: Target;
let doc: Target & { activeElement: unknown };
let clock: number;

async function make(ua: string, hostOs: 'mac' | 'windows', touch = false): Promise<DeviceInput> {
  vi.resetModules();
  sent = [];
  clock = 10_000;
  surface = new Target();
  field = new Target();
  win = Object.assign(new Target(), { PointerEvent: class {}, innerHeight: 800 });
  doc = Object.assign(new Target(), { activeElement: null });
  vi.stubGlobal('window', win);
  vi.stubGlobal('location', new URL('http://192.168.1.4:7575/'));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('document', doc);
  vi.stubGlobal('navigator', { userAgent: ua, maxTouchPoints: 5, platform: '' });
  vi.stubGlobal('performance', { now: () => clock });
  const { DeviceInput } = await import('../src/device/input.ts');
  const input = new DeviceInput({
    surface: surface as never,
    field: field as never,
    picture: () => ({ x: 0, y: 0, w: 1000, h: 1000 }),
    send: (events, fast) => sent.push(...events.map((e) => ({ e, fast }))),
    hold: () => {},
    menu: () => {},
    tapped: () => {},
    modifiers: () => {},
  });
  input.configure({
    touch: 'direct',
    drag: 'scroll',
    keyboard: true,
    caps: { extend: true, input: true, touch, pen: touch, audio: false },
    hostOs,
  });
  input.pause(false);
  return input;
}
const key = (code: string, k: string, o: object = {}) => ({
  ...{ code, key: k, keyCode: 1, isComposing: false, ctrlKey: false, metaKey: false, altKey: false },
  getModifierState: () => false,
  ...o,
});
const keys = () => sent.flatMap(({ e }) => (e.k === 'k' ? [`${e.d ? '+' : '-'}${e.c}`] : e.k === 'x' ? [e.s] : []));
const type = (text: string) => {
  field.value += text;
  field.fire('input');
};
const pointer = (pointerType: string, o: object = {}) => ({
  ...{ pointerType, pointerId: 1, clientX: 100, clientY: 100, buttons: 1, pressure: 0.5, tiltX: 0, tiltY: 0 },
  ...o,
});

beforeEach(() => vi.unstubAllGlobals());

describe('keyboard', () => {
  it('trusts the text field, not the keys iOS invents for its on-screen keyboard', async () => {
    await make(IPAD, 'windows');
    doc.activeElement = field;
    field.fire('focus');
    for (const [code, ch] of [
      ['Digit1', '!'],
      ['Unidentified', 'é'],
      ['KeyA', 'a'],
    ] as const) {
      win.fire('keydown', key(code, ch));
      type(ch);
      win.fire('keyup', key(code, ch));
    }
    win.fire('keydown', key('Enter', 'Enter'));
    win.fire('keyup', key('Enter', 'Enter'));
    expect(keys()).toEqual(['!', 'é', 'a', '+Enter', '-Enter']);
  });
  it('deletes nothing when text arrives before the browser reported the focus', async () => {
    await make(IPAD, 'windows');
    doc.activeElement = field;
    type('G');
    expect(keys()).toEqual(['G']);
  });
  it('swaps Cmd and Ctrl for a real keyboard, but not for the keys on our own bar', async () => {
    const input = await make(IPAD, 'windows');
    win.fire('keydown', key('MetaLeft', 'Meta', { metaKey: true }));
    win.fire('keyup', key('MetaLeft', 'Meta'));
    expect(keys()).toEqual(['+ControlLeft', '-ControlLeft']);
    sent = [];
    input.tap('ControlLeft');
    input.tap('KeyC');
    expect(keys()).toEqual(['+ControlLeft', '+KeyC', '-KeyC', '-ControlLeft']);
  });
  it('releases letters that were still down when Cmd was pressed, because iPads never report it', async () => {
    await make(IPAD, 'mac');
    win.fire('keydown', key('KeyA', 'a'));
    win.fire('keydown', key('MetaLeft', 'Meta', { metaKey: true }));
    win.fire('keydown', key('KeyS', 's', { metaKey: true }));
    win.fire('keyup', key('MetaLeft', 'Meta'));
    expect(keys()).toEqual(['+KeyA', '+MetaLeft', '-KeyA', '+KeyS', '-KeyS', '-MetaLeft']);
  });
  it('presses Caps Lock whenever its state changes, however the browser reports it', async () => {
    await make(IPAD, 'windows');
    const caps = (type: string, on: boolean) =>
      win.fire(type, key('CapsLock', 'CapsLock', { getModifierState: () => on }));
    caps('keydown', true);
    caps('keyup', false);
    expect(keys()).toEqual(['+CapsLock', '-CapsLock', '+CapsLock', '-CapsLock']);
    sent = [];
    for (const on of [true, false]) {
      caps('keydown', on);
      caps('keyup', on);
    }
    expect(keys()).toEqual(['+CapsLock', '-CapsLock', '+CapsLock', '-CapsLock']);
  });
  it('lets go of a latched Ctrl when text follows that has no key', async () => {
    const input = await make(ANDROID, 'windows');
    field.fire('focus');
    input.tap('ControlLeft');
    type('hello');
    expect(keys()).toEqual(['+ControlLeft', '-ControlLeft', 'hello']);
  });
});

describe('pointers', () => {
  it('sends nothing that could overtake a click', async () => {
    await make(ANDROID, 'windows');
    const mouse = (type: string, buttons: number) => surface.fire(type, pointer('mouse', { buttons }));
    mouse('pointermove', 0);
    mouse('pointerdown', 1);
    mouse('pointerup', 0);
    clock += 100;
    mouse('pointermove', 0);
    clock += 1000;
    mouse('pointermove', 0);
    expect(sent.map((s) => s.fast)).toEqual([true, false, false, false, true]);
  });
  it('takes a palm back when the pen lands', async () => {
    await make(IPAD, 'windows', true);
    surface.fire('pointerdown', pointer('touch'));
    surface.fire('pointerdown', pointer('pen', { pointerId: 2 }));
    expect(sent.map(({ e }) => (e.k === 't' ? [e.p.length, e.c] : e.k))).toEqual([[1, undefined], [0, true], 'p']);
  });
  it('knows a pen is down while its side button is held', async () => {
    await make(ANDROID, 'windows', true);
    surface.fire('pointerdown', pointer('pen', { buttons: 2 }));
    surface.fire('pointermove', pointer('pen', { buttons: 2, pressure: 0 }));
    expect(sent.map(({ e }) => e.k === 'p' && [e.d, e.b])).toEqual([
      [true, true],
      [false, true],
    ]);
  });
});
