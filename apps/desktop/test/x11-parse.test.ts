import { DEFAULT_PREFS, type Rect } from '@xrra/core';
import { describe, expect, it } from 'vitest';
import { DisplayManager, type SystemDisplay } from '../src/displays/manager.ts';
import { parseHyprMonitors, parseSwayOutputs, WlrootsDisplayBackend } from '../src/displays/wlroots.ts';
import {
  arrange,
  cvtReducedBlanking,
  type Piece,
  parseListMonitors,
  parseXrandr,
  spareOutputs,
  X11DisplayBackend,
} from '../src/displays/x11.ts';
import { keysymFor, X11Injector } from '../src/input/x11.ts';
import { pixelsOf } from '../src/shell/pixels.ts';

const QUERY = `Screen 0: minimum 320 x 200, current 4308 x 1668, maximum 16384 x 16384
eDP-1 connected primary 1920x1080+0+0 (normal left inverted right x axis y axis) 344mm x 193mm
   1920x1080     60.01*+  59.97  
   1680x1050     59.95  
HDMI-1 disconnected (normal left inverted right x axis y axis)
DP-1 connected (normal left inverted right x axis y axis)
   2560x1440     59.95 +
VIRTUAL1 connected 2388x1668+1920+0 (normal left inverted right x axis y axis) 0mm x 0mm
   xrra-2388x1668-60-1-1  59.99* 
Virtual-2 disconnected
LVDS-9 unknown connection 800x600+-800+0 left (normal left inverted right x axis y axis) 0mm x 0mm
`;

const VERBOSE = `Screen 0: minimum 64 x 64, current 1920 x 1080, maximum 32767 x 32767
DUMMY0 connected primary 1920x1080+0+0 (0x4d) normal (normal left inverted right x axis y axis) 0mm x 0mm
\tIdentifier: 0x49
\tTransform:  1.000000 0.000000 0.000000
  1920x1080 (0x4d) 172.798MHz -HSync +VSync *current +preferred
        h: width  1920 start 2040 end 2248 total 2576 skew    0 clock  67.08KHz
        v: height 1080 start 1081 end 1084 total 1118           clock  60.00Hz
DUMMY1 disconnected (normal left inverted right x axis y axis)
\tIdentifier: 0x4a
  xrra-orphan (0x27d) 100.000MHz
        h: width  1000 start 1048 end 1080 total 1160 skew    0 clock  86.21KHz
`;

describe('parseXrandr', () => {
  it('reads --query', () => {
    const state = parseXrandr(QUERY);
    expect([state.maxW, state.maxH]).toEqual([16384, 16384]);
    expect(state.outputs.map((o) => o.name)).toEqual(['eDP-1', 'HDMI-1', 'DP-1', 'VIRTUAL1', 'Virtual-2', 'LVDS-9']);
    expect(state.outputs[0]).toMatchObject({ primary: true, current: '1920x1080', rect: { x: 0, w: 1920 } });
    expect(state.outputs[3]).toMatchObject({ current: 'xrra-2388x1668-60-1-1', rect: { x: 1920, h: 1668 } });
    expect(state.outputs[5]?.rect).toEqual({ x: -800, y: 0, w: 800, h: 600 });
  });

  it('reads --verbose, including modes attached to nothing', () => {
    const state = parseXrandr(VERBOSE);
    expect(state.outputs[0]?.current).toBe('1920x1080');
    expect(state.outputs[1]).toMatchObject({ connected: false, rect: null, current: null });
    expect(state.modeNames).toContain('xrra-orphan');
  });

  it('prefers virtual outputs and never takes one that is in use or a real screen that is only off', () => {
    expect(spareOutputs(parseXrandr(QUERY)).map((o) => o.name)).toEqual(['Virtual-2', 'HDMI-1']);
  });
});

it('reads --listmonitors', () => {
  const monitors = parseListMonitors(`Monitors: 2
 0: +*DUMMY0 1920/508x1080/286+0+0  DUMMY0
 1: +left 1194/316x1668/441+-1194+0
`);
  expect(monitors).toEqual([
    { name: 'DUMMY0', primary: true, rect: { x: 0, y: 0, w: 1920, h: 1080 }, outputs: ['DUMMY0'] },
    { name: 'left', primary: false, rect: { x: -1194, y: 0, w: 1194, h: 1668 }, outputs: [] },
  ]);
});

