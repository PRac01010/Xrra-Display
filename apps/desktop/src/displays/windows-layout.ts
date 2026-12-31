/** Binary layouts shared with our driver and with user32's display configuration calls. No system calls here. */
import type { Rect } from '@xrra/core';

export interface TargetId {
  /** LUID as one number. Changes when the driver restarts. */
  adapter: bigint;
  id: number;
}

export interface PixelSize {
  width: number;
  height: number;
}
export interface PixelMode extends PixelSize {
  hz: number;
  /** The monitor itself only knows this size lying on its side, so Windows has to turn the picture. */
  turned?: boolean;
}

/** "d67949af-2158-…" to the mixed-endian bytes Windows uses. */
export function guidBytes(guid: string): Buffer {
  const hex = Buffer.from(guid.replace(/-/g, ''), 'hex');
  return Buffer.concat([
    Buffer.from(hex.subarray(0, 4)).reverse(),
    Buffer.from(hex.subarray(4, 6)).reverse(),
    Buffer.from(hex.subarray(6, 8)).reverse(),
    hex.subarray(8),
  ]);
}

// ---- Our driver: apps/desktop/native/windows/driver/Protocol.h

export const DRIVER = {
  INTERFACE: guidBytes('d67949af-2158-4651-964c-2fbfa7c6790a'),
  PROTOCOL: 2,
  VERSION: 0x222000,
  ADD: 0x22e004,
  REMOVE: 0x22e008,
  QUERY: 0x22e00c,
} as const;

export const VERSION_SIZE = 16;
export const TARGET_SIZE = 16;
export const QUERY_SIZE = 48;

/** Stable, so Windows recognises the monitor next time. Never 0, which the driver reserves. */
export function monitorId(key: string): number {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(key, 'utf8')) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return hash || 1;
}

/** A monitor name is 13 ASCII characters. */
export function monitorName(name: string): string {
  const ascii = name
    .normalize('NFKD')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return ascii.slice(0, 13).trim() || 'Xrra Display';
}

/** `turned` is the size when the device is held the other way, if that is not just the same one turned. */
export function encodeAdd(id: number, mode: PixelMode, name: string, turned: PixelSize = { width: 0, height: 0 }) {
  const out = Buffer.alloc(40);
  const numbers = [id, mode.width, mode.height, mode.hz, turned.width, turned.height];
  numbers.forEach((value, i) => void out.writeUInt32LE(value, i * 4));
  out.write(monitorName(name), 24, 13, 'ascii');
  return out;
}

/** Whether a monitor can switch to a mode without being plugged in again: ModeList in driver/Monitors.cpp. */
export function offers({ mode, turned }: { mode: PixelMode; turned: PixelSize }, wanted: PixelMode): boolean {
  const fits = [mode, turned].some((size) => size.width === wanted.width && size.height === wanted.height);
  return fits && (wanted.hz === mode.hz || wanted.hz === 60);
}

export function encodeId(id: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(id);
  return out;
}

export function parseVersion(from: Buffer) {
  return {
    protocol: from.readUInt32LE(0),
    /** 0 when monitors can be added, otherwise an NTSTATUS. */
    adapterStatus: from.readUInt32LE(4),
    maxMonitors: from.readUInt32LE(8),
    monitors: from.readUInt32LE(12),
  };
}

export function parseTarget(from: Buffer): TargetId {
  return { id: from.readUInt32LE(0), adapter: from.readBigUInt64LE(4) };
}

export function parseQuery(from: Buffer) {
  return {
    target: parseTarget(from),
    connector: from.readUInt32LE(12),
    mode: { width: from.readUInt32LE(16), height: from.readUInt32LE(20), hz: from.readUInt32LE(24) },
    turned: { width: from.readUInt32LE(28), height: from.readUInt32LE(32) },
    swapChains: from.readUInt32LE(36),
    frames: Number(from.readBigUInt64LE(40)),
  };
}

// ---- QueryDisplayConfig and SetDisplayConfig

