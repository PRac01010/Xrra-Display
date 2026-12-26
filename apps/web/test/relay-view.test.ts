import { type DeviceMsg, packRelayFrame, type RelayFrame } from '@xrra/core';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ViewEvents } from '../src/device/view.ts';

/** What is drawn where, and the size of the canvas at that moment. */
let drawn: string[];
let said: DeviceMsg[];
let resized: number;
/** Finishes decoding the image that is being worked on. */
let decode: (ok?: boolean) => Promise<void>;

beforeEach(() => {
  drawn = [];
  said = [];
  resized = 0;
  const canvas = {
    ...{ width: 0, height: 0, remove() {} },
    getContext: () => ({
      drawImage: (what: { text: string }, _x: number, y: number) =>
        drawn.push(`${what.text} at ${y} of ${canvas.width}x${canvas.height}`),
    }),
  };
  vi.stubGlobal('document', { createElement: () => canvas });
  vi.stubGlobal('createImageBitmap', async (blob: Blob) => {
    const text = await blob.text();
    await new Promise<void>((resolve, reject) => {
      decode = async (ok = true) => {
        if (ok) resolve();
        else reject(new Error('out of memory'));
        await new Promise((r) => setTimeout(r, 5));
      };
    });
    const [, width, height] = (/(\d+)x(\d+)/.exec(text) as RegExpExecArray).map(Number);
    return { text, width, height, close() {} };
  });
  return () => vi.unstubAllGlobals();
});

async function open() {
  const { RelayView } = await import('../src/device/relay-view.ts');
  const on = {
    ...{ message() {}, first() {}, quiet() {}, blocked() {}, lost() {} },
    signal: (m: DeviceMsg) => said.push(m),
    resized: () => resized++,
  } as unknown as ViewEvents;
  const view = new RelayView({ t: 'relay', gen: 1, codec: 'image', w: 40, h: 30 }, on);
  let frame = 0;
  return async (kind: RelayFrame['kind'], text: string, y?: number) => {
    view.receive(packRelayFrame({ kind, gen: 1, frame: ++frame, y, data: new TextEncoder().encode(text) }));
    await new Promise((r) => setTimeout(r, 5));
  };
}

it('puts pieces into the picture it has, in order, without a change of size', async () => {
  const get = await open();
  await get('image', 'a 40x30');
  await decode();
  await get('piece', 'b 40x16', 8);
  await get('piece', 'c 40x8', 4);
  await get('piece', 'd 40x2', 28);
  await decode();
  await decode();
  await decode();
  expect(drawn).toEqual([
    'a 40x30 at 0 of 40x30',
    'b 40x16 at 8 of 40x30',
    'c 40x8 at 4 of 40x30',
    'd 40x2 at 28 of 40x30',
  ]);
  expect(resized).toBe(1);
  expect(said).toEqual([1, 2, 3, 4].map((f) => ({ t: 'shown', gen: 1, f })));
});

it('skips what a newer image covers anyway', async () => {
  const get = await open();
  await get('image', 'a 40x30');
  await get('piece', 'b 40x16', 8);
  await get('image', 'c 20x15');
  await get('piece', 'd 20x2', 3);
  await decode();
  await decode();
  await decode();
  expect(drawn).toEqual(['a 40x30 at 0 of 40x30', 'c 20x15 at 0 of 20x15', 'd 20x2 at 3 of 20x15']);
});

it('asks for the whole picture when a piece cannot be shown', async () => {
  const get = await open();
  await get('image', 'a 40x30');
  await decode();
  await get('piece', 'b 40x16', 8);
  await decode(false);
  expect(said.slice(1)).toEqual([
    { t: 'keyframe', gen: 1 },
    { t: 'shown', gen: 1, f: 2 },
  ]);
  // Until it is there, further pieces would only hide how wrong the rest is.
  await get('piece', 'c 40x16', 0);
  expect(said.at(-1)).toEqual({ t: 'shown', gen: 1, f: 3 });
  await get('image', 'd 40x30');
  await decode();
  await get('piece', 'e 40x16', 0);
  await decode();
  expect(drawn).toEqual(['a 40x30 at 0 of 40x30', 'd 40x30 at 0 of 40x30', 'e 40x16 at 0 of 40x30']);
});
