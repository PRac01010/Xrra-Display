import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Win32, WindowsInjector } from '../src/input/windows.ts';
import {
  encodeKey,
  encodeMouse,
  encodePen,
  encodeText,
  encodeTouch,
  INPUT_SIZE,
  POINTER,
  penFrames,
  toAbsolute,
  WheelAccumulator,
} from '../src/input/windows-structs.ts';

// Every offset, size and flag value here was printed from winuser.h by x86_64-w64-mingw32-gcc.

/** Checks the named fields and that every other byte is zero. */
function expectBytes(actual: Buffer, size: number, fields: [offset: number, width: 2 | 4, value: number][]) {
  const expected = Buffer.alloc(size);
  for (const [offset, width, value] of fields) {
    if (width === 2) expected.writeUInt16LE(value, offset);
    else if (value < 0) expected.writeInt32LE(value, offset);
    else expected.writeUInt32LE(value, offset);
  }
  expect(actual.toString('hex')).toBe(expected.toString('hex'));
}

describe('INPUT', () => {
  it('lays out MOUSEINPUT', () => {
    expectBytes(encodeMouse({ flags: 0xc001, dx: -5, dy: 7, data: -120 }), 40, [
      [8, 4, -5],
      [12, 4, 7],
      [16, 4, -120],
      [20, 4, 0xc001],
    ]);
  });

  it('lays out KEYBDINPUT by scan code', () => {
    expectBytes(encodeKey(0x1e, true), 40, [
      [0, 4, 1],
      [10, 2, 0x1e],
      [12, 4, 8],
    ]);
    expectBytes(encodeKey(0x148, false), 40, [
      [0, 4, 1],
      [10, 2, 0x48],
      [12, 4, 8 | 2 | 1],
    ]);
  });

  it('types UTF-16 units, with Enter and Tab as keys', () => {
    const inputs = encodeText('é😀\r\n\t');
    const rows = [];
    for (let at = 0; at < inputs.length; at += 40)
      rows.push([inputs.readUInt16LE(at + 10), inputs.readUInt32LE(at + 12)]);
    expect(rows).toEqual([
      [0xe9, 4],
      [0xe9, 6],
      [0xd83d, 4],
      [0xd83d, 6],
      [0xde00, 4],
      [0xde00, 6],
      [0x1c, 8],
      [0x1c, 10],
      [0x0f, 8],
      [0x0f, 10],
    ]);
  });
});

describe('POINTER_TYPE_INFO', () => {
  it('packs touch contacts back to back', () => {
    const two = encodeTouch([
      { id: 0, x: 10, y: 20, flags: 0x10006 },
      { id: 9, x: 3000, y: 1, flags: 0x40000 },
    ]);
    expectBytes(two, 304, [
      [0, 4, 2],
      [8, 4, 2],
      [20, 4, 0x10006],
      [40, 4, 10],
      [44, 4, 20],
      [152, 4, 2],
      [160, 4, 2],
      [164, 4, 9],
      [172, 4, 0x40000],
      [192, 4, 3000],
      [196, 4, 1],
    ]);
  });

  it('lays out a pen', () => {
    expectBytes(encodePen({ x: 4, y: 5, flags: 0x20006, penFlags: 1, pressure: 1024, tiltX: -90, tiltY: 45 }), 152, [
      [0, 4, 3],
      [8, 4, 3],
      [20, 4, 0x20006],
      [40, 4, 4],
      [44, 4, 5],
      [104, 4, 1],
      [108, 4, 13],
      [112, 4, 1024],
      [120, 4, -90],
      [124, 4, 45],
    ]);
  });
});

