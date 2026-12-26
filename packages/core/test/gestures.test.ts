import { beforeEach, describe, expect, it } from 'vitest';
import { type Finger, type GestureConfig, Gestures } from '../src/index.ts';

type Ev = string;
let log: Ev[];
let t: number;
let g: Gestures;
const wheel = { x: 0, y: 0, zoom: 0 };

function make(config: GestureConfig) {
  log = [];
  t = 1000;
  wheel.x = wheel.y = wheel.zoom = 0;
  g = new Gestures(
    {
      mouse: (x, y, b) => log.push(`m ${x},${y} ${b}`),
      relative: (dx, dy, b) => log.push(`r ${dx},${dy} ${b}`),
      wheel: (dx, dy, z) => {
        if (z) wheel.zoom += dy;
        else {
          wheel.x += dx;
          wheel.y += dy;
        }
        log.push(z ? 'zoom' : 'wheel');
      },
      hold: () => log.push('hold'),
      menu: () => log.push('menu'),
    },
    config,
  );
}
const at = (...p: Array<[number, number]>): Finger[] => p.map(([x, y], id) => ({ id, x, y }));
const put = (ms: number, ...p: Array<[number, number]>) => {
  t += ms;
  g.tick(t);
  g.update(at(...p), t);
};
const clicks = () => log.filter((e) => /^[mr] .* [12]$/.test(e));

describe('direct touch', () => {
  beforeEach(() => make({ mode: 'direct', drag: 'scroll' }));

  it('tap is one left click where you touched', () => {
    put(0, [100, 50]);
    put(80);
    expect(log).toEqual(['m 100,50 0', 'm 100,50 1', 'm 100,50 0']);
    expect(g.active).toBe(false);
  });
  it('the second tap of a double click lands on the first', () => {
    put(0, [100, 50]);
    put(60);
    put(120, [110, 58]);
    put(60);
    expect(clicks()).toEqual(['m 100,50 1', 'm 100,50 1']);
  });
  it('taps far apart are separate clicks', () => {
    put(0, [100, 50]);
    put(60);
    put(100, [300, 50]);
    put(60);
    expect(clicks()).toEqual(['m 100,50 1', 'm 300,50 1']);
  });
  it('hold then lift is a right click, announced before lifting', () => {
    put(0, [100, 50]);
    t += 450;
    g.tick(t);
    expect(log).toEqual(['hold']);
    put(100);
    expect(clicks()).toEqual(['m 100,50 2']);
  });
  it('hold then move drags from the original spot and always lets go', () => {
    put(0, [100, 50]);
    t += 450;
    g.tick(t);
    put(10, [140, 50]);
    put(10, [200, 60]);
    put(10);
    expect(log.slice(1)).toEqual(['m 100,50 0', 'm 100,50 1', 'm 140,50 1', 'm 200,60 1', 'm 200,60 0']);
  });
  it('one-finger drag scrolls the content with the finger, without clicking', () => {
    put(0, [100, 300]);
    for (let y = 290; y >= 200; y -= 10) put(16, [100, y]);
    put(200);
    expect(wheel.y).toBe(100);
    expect(clicks()).toEqual([]);
    expect(g.active).toBe(false);
  });
  it('a flick keeps coasting, the same distance at any frame rate, and a touch stops it', () => {
    const fling = (frame: number) => {
      make({ mode: 'direct', drag: 'scroll' });
      put(0, [100, 500]);
      for (let y = 480; y >= 300; y -= 20) put(16, [100, y]);
      put(8);
      const before = wheel.y;
      while (g.active) g.tick((t += frame));
      return wheel.y - before;
    };
    const slow = fling(33);
    const fast = fling(8);
    expect(slow).toBeGreaterThan(100);
    expect(Math.abs(slow - fast) / slow).toBeLessThan(0.05);
    make({ mode: 'direct', drag: 'scroll' });
    put(0, [100, 500]);
    for (let y = 480; y >= 300; y -= 20) put(16, [100, y]);
    put(8);
    put(30, [100, 100]);
    const n = wheel.y;
    g.tick((t += 16));
    expect(wheel.y).toBe(n);
  });
  it('drag setting makes one finger drag immediately', () => {
    make({ mode: 'direct', drag: 'drag' });
    put(0, [10, 10]);
    put(16, [30, 10]);
    put(16);
    expect(log).toEqual(['m 10,10 0', 'm 10,10 1', 'm 30,10 1', 'm 30,10 0']);
  });
  it('two-finger tap is a right click between the fingers', () => {
    put(0, [100, 100]);
    put(20, [100, 100], [200, 100]);
    put(60, [100, 100]);
    put(10);
    expect(clicks()).toEqual(['m 150,100 2']);
  });
  it('two fingers scroll; pinching zooms instead', () => {
    put(0, [100, 100], [200, 100]);
    put(16, [100, 80], [200, 80]);
    put(16, [100, 60], [200, 60]);
    expect(wheel).toEqual({ x: 0, y: 40, zoom: 0 });
    put(16);
    make({ mode: 'direct', drag: 'scroll' });
    put(0, [100, 100], [200, 100]);
    put(16, [60, 100], [240, 100]);
    expect(wheel.zoom).toBeLessThan(0);
    expect(wheel.y).toBe(0);
  });
  it('three-finger tap opens the menu and clicks nothing', () => {
    put(0, [1, 1]);
    put(10, [1, 1], [50, 1]);
    put(10, [1, 1], [50, 1], [90, 1]);
    put(60, [1, 1]);
    put(5);
    expect(log).toEqual(['menu']);
  });
  it('a palm landing mid-drag does not disturb it; cancel never clicks', () => {
    make({ mode: 'direct', drag: 'drag' });
    put(0, [10, 10]);
    put(16, [40, 10]);
    put(16, [40, 10], [400, 400]);
    put(16, [60, 10], [400, 400]);
    expect(log[log.length - 1]).toBe('m 60,10 1');
    g.cancel();
    expect(log[log.length - 1]).toBe('m 60,10 0');
    log.length = 0;
    put(10, [10, 10]);
    g.cancel();
    expect(log).toEqual([]);
  });
});