describe('arrange', () => {
  const main = { x: 0, y: 0, w: 1920, h: 1080 };
  const size = { w: 1000, h: 800 };
  const limits = { ...parseXrandr(''), maxW: 8000, maxH: 8000 };
  const spots = (displays: Rect[], pieces: Piece[], state = limits) =>
    arrange(displays, pieces, state).map((r) => [r.x, r.y]);

  it('uses the old place only next to another display', () => {
    const home = { x: 3200, y: 40 };
    expect(spots([main, { x: 1920, y: 0, w: 1280, h: 720 }], [{ ...size, home }])).toEqual([[3200, 40]]);
    // Without the display in between, the pointer would have to cross nothing.
    expect(spots([main], [{ ...size, home }])).toEqual([[1920, 0]]);
    expect(spots([main], [{ ...size, home: { x: 460, y: 1085 } }])).toEqual([[460, 1085]]);
    expect(spots([], [{ ...size, home }])).toEqual([[3200, 40]]);
  });
  it('sends one that made do with another place home once its neighbour is back', () => {
    const second = { ...size, home: { x: 2920, y: 40 }, now: { x: 1920, y: 0 } };
    expect(spots([main], [second, { ...size, home: { x: 1920, y: 40 } }])).toEqual([
      [2920, 40],
      [1920, 40],
    ]);
    // Somebody new gets the edge, and the other stays where it is.
    expect(spots([main], [second, size])).toEqual([
      [1920, 0],
      [2920, 0],
    ]);
  });
  it('stays where it is when its old place is beyond what the driver allows', () => {
    const piece = { ...size, home: { x: 1920, y: 500 }, now: { x: 1920, y: 0 } };
    expect(spots([main], [piece])).toEqual([[1920, 500]]);
    expect(spots([main], [piece], { ...limits, maxH: 1200 })).toEqual([[1920, 0]]);
  });
  it('closes a gap from left to right, unless there is no room at the edge', () => {
    const b = { ...size, home: { x: 3120, y: 0 }, now: { x: 3120, y: 0 } };
    const c = { ...size, home: { x: 4120, y: 0 }, now: { x: 4120, y: 0 } };
    expect(spots([main], [c, b])).toEqual([
      [2920, 0],
      [1920, 0],
    ]);
    const below = { ...size, home: { x: 0, y: 2000 }, now: { x: 0, y: 2000 } };
    expect(spots([main], [below])).toEqual([[1920, 0]]);
    expect(spots([main], [below], { ...limits, maxW: 2000 })).toEqual([[0, 2000]]);
  });
  it('covers nothing', () => {
    const wide = { w: 1500, h: 800, home: { x: 1920, y: 0 }, now: { x: 1920, y: 0 } };
    expect(spots([main, { x: 2920, y: 0, w: 900, h: 700 }], [wide])).toEqual([[3820, 0]]);
  });
  it('always finds a place that touches the display it is put next to', () => {
    expect(spots([main, { x: 1920, y: 1080, w: 500, h: 500 }], [{ w: 800, h: 600 }])).toEqual([[2420, 1080]]);
  });
});

describe('cvtReducedBlanking', () => {
  it('matches `cvt -r 1920 1080 60` apart from the clock step', () => {
    const line = cvtReducedBlanking(1920, 1080, 60);
    expect(line.h).toEqual([1920, 1968, 2000, 2080]);
    expect([line.v[0], line.v[1], line.v[3]]).toEqual([1080, 1083, 1111]);
    expect(line.clockMHz).toBeCloseTo(138.5, 0);
  });

  it.each([
    [2388, 1668, 60],
    [1032, 1376, 60],
    [1170, 2532, 120],
    [1366, 1024, 120],
  ])('keeps %ix%i@%i exact', (w, h, hz) => {
    const line = cvtReducedBlanking(w, h, hz);
    expect([line.h[0], line.v[0]]).toEqual([w, h]);
    expect((line.clockMHz * 1e6) / (line.h[3] * line.v[3])).toBeCloseTo(hz, 2);
    expect(line.v[2]).toBeLessThan(line.v[3]);
  });
});

describe('status', () => {
  const run = async () => '';
  it('explains Wayland and a missing spare output', async () => {
    const wayland = new X11DisplayBackend({ env: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }, run });
    expect((await wayland.status()).detail).toContain('Wayland');
    const full = new X11DisplayBackend({ env: { DISPLAY: ':0' }, run });
    expect(await full.status()).toMatchObject({ state: 'unavailable', detail: expect.stringContaining('spare') });
    expect(new X11Injector({ env: { XDG_SESSION_TYPE: 'wayland' } }).problem()).toContain('Wayland');
  });
});

it('maps characters to keysyms', () => {
  expect([10, 9, 0x41, 0xe9, 0x4e2d, 0x1f600, 7].map(keysymFor)).toEqual([
    0xff0d,
    0xff09,
    0x41,
    0xe9,
    0x01004e2d,
    0x0101f600,
    null,
  ]);
});

