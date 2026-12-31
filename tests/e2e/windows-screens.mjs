// Prints the monitors and the pointer of this Windows PC in pixels, as Windows itself reports them.
import { createRequire } from 'node:module';
import { beDpiAware, native } from '../../apps/desktop/native/windows/probe-lib.mjs';
import { parsePaths, sourceRect } from '../../apps/desktop/src/displays/windows-layout.ts';

const koffi = createRequire(new URL('../../apps/desktop/', import.meta.url))('koffi');
beDpiAware();
const topology = await native.topology('active');
const monitors = parsePaths(topology.paths).flatMap((path) => {
  const rect = sourceRect(topology, path);
  return rect ? [{ ...rect, pxW: rect.w, pxH: rect.h, name: `${path.target.adapter}-${path.target.id}` }] : [];
});
const at = Buffer.alloc(8);
koffi.load('user32.dll').func('int __stdcall GetCursorPos(void *point)')(at);
console.log(JSON.stringify({ monitors, pointer: { x: at.readInt32LE(0), y: at.readInt32LE(4) } }));
