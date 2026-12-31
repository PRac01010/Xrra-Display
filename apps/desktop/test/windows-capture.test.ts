import { describe, expect, it } from 'vitest';
import { captureId } from '../src/displays/windows-capture.ts';
import { emptyDisplayDevice, type PixelMode, parseDisplayDevice } from '../src/displays/windows-layout.ts';
import type { Native } from '../src/displays/windows-native.ts';
import { IDD, modeBytes, pathBytes, screen } from './windows-bytes.ts';

const NAMES = ['\\\\.\\DISPLAY1', '\\\\.\\DISPLAY434'];
/** The computer's own monitor, and ours to its left. */
function native(mode: PixelMode, { copies = false, names = NAMES } = {}): Native {
  const target = { adapter: IDD, id: 0x100 };
  const ours = copies ? { ...screen, target } : { source: { adapter: IDD, id: 1 }, target, active: true, mode: 1 };
  return {
    topology: async () => ({
      paths: Buffer.concat([pathBytes(screen), pathBytes({ ...ours, turned: !!mode.turned })]),
      modes: Buffer.concat([modeBytes(0, 0, { width: 1024, height: 768, hz: 60 }), modeBytes(-mode.width, 0, mode)]),
    }),
    sourceName: ({ id }) => NAMES[id] ?? null,
    screenNumber: (name) => (names.includes(name) ? names.indexOf(name) : null),
  } as Partial<Native> as Native;
}
const at = (x: number, w: number, h: number) => ({
  ...{ id: '226539438', name: 'ParsecVDA', primary: false, scale: 1 },
  bounds: { x, y: 0, w, h },
  pixels: { x, y: 0, w, h },
});
const wide = { width: 1600, height: 1200, hz: 60 };
const upright = { width: 1200, height: 1600, hz: 60, turned: true };

describe('capturing a display that Chromium does not list', () => {
  it('finds it by its place on the desktop', async () => {
    expect(await captureId(at(-1600, 1600, 1200), native(wide))).toBe('screen:1:0');
    expect(await captureId(at(0, 1024, 768), native(wide))).toBe('screen:0:0');
    expect(await captureId(at(-1200, 1200, 1600), native(upright))).toBe('screen:1:0');
    expect(await captureId(at(0, 1024, 768), native(wide, { copies: true }))).toBe('screen:0:0');
  });

  it('never settles for another one', async () => {
    expect(await captureId(at(-1920, 1920, 1080), native(wide))).toBeNull();
    expect(await captureId(at(-1200, 1600, 1200), native(upright))).toBeNull();
    // Gone again in the meantime.
    expect(await captureId(at(-1600, 1600, 1200), native(wide, { names: NAMES.slice(0, 1) }))).toBeNull();
  });

  it('reads what Windows says about a device', () => {
    const device = emptyDisplayDevice();
    expect([device.length, device.readUInt32LE()]).toEqual([840, 840]);
    device.write('\\\\.\\DISPLAY434\0', 4, 'utf16le');
    expect(parseDisplayDevice(device)).toEqual({ name: '\\\\.\\DISPLAY434', active: false });
    device.writeUInt32LE(5, 324);
    expect(parseDisplayDevice(device).active).toBe(true);
  });
});