export const PATH_SIZE = 72;
export const MODE_SIZE = 64;
const PATH_ACTIVE = 1;
const NO_MODE = 0xffffffff;
const MODE_TYPE_SOURCE = 1;

export interface DisplayPath {
  source: TargetId;
  target: TargetId;
  sourceMode: number;
  /** Degrees Windows turns the picture by. */
  rotation: number;
  hz: number;
  active: boolean;
  /** Whether a monitor is plugged in there. */
  available: boolean;
}

export interface Topology {
  paths: Buffer;
  modes: Buffer;
}

export function parsePath(paths: Buffer, index: number): DisplayPath {
  const at = index * PATH_SIZE;
  const denominator = paths.readUInt32LE(at + 52);
  return {
    source: { adapter: paths.readBigUInt64LE(at), id: paths.readUInt32LE(at + 8) },
    sourceMode: paths.readUInt32LE(at + 12),
    target: { adapter: paths.readBigUInt64LE(at + 20), id: paths.readUInt32LE(at + 28) },
    rotation: (Math.max(1, paths.readUInt32LE(at + 40)) - 1) * 90,
    hz: denominator ? paths.readUInt32LE(at + 48) / denominator : 0,
    available: paths.readUInt32LE(at + 60) !== 0,
    active: (paths.readUInt32LE(at + 68) & PATH_ACTIVE) !== 0,
  };
}

export function parsePaths(paths: Buffer): DisplayPath[] {
  return Array.from({ length: paths.length / PATH_SIZE }, (_, i) => parsePath(paths, i));
}

export const same = (a: TargetId, b: TargetId): boolean => a.id === b.id && a.adapter === b.adapter;

/**
 * Where a path's picture sits on the desktop, in physical pixels. For a monitor that stands upright, Windows gives the
 * position on the desktop but the size from before the picture was turned.
 */
export function sourceRect(topology: Topology, path: DisplayPath): Rect | null {
  const at = path.sourceMode * MODE_SIZE;
  if (path.sourceMode === NO_MODE || at + MODE_SIZE > topology.modes.length) return null;
  if (topology.modes.readUInt32LE(at) !== MODE_TYPE_SOURCE) return null;
  const [width, height] = [topology.modes.readUInt32LE(at + 16), topology.modes.readUInt32LE(at + 20)];
  const [w, h] = path.rotation % 180 ? [height, width] : [width, height];
  return { x: topology.modes.readInt32LE(at + 28), y: topology.modes.readInt32LE(at + 32), w, h };
}

export type Placement = 'extended' | 'cloned' | 'off';

export function placement(active: readonly DisplayPath[], target: TargetId): Placement {
  const mine = active.find((path) => same(path.target, target));
  if (!mine) return 'off';
  return active.some((path) => path !== mine && same(path.source, mine.source)) ? 'cloned' : 'extended';
}

/**
 * The current arrangement plus our monitor showing its own picture. Null if Windows offers no way to do so.
 * `all` lists every possible connection, `active` the ones in use.
 */
export function withExtended(all: Topology, active: Topology, target: TargetId): Topology | null {
  const used = parsePaths(active.paths);
  const others = used.flatMap((path, i) => (same(path.target, target) ? [] : [{ path, i }]));
  const candidates = parsePaths(all.paths);
  const chosen = candidates.findIndex(
    (path) =>
      same(path.target, target) && path.available && !others.some((other) => same(other.path.source, path.source)),
  );
  if (chosen < 0) return null;
  const mine = Buffer.from(all.paths.subarray(chosen * PATH_SIZE, (chosen + 1) * PATH_SIZE));
  mine.writeUInt32LE(NO_MODE, 12);
  mine.writeUInt32LE(NO_MODE, 32);
  mine.writeUInt32LE((mine.readUInt32LE(68) | PATH_ACTIVE) >>> 0, 68);
  const kept = others.map(({ i }) => active.paths.subarray(i * PATH_SIZE, (i + 1) * PATH_SIZE));
  return { paths: Buffer.concat([...kept, mine]), modes: active.modes };
}