describe('trackpad', () => {
  beforeEach(() => make({ mode: 'trackpad', drag: 'drag' }));

  it('moves the pointer by finger movement without clicking', () => {
    put(0, [100, 100]);
    put(16, [104, 100]);
    put(16, [130, 110]);
    put(16);
    expect(log).toEqual(['r 4,0 0', 'r 26,10 0']);
  });
  it('tap clicks; tap then drag holds the button down', () => {
    put(0, [100, 100]);
    put(60);
    expect(clicks()).toEqual(['r 0,0 1']);
    log.length = 0;
    put(100, [120, 100]);
    put(16, [150, 100]);
    put(16, [160, 100]);
    put(16);
    expect(log).toEqual(['r 30,0 1', 'r 10,0 1', 'r 0,0 0']);
  });
  it('an old tap does not turn a later slide into a drag', () => {
    put(0, [100, 100]);
    put(60);
    log.length = 0;
    put(5000, [100, 100]);
    for (let x = 112; x < 180; x += 12) put(16, [x, 100]);
    put(16);
    expect(log.length).toBeGreaterThan(4);
    expect(clicks()).toEqual([]);
  });
});

it('random touching never leaves a button down', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (const mode of ['direct', 'trackpad'] as const)
    for (const drag of ['drag', 'scroll'] as const) {
      make({ mode, drag });
      for (let i = 0; i < 4000; i++) {
        const n = Math.floor(rnd() * 5);
        put(rnd() * 200, ...Array.from({ length: n }, () => [rnd() * 900, rnd() * 600] as [number, number]));
        if (rnd() < 0.05) g.cancel();
        if (n === 0) {
          const last = log.filter((e) => /^[mr] /.test(e)).pop();
          if (last) expect(last.endsWith(' 0')).toBe(true);
        }
      }
    }
});
