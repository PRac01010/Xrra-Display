import { type DeviceMsg, packRelayFrame, type RelayFrame } from '@xrra/core';
import { beforeEach, expect, it, vi } from 'vitest';
import { RelayView } from '../src/device/relay-view.ts';

let breakDecoder: () => void;
let heard: string[];
let view: RelayView;

beforeEach(() => {
  heard = [];
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => ({ drawImage() {} }), remove() {} }) });
  vi.stubGlobal('EncodedVideoChunk', class {});
  vi.stubGlobal(
    'VideoDecoder',
    class {
      state = 'configured';
      constructor(on: { error(): void }) {
        breakDecoder = () => {
          this.state = 'closed';
          on.error();
        };
      }
      configure() {}
      decode() {}
      close() {}
    },
  );
  view = new RelayView({ t: 'relay', gen: 1, codec: 'avc1.42e02a', w: 800, h: 600 }, {
    signal: (m: DeviceMsg) => heard.push(m.t),
    lost: (why: string) => heard.push(`lost: ${why}`),
  } as never);
});
const receive = (kind: RelayFrame['kind'], frame: number) =>
  view.receive(packRelayFrame({ kind, gen: 1, frame, data: new Uint8Array(1) }));

it('asks for a whole picture each time the decoder breaks, because nothing else would come', () => {
  receive('key', 1);
  receive('delta', 2);
  breakDecoder();
  expect(heard).toEqual(['keyframe']);
  // At once, while what is on its way only gets one reminder.
  receive('key', 3);
  breakDecoder();
  expect(heard).toEqual(['keyframe', 'keyframe']);
  receive('delta', 4);
  expect(heard).toEqual(['keyframe', 'keyframe', 'shown']);
  receive('key', 5);
  breakDecoder();
  expect(heard.at(-1)).toBe('lost: decode');
});