// ---- DEVMODEW

export const DEVMODE_SIZE = 220;
const FIELDS = 0x80 | 0x80000 | 0x100000 | 0x400000; // orientation, width, height, frequency

/** Quarter turns, as Windows counts them. */
export const orientationOf = (mode: PixelMode): number => (mode.turned ? 1 : 0);

/** Leaves the position alone: Windows keeps the one it remembers for this monitor. */
export function encodeDevMode(mode: PixelMode): Buffer {
  const out = emptyDevMode();
  out.writeUInt32LE(FIELDS, 72);
  out.writeUInt32LE(orientationOf(mode), 84);
  out.writeUInt32LE(mode.width, 172);
  out.writeUInt32LE(mode.height, 176);
  out.writeUInt32LE(mode.hz, 184);
  return out;
}

export function emptyDevMode(): Buffer {
  const out = Buffer.alloc(DEVMODE_SIZE);
  out.writeUInt16LE(DEVMODE_SIZE, 68);
  return out;
}

export function parseDevMode(from: Buffer): PixelMode & { x: number; y: number; orientation: number } {
  return {
    x: from.readInt32LE(76),
    y: from.readInt32LE(80),
    orientation: from.readUInt32LE(84),
    width: from.readUInt32LE(172),
    height: from.readUInt32LE(176),
    hz: from.readUInt32LE(184),
  };
}

// ---- DISPLAY_DEVICEW

export function emptyDisplayDevice(): Buffer {
  const out = Buffer.alloc(840);
  out.writeUInt32LE(out.length, 0);
  return out;
}

export function parseDisplayDevice(from: Buffer): { name: string; active: boolean } {
  return { name: from.toString('utf16le', 4, 68).split('\0')[0] ?? '', active: (from.readUInt32LE(324) & 1) !== 0 };
}

// ---- DisplayConfigGetDeviceInfo and its undocumented scale requests

export const DEVICE_INFO = { SOURCE_NAME: 1, GET_SCALE: -3, SET_SCALE: -4 } as const;

export function deviceInfo(type: number, size: number, of: TargetId): Buffer {
  const out = Buffer.alloc(size);
  out.writeInt32LE(type, 0);
  out.writeUInt32LE(size, 4);
  out.writeBigUInt64LE(of.adapter, 8);
  out.writeUInt32LE(of.id, 16);
  return out;
}

const SCALES = [100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500];

/** `min`, `current` and `max` as Windows reports them: steps away from the scale it recommends. */
export function scaleStep(scale: number, range: { min: number; max: number }): number {
  const recommended = -range.min;
  const percent = scale * 100;
  let wanted = 0;
  SCALES.forEach((step, i) => {
    if (Math.abs(step - percent) < Math.abs((SCALES[wanted] ?? 0) - percent)) wanted = i;
  });
  return Math.min(range.max, Math.max(range.min, wanted - recommended));
}

export function scaleOf(range: { min: number; current: number }): number {
  return (SCALES[range.current - range.min] ?? 100) / 100;
}

const turn = ({ width, height, hz }: PixelMode): PixelMode => ({ width: height, height: width, hz, turned: true });

/** The offered mode closest in shape, then in size, as it is or turned, for drivers that only know fixed modes. */
export function closestMode(offered: readonly PixelMode[], wanted: PixelMode): PixelMode | null {
  const cost = (mode: PixelMode) =>
    Math.abs(Math.log((mode.width * wanted.height) / (mode.height * wanted.width))) * 4 +
    Math.abs(Math.log((mode.width * mode.height) / (wanted.width * wanted.height))) +
    Math.abs(mode.hz - wanted.hz) / 1000;
  let best: PixelMode | null = null;
  for (const mode of [...offered, ...offered.map(turn)]) if (!best || cost(mode) < cost(best)) best = mode;
  return best;
}
