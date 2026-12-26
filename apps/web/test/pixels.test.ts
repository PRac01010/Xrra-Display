import { afterEach, expect, it, vi } from 'vitest';
import { changedRows, type Pixels, readPixels } from '../src/host/pixels.ts';

afterEach(() => vi.unstubAllGlobals());

const pixels = (height: number, ...planes: Array<[rows: number, stride: number]>): Pixels => {
  let offset = 0;
  const layout = planes.map(([rows, stride]) => {
    const plane = { offset, stride };
    offset += rows * stride;
    return plane;
  });
  return { data: new Uint8Array(Math.ceil(offset / 4) * 4), planes: layout, height };
};

it.each([
  ['BGRA', () => pixels(100, [100, 44])],
  // An odd width, so that rows do not start at multiples of four.
  ['I420', () => pixels(100, [100, 11], [50, 6], [50, 6])],
  ['NV12', () => pixels(100, [100, 11], [50, 12])],
])('finds every single dot that changes, in %s', (_, make) => {
  const a = make();
  expect(changedRows(a, make())).toEqual([]);
  a.planes.forEach(({ offset, stride }, i) => {
    const rows = ((a.planes[i + 1]?.offset ?? a.data.length) - offset) / stride > 51 ? 100 : 50;
    for (let row = 0; row < rows; row++)
      for (const at of [0, stride - 1]) {
        const b = make();
        b.data[offset + row * stride + at] = 1;
        const y = (row * 100) / rows;
        const found = changedRows(a, b);
        expect([i, row, at, found.some(([from, to]) => from <= y && y < to)]).toEqual([i, row, at, true]);
        // Bytes are compared four at a time, so a neighbour may come along.
        expect(found.reduce((sum, [from, to]) => sum + to - from, 0)).toBeLessThanOrEqual(32);
      }
  });
});

it('joins what is close together and keeps the rest apart', () => {
  const a = pixels(1000, [1000, 4]);
  const b = pixels(1000, [1000, 4]);
  for (const row of [20, 60, 500, 999]) b.data[row * 4] = 1;
  expect(changedRows(a, b)).toEqual([
    [16, 64],
    [496, 512],
    [992, 1000],
  ]);
  // The screen was turned.
  expect(changedRows(a, pixels(500, [500, 8]))).toEqual([[0, 500]]);
});

it('draws what it cannot read', async () => {
  const drawn: unknown[] = [];
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext = () => ({
        drawImage: (f: unknown) => drawn.push(f),
        getImageData: () => ({ data: new Uint8ClampedArray(this.width * this.height * 4).fill(7) }),
      });
    },
  );
  const f = {
    ...{ visibleRect: { width: 3, height: 2 }, displayWidth: 3, displayHeight: 2 },
    allocationSize() {
      throw new DOMException('format is null', 'NotSupportedError');
    },
  };
  const p = await readPixels(f as unknown as VideoFrame);
  expect(drawn).toEqual([f]);
  expect(p).toEqual({ data: new Uint8Array(24).fill(7), planes: [{ offset: 0, stride: 12 }], height: 2 });
});