describe('pixel mapping', () => {
  it('returns every pixel of a desktop with a negative origin', () => {
    for (const width of [1, 800, 1366, 1920, 4480, 6016, 11520, 32768]) {
      const screen = { x: -1000, y: -300, width, height: 1080 };
      let wrong = 0;
      for (let x = screen.x; x < screen.x + width; x++) {
        const { dx } = toAbsolute(x, -300, screen);
        if (Math.floor((dx * width) / 65536) + screen.x !== x || dx < 0 || dx > 65535) wrong++;
      }
      expect(wrong).toBe(0);
    }
  });

  it('clamps to the screen', () => {
    const screen = { x: -100, y: 0, width: 200, height: 100 };
    expect(toAbsolute(-500, 500, screen)).toEqual(toAbsolute(-100, 99, screen));
  });
});

describe('wheel', () => {
  it('keeps fractions', () => {
    const wheel = new WheelAccumulator();
    const sent = Array.from({ length: 200 }, () => wheel.take(0.5));
    expect(sent.reduce((a, b) => a + b)).toBeGreaterThanOrEqual(119);
    expect(new WheelAccumulator().take(-100)).toBe(-120);
  });
});

describe('pen', () => {
  const screen = { x: 0, y: 0, width: 100, height: 100 };
  const at = { x: 1, y: 1, down: true, pressure: 0.5, tiltX: 0, tiltY: 0, eraser: false, barrel: false };

  it('goes down, lifts where it was, hovers and leaves', () => {
    const down = penFrames(null, at, screen);
    expect(down.frames.map((f) => f.flags)).toEqual([0x10006]);
    const lifted = penFrames(down.next, { ...at, x: 9, down: false }, screen);
    expect(lifted.frames.map((f) => [f.flags, f.x])).toEqual([
      [POINTER.INRANGE | POINTER.UP, 1],
      [POINTER.INRANGE | POINTER.UPDATE, 9],
    ]);
    expect(penFrames(lifted.next, null, screen).frames.map((f) => f.flags)).toEqual([POINTER.UPDATE]);
    expect(penFrames(down.next, null, screen).frames.map((f) => f.flags)).toEqual([POINTER.UP]);
  });

  it('leaves range before turning into an eraser', () => {
    const down = penFrames(null, at, screen);
    const flipped = penFrames(down.next, { ...at, eraser: true }, screen);
    // Windows takes an eraser that comes down without hovering for a tip.
    expect(flipped.frames.map((f) => [f.flags, f.penFlags, f.pressure])).toEqual([
      [POINTER.UP, 0, 0],
      [POINTER.INRANGE | POINTER.UPDATE, 2, 0],
      [0x10006, 6, 512],
    ]);
    const hover = penFrames(null, { ...at, eraser: true, down: false }, screen);
    expect(hover.frames).toHaveLength(1);
    expect(penFrames(hover.next, { ...at, eraser: true }, screen).frames.map((f) => f.penFlags)).toEqual([6]);
  });
});

function fakeWin32() {
  const sent: Buffer[] = [];
  const frames: number[][] = [];
  const state = {
    error: 0,
    sendFails: false,
    injectFails: false,
    elevated: false,
    foregroundReads: 0,
    created: 0,
    destroyed: 0,
  };
  const win32: Win32 = {
    systemMetrics: (i) => ({ 76: -100, 77: 0, 78: 300, 79: 100 })[i] ?? 0,
    sendInput: (count, inputs) => {
      sent.push(Buffer.from(inputs));
      return state.sendFails ? 0 : count;
    },
    lastError: () => state.error,
    foregroundElevated: () => {
      state.foregroundReads++;
      return state.elevated;
    },
    pointer: {
      create: () => ++state.created,
      inject: (_device, info, count) => {
        frames.push(Array.from({ length: count }, (_, i) => info.readUInt32LE(i * 152 + 20)));
        return !state.injectFails;
      },
      destroy: () => void state.destroyed++,
    },
  };
  return { win32, sent, frames, state };
}

