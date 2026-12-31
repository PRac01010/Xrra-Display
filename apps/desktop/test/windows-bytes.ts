/** The buffers in which Windows describes its arrangement of monitors. */
import type { PixelMode, TargetId } from '../src/displays/windows-layout.ts';

export const NO_MODE = 0xffffffff;

export interface FakePath {
  source: TargetId;
  target: TargetId;
  active: boolean;
  mode?: number;
  turned?: boolean;
}

export function pathBytes(path: FakePath): Buffer {
  const out = Buffer.alloc(72);
  out.writeBigUInt64LE(path.source.adapter, 0);
  out.writeUInt32LE(path.source.id, 8);
  out.writeUInt32LE(path.mode ?? NO_MODE, 12);
  out.writeBigUInt64LE(path.target.adapter, 20);
  out.writeUInt32LE(path.target.id, 28);
  out.writeUInt32LE(path.mode ?? NO_MODE, 32);
  out.writeUInt32LE(path.turned ? 2 : 1, 40);
  out.writeUInt32LE(60, 48);
  out.writeUInt32LE(1, 52);
  out.writeUInt32LE(1, 60);
  out.writeUInt32LE(path.active ? 1 : 0, 68);
  return out;
}

/** Seen on Windows: the position is that of the turned picture, but the size is still the one before turning. */
export function modeBytes(x: number, y: number, mode: PixelMode): Buffer {
  const [width, height] = mode.turned ? [mode.height, mode.width] : [mode.width, mode.height];
  const out = Buffer.alloc(64);
  out.writeUInt32LE(1, 0);
  out.writeUInt32LE(width, 16);
  out.writeUInt32LE(height, 20);
  out.writeInt32LE(x, 28);
  out.writeInt32LE(y, 32);
  return out;
}

export const GPU = 7n;
export const IDD = 0x1_0000_0009n;
export const screen = { source: { adapter: GPU, id: 0 }, target: { adapter: GPU, id: 0x11 }, active: true, mode: 0 };
