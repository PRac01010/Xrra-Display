import type { InputEvent } from '@xrra/core';
import { beforeEach, describe, expect, it } from 'vitest';
import { InputRouter, type Target } from '../src/input/router.ts';
import type { Injector } from '../src/input/types.ts';

let log: string[];
let place: Target | null;
const injector = (touchable = false): Injector => ({
  touchable,
  pennable: touchable,
  problem: () => null,
  moveTo: (x, y) => log.push(`to ${x},${y}`),
  moveBy: (x, y) => log.push(`by ${x},${y}`),
  button: (b, d) => log.push(`${d ? '+' : '-'}b${b}`),
  wheel: (x, y, z) => log.push(`wheel ${x},${y}${z ? ' zoom' : ''}`),
  key: (k, d) => log.push(`${d ? '+' : '-'}k${k}`),
  text: (s) => log.push(`text ${s}`),
  touch: (c, x) => log.push(`${x ? 'cancel' : 'touch'} ${c.map((f) => `${f.id}@${f.x},${f.y}`).join(' ')}`),
  pen: (p) => log.push(p ? `pen ${p.x},${p.y} ${p.down}` : 'pen away'),
  dispose: () => {},
});
const make = (o: { touch?: boolean; os?: 'mac' | 'windows' | 'linux' } = {}) =>
  new InputRouter(injector(o.touch), o.os ?? 'windows', () => place);
const m = (n: number, x: number, y: number, b = 0): InputEvent => ({ k: 'm', n, x, y, b });

beforeEach(() => {
  log = [];
  place = { x: 100, y: 50, w: 1000, h: 500, scale: 2 };
});

describe('InputRouter', () => {
  it('maps the picture onto its monitor and never touches the neighbouring one', () => {
    make().handle('a', [m(1, 0, 0), m(2, 0.5, 0.5), m(3, 1, 1)]);
    expect(log).toEqual(['to 100,50', 'to 600,300', 'to 1099,549']);
  });
  it('presses what changed, in the place it happened', () => {
    make().handle('a', [m(1, 0, 0, 1), m(2, 0, 0, 3), m(3, 0, 0, 2), m(4, 0, 0, 0)]);
    expect(log.filter((l) => l.includes('b'))).toEqual(['+b1', '+b2', '-b1', '-b2']);
  });
  it('ignores moves that arrive late, so a finished drag cannot start again', () => {
    make().handle('a', [m(5, 0.5, 0.5, 0), m(4, 0, 0, 1)]);
    expect(log).toEqual(['to 600,300']);
  });
  it('counts every relative step, even a late one, in units of the monitor', () => {
    const r = (n: number): InputEvent => ({ k: 'r', n, dx: 3, dy: -1, b: 0 });
    make().handle('a', [r(2), r(1)]);
    expect(log).toEqual(['by 6,-2', 'by 6,-2']);
  });
  it('lets go of everything when a device leaves, and only of what that device held', () => {
    const r = make();
    r.handle('a', [m(1, 0, 0, 1), { k: 'k', n: 2, c: 'KeyA', d: true }]);
    r.handle('b', [m(1, 0, 0, 2)]);
    log = [];
    r.release('a');
    expect(log).toEqual(['-b1', '-k30']);
    r.release('a');
    r.releaseAll();
    expect(log).toEqual(['-b1', '-k30', '-b2']);
  });
  it('accepts a page that starts counting again after a reload', () => {
    const r = make();
    r.handle('a', [m(900, 0, 0)]);
    r.release('a');
    r.handle('a', [m(1, 0.5, 0.5)]);
    expect(log).toEqual(['to 100,50', 'to 600,300']);
  });
  it('still lets go while the monitor is being replaced, but aims at nothing', () => {
    const r = make({ touch: true });
    r.handle('a', [
      m(1, 0, 0, 1),
      { k: 'k', n: 2, c: 'ShiftLeft', d: true },
      { k: 't', n: 3, p: [{ i: 0, x: 0, y: 0 }] },
    ]);
    place = null;
    log = [];
    r.handle('a', [
      m(4, 0.5, 0.5, 1),
      { k: 'k', n: 5, c: 'KeyA', d: true },
      { k: 'k', n: 6, c: 'ShiftLeft', d: false },
      m(7, 0.5, 0.5, 0),
      { k: 't', n: 8, p: [] },
    ]);
    expect(log).toEqual(['-k42', '-b1', 'touch ']);
  });
  it('repeats held keys itself only where the system does not', () => {
    const twice: InputEvent[] = [
      { k: 'k', n: 1, c: 'KeyA', d: true },
      { k: 'k', n: 2, c: 'KeyA', d: true },
      { k: 'k', n: 3, c: 'KeyA', d: false },
      { k: 'k', n: 4, c: 'KeyA', d: false },
    ];
    make({ os: 'windows' }).handle('a', twice);
    expect(log).toEqual(['+k30', '+k30', '-k30']);
    log = [];
    make({ os: 'mac' }).handle('a', twice);
    expect(log).toEqual(['+k0', '+k0', '-k0']);
    log = [];
    make({ os: 'linux' }).handle('a', twice);
    expect(log).toEqual(['+k38', '-k38']);
  });
  it('turns a pen into a mouse where the system has no pen input', () => {
    const p = (n: number, d: boolean, b = false): InputEvent => ({
      ...{ k: 'p', n, x: 0, y: 0, d, q: d ? 1 : 0, tx: 0, ty: 0 },
      ...(b && { b }),
    });
    make().handle('a', [p(1, true), p(2, false), p(3, true, true), { k: 'o', n: 4 }]);
    expect(log.filter((l) => l.includes('b'))).toEqual(['+b1', '-b1', '+b2', '-b2']);
  });
  it('hands real fingers and pens through, and lifts them at the end', () => {
    const r = make({ touch: true });
    r.handle('a', [
      { k: 't', n: 1, p: [{ i: 0, x: 0.1, y: 0.1 }] },
      { k: 'p', n: 2, x: 0, y: 0, d: true, q: 0.5, tx: 0, ty: 0 },
      { k: 'u', n: 3 },
    ]);
    expect(log).toEqual(['touch 0@200,100', 'pen 100,50 true', 'pen away', 'cancel ']);
  });
  it('keeps the fingers on two devices apart', () => {
    const r = make({ touch: true });
    const t = (n: number, ...p: Array<[number, number]>): InputEvent => ({
      k: 't',
      n,
      p: p.map(([i, x]) => ({ i, x, y: 0 })),
    });
    r.handle('a', [t(1, [0, 0])]);
    r.handle('b', [t(1, [0, 0.5], [1, 0.6])]);
    r.handle('a', [t(2, [0, 0.1])]);
    r.handle('b', [t(2, [1, 0.6])]);
    r.handle('b', [t(3)]);
    r.handle('a', [t(3)]);
    expect(log).toEqual([
      'touch 0@100,50',
      'touch 0@100,50 1@600,50 2@700,50',
      'touch 1@600,50 2@700,50 0@200,50',
      'touch 0@200,50 2@700,50',
      'touch 0@200,50',
      'touch ',
    ]);
  });
  it('takes a palm back instead of lifting it', () => {
    const r = make({ touch: true });
    r.handle('a', [
      { k: 't', n: 1, p: [{ i: 0, x: 0, y: 0 }] },
      { k: 't', n: 2, p: [], c: true },
    ]);
    expect(log).toEqual(['touch 0@100,50', 'cancel ']);
  });
});