describe('wlroots (fake compositor)', () => {
  const request = {
    key: 'a',
    name: 'A',
    mode: { pxW: 2388, pxH: 1668, logicalW: 1194, logicalH: 834, scale: 2, hz: 60 },
  };

  it('reads both compositors', () => {
    expect(
      parseSwayOutputs(
        '[{"name":"HEADLESS-1","rect":{"x":1920,"y":0,"width":1194,"height":834},"current_mode":{"width":2388,"height":1668}}]',
      )[0]?.rect,
    ).toEqual({ x: 1920, y: 0, w: 2388, h: 1668 });
    expect(parseHyprMonitors('[{"name":"X","x":1,"y":2,"width":3,"height":4}]')[0]?.rect.h).toBe(4);
  });

  it.each(['sway', 'hyprland'] as const)('creates, configures and removes an output on %s', async (kind) => {
    const outputs = ['eDP-1'];
    const calls: string[] = [];
    const backend = new WlrootsDisplayBackend({
      env: kind === 'sway' ? { SWAYSOCK: '/s' } : { HYPRLAND_INSTANCE_SIGNATURE: 'h' },
      run: async (command, args) => {
        const line = [command, ...args].join(' ');
        if (line.includes('get_outputs') || line.endsWith('monitors'))
          return JSON.stringify(outputs.map((name) => ({ name, x: 0, y: 0, width: 2388, height: 1668 })));
        calls.push(line);
        if (line.includes('create')) outputs.push(kind === 'sway' ? 'HEADLESS-1' : (args.at(-1) as string));
        if (/unplug|remove/.test(line)) outputs.pop();
        return kind === 'sway' ? '[{"success":true}]' : 'ok';
      },
    });
    expect((await backend.status()).detail).toContain('experimental');
    await backend.create(request);
    await backend.dispose();
    expect(calls).toEqual(
      kind === 'sway'
        ? [
            'swaymsg -r create_output',
            'swaymsg -r output HEADLESS-1 resolution 2388x1668@60Hz scale 2',
            'swaymsg -r output HEADLESS-1 unplug',
          ]
        : [
            'hyprctl output create headless XRRA-1',
            'hyprctl keyword monitor XRRA-1,2388x1668@60,auto,2',
            'hyprctl output remove XRRA-1',
          ],
    );
    expect(outputs).toEqual(['eDP-1']);
  });

  it.each(['sway', 'hyprland'] as const)('makes a monitor on %s that the app finds again', async (kind) => {
    // The place in the units of the layout, the mode in pixels, as both report them.
    const outputs = [{ name: 'eDP-1', x: 0, y: 0, width: 1920, height: 1080, scale: 1 }];
    const backend = new WlrootsDisplayBackend({
      env: kind === 'sway' ? { SWAYSOCK: '/s' } : { HYPRLAND_INSTANCE_SIGNATURE: 'h' },
      run: async (_, args) => {
        const line = args.join(' ');
        if (line.endsWith('monitors')) return JSON.stringify(outputs);
        if (line.includes('get_outputs'))
          return JSON.stringify(outputs.map((o) => ({ ...o, rect: { x: o.x, y: o.y }, current_mode: o })));
        if (line.includes('create'))
          outputs.push({ name: args.at(-1) as string, x: 1920, y: 0, width: 1280, height: 720, scale: 1 });
        const [width, height, scale] = /(\d+)x(\d+)@.*[ ,]([\d.]+)$/.exec(line)?.slice(1).map(Number) ?? [];
        if (scale) Object.assign(outputs[1] as object, { width, height, scale });
        return kind === 'sway' ? '[{"success":true}]' : 'ok';
      },
    });
    // On Wayland, Electron says about every display that it begins at 0,0.
    const nativeOrigin = { x: 0, y: 0 };
    const displays = (): SystemDisplay[] =>
      outputs.map(({ name, x, y, width, height, scale }) => {
        const bounds = { x, y, width: Math.round(width / scale), height: Math.round(height / scale) };
        const pixels = pixelsOf({ bounds, scaleFactor: scale, nativeOrigin }, false);
        return { id: name, name, primary: !x, bounds: pixels, pixels, scale };
      });
    const manager = new DisplayManager([backend], { inputUnits: 'pixels', displays }, () => {});
    await manager.check();
    const screen = { w: 1194, h: 834, dpr: 2 };
    const open = await manager.open({ key: 'a', name: 'A', screen, prefs: DEFAULT_PREFS });
    expect(outputs[1]?.scale).toBe(1.5);
    expect(open).toMatchObject({ mode: 'extend' });
  });
});

describe('pixelsOf', () => {
  const d = { bounds: { x: 1280, y: 0, width: 1000, height: 500 }, scaleFactor: 1.5, nativeOrigin: { x: 2000, y: 10 } };
  it('believes X11 about the place, and nobody else', () => {
    expect(pixelsOf(d, true)).toEqual({ x: 2000, y: 10, w: 1500, h: 750 });
    expect(pixelsOf(d, false)).toEqual({ x: 1920, y: 0, w: 1500, h: 750 });
  });
});