describe('WindowsInjector', () => {
  afterEach(() => vi.useRealTimers());

  it('moves twice at once, because Windows stops the first at the border of another monitor', () => {
    const { win32, sent } = fakeWin32();
    new WindowsInjector(win32).moveTo(5, 5);
    expect(sent).toHaveLength(1);
    const [both] = sent as [Buffer];
    expect(both).toHaveLength(2 * INPUT_SIZE);
    expect(both.subarray(0, INPUT_SIZE)).toEqual(both.subarray(INPUT_SIZE));
  });

  it('sends every contact, repeats them while down, and stops after the lift', () => {
    vi.useFakeTimers();
    const { win32, frames } = fakeWin32();
    const injector = new WindowsInjector(win32);
    injector.touch([{ id: 0, x: 0, y: 0 }]);
    injector.touch([
      { id: 0, x: 1, y: 0 },
      { id: 1, x: 2, y: 0 },
    ]);
    vi.advanceTimersByTime(50);
    injector.touch([{ id: 1, x: 2, y: 0 }]);
    injector.touch([]);
    vi.advanceTimersByTime(500);
    expect(frames).toEqual([[0x10006], [0x20006, 0x10006], [0x20006, 0x20006], [0x20006, 0x40000], [0x40000]]);
  });

  it('replaces the device after a failure and starts contacts again', () => {
    vi.useFakeTimers();
    const { win32, frames, state } = fakeWin32();
    const injector = new WindowsInjector(win32);
    state.injectFails = true;
    injector.touch([{ id: 0, x: 0, y: 0 }]);
    vi.advanceTimersByTime(500);
    expect([frames.length, state.destroyed, state.created]).toEqual([1, 1, 3]);
    state.injectFails = false;
    injector.touch([{ id: 0, x: 0, y: 0 }]);
    expect(frames.at(-1)).toEqual([0x10006]);
    injector.dispose();
    // Taken back rather than lifted, which would click.
    expect(frames.at(-1)).toEqual([0x48000]);
    expect(state.destroyed).toBe(state.created);
  });

  it('reports a blocked desktop only while it lasts', () => {
    const { win32, state } = fakeWin32();
    const injector = new WindowsInjector(win32);
    state.sendFails = true;
    state.error = 5;
    for (let i = 0; i < 3; i++) injector.key(0x1e, true);
    expect(injector.problem()).toMatch(/administrator window/);
    state.sendFails = false;
    injector.key(0x1e, false);
    expect(injector.problem()).toBeNull();
  });

  it('reports an administrator window in front, looking at most twice a second', () => {
    vi.useFakeTimers();
    const { win32, state } = fakeWin32();
    const injector = new WindowsInjector(win32);
    expect([injector.problem(), state.foregroundReads]).toEqual([null, 0]);
    state.elevated = true;
    for (let i = 0; i < 100; i++) injector.moveTo(i, i);
    expect(injector.problem()).toMatch(/administrator window/);
    expect(state.foregroundReads).toBe(1);
    state.elevated = false;
    vi.advanceTimersByTime(500);
    injector.touch([{ id: 0, x: 0, y: 0 }]);
    expect([injector.problem(), state.foregroundReads]).toEqual([null, 2]);
    injector.dispose();
  });

  it('scrolls down for a positive dy and holds Ctrl only to zoom', () => {
    const { win32, sent } = fakeWin32();
    const injector = new WindowsInjector(win32);
    injector.wheel(0, 100, false);
    expect(sent[0]?.readInt32LE(16)).toBe(-120);
    injector.wheel(0, -100, true);
    expect(sent[1]?.length).toBe(120);
    expect([sent[1]?.readUInt16LE(10), sent[1]?.readInt32LE(56), sent[1]?.readUInt32LE(92)]).toEqual([0x1d, 120, 10]);
  });

  it('works without synthetic pointers', () => {
    const { win32 } = fakeWin32();
    const injector = new WindowsInjector({ ...win32, pointer: null });
    expect([injector.touchable, injector.pennable]).toEqual([false, false]);
  });
});
