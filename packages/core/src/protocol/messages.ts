import { hasOwn } from '../bytes.ts';
import { bool, type Infer, int, list, num, obj, oneOf, opt, str, union } from './schema.ts';

/** Bumped only for changes an older peer cannot ignore. */
export const PROTOCOL = 1;

const unit = num(0, 1);
const seq = int(0, Number.MAX_SAFE_INTEGER);

export const screenInfo = obj({
  /** Viewport the picture will fill, in CSS pixels, as currently rotated. */
  w: int(50, 16384),
  h: int(50, 16384),
  dpr: num(0.25, 8),
});
export type ScreenInfo = Infer<typeof screenInfo>;

export const deviceCaps = obj({
  /** RTCPeerConnection exists. */
  rtc: bool,
  /** WebCodecs decoder strings that work here. Empty on plain-http pages. */
  decoders: list(str(40), 16),
  /** Through the relay, can put a new piece into the picture it already has. */
  pieces: opt(bool),
  touch: int(0, 256),
  apple: bool,
});
export type DeviceCaps = Infer<typeof deviceCaps>;

export const devicePrefs = obj({
  mode: oneOf('extend', 'mirror'),
  /** Display id to mirror. Empty means the primary display. */
  source: str(64),
  /** How big things look: working area relative to the device's natural size. */
  size: oneOf('larger', 'normal', 'more-space'),
  quality: oneOf('sharp', 'balanced', 'data-saver'),
  fps: int(5, 120),
  audio: bool,
  touch: oneOf('direct', 'trackpad', 'off'),
  /** What dragging one finger does. */
  drag: oneOf('drag', 'scroll'),
  keyboard: bool,
  link: oneOf('auto', 'rtc', 'relay'),
});
export type DevicePrefs = Infer<typeof devicePrefs>;

export const DEFAULT_PREFS: DevicePrefs = {
  mode: 'extend',
  source: '',
  size: 'normal',
  quality: 'sharp',
  fps: 60,
  audio: false,
  touch: 'direct',
  drag: 'scroll',
  keyboard: true,
  link: 'auto',
};

const prefsPatch = (v: unknown, p: string): Partial<DevicePrefs> => {
  const merged = devicePrefs({ ...DEFAULT_PREFS, ...(typeof v === 'object' && v ? v : {}) }, p);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(merged) as Array<keyof DevicePrefs>) if (v && hasOwn(v, k)) out[k] = merged[k];
  return out as Partial<DevicePrefs>;
};

/**
 * Input carries state, not transitions: a mouse message says where the pointer is and which buttons
 * are down, a touch message lists every finger currently down. The host works out what changed, so
 * a lost packet can never leave a button stuck.
 *
 * `n` orders messages across the reliable and unreliable channels; the host ignores older ones.
 */
export const inputEvent = union('k', {
  /** Mouse, absolute. Buttons: 1 left, 2 right, 4 middle, 8 back, 16 forward. */
  m: obj({ n: seq, x: unit, y: unit, b: int(0, 31) }),
  /** Mouse, relative (trackpad mode), in CSS pixels. */
  r: obj({ n: seq, dx: num(-4000, 4000), dy: num(-4000, 4000), b: int(0, 31) }),
  /** Wheel in CSS pixels, positive is down/right. `z` asks for zoom instead of scroll. */
  w: obj({ n: seq, dx: num(-4000, 4000), dy: num(-4000, 4000), z: opt(bool) }),
  /** Every finger that is down. `c`: the missing ones were taken back, for example a palm, and must not click. */
  t: obj({ n: seq, p: list(obj({ i: int(0, 31), x: unit, y: unit }), 10), c: opt(bool) }),
  /** Pen. Pressure 0 with `d` false is hover. Tilt in degrees. `e` is the eraser end, `b` barrel button. */
  p: obj({
    n: seq,
    x: unit,
    y: unit,
    d: bool,
    q: unit,
    tx: num(-90, 90),
    ty: num(-90, 90),
    e: opt(bool),
    b: opt(bool),
  }),
  /** Pen left the screen. */
  o: obj({ n: seq }),
  /** Physical key by its position (`KeyboardEvent.code`). */
  k: obj({ n: seq, c: str(24), d: bool }),
  /** Text from an on-screen keyboard, dictation or an input method. */
  x: obj({ n: seq, s: str(4000) }),
  /** Let go of everything: the page lost focus or went to the background. */
  u: obj({ n: seq }),
});
export type InputEvent = Infer<typeof inputEvent>;
export const inputBatch = list(inputEvent, 256);

const generation = int(0, 1_000_000_000);
const candidate = obj({
  candidate: str(1024),
  sdpMid: opt(str(64)),
  sdpMLineIndex: opt(int(0, 64)),
  usernameFragment: opt(str(256)),
});

export const linkStats = obj({
  fps: num(0, 1000),
  kbps: num(0, 10_000_000),
  /** Round trip, and time a frame waits in the receiver before it can be shown. */
  rtt: num(0, 60_000),
  buffer: num(0, 60_000),
  decode: num(0, 60_000),
  lost: num(0, 1),
  codec: str(40),
  w: int(0, 16384),
  h: int(0, 16384),
  /** Whether packets go straight to the host, through a TURN server, or through the app's relay. */
  path: oneOf('direct', 'turn', 'relay', 'none'),
});
export type LinkStats = Infer<typeof linkStats>;

export const deviceMsg = union('t', {
  hello: obj({
    v: int(1, 1000),
    id: str(64),
    name: str(80),
    kind: oneOf('phone', 'tablet', 'computer', 'tv'),
    os: str(40),
    browser: str(40),
    screen: screenInfo,
    caps: deviceCaps,
    /** Random per page load. Tells a page that reconnects from a second page on the same device. */
    page: str(32),
    /** Generation of a connection that still works, so a relay hiccup does not restart the video. */
    live: opt(generation),
  }),
  screen: obj({ screen: screenInfo }),
  answer: obj({ gen: generation, sdp: str(100_000) }),
  ice: obj({ gen: generation, c: opt(candidate) }),
  input: obj({ e: inputBatch }),
  prefs: obj({ patch: prefsPatch }),
  /**
   * Ask for the relay path because the direct one failed from this side. `quiet`: nothing arrives directly any more,
   * although the relay answers, so the network itself is fine.
   */
  trouble: obj({ gen: generation, why: oneOf('ice', 'quiet', 'no-frames', 'decode') }),
  /** A picture is on screen. Through the relay this also controls the flow: `f` is the newest frame shown. */
  shown: obj({ gen: generation, f: seq }),
  keyframe: obj({ gen: generation }),
  stats: obj({ s: linkStats }),
  /** Page hidden or shown. The host pauses encoding while hidden. */
  visible: obj({ on: bool }),
  /** Asks for a one-time invite, so the page can be added to the home screen (which has its own storage). */
  ticket: obj({}),
  ping: obj({ id: generation }),
  bye: obj({}),
});
export type DeviceMsg = Infer<typeof deviceMsg>;
export type Hello = Extract<DeviceMsg, { t: 'hello' }>;

const hostCaps = obj({
  /** Can create real extra monitors, so `extend` works. */
  extend: bool,
  input: bool,
  /** Takes raw fingers. Otherwise the device turns gestures into mouse input. */
  touch: bool,
  pen: bool,
  audio: bool,
});
export type HostCaps = Infer<typeof hostCaps>;

const place = int(-100_000, 100_000);
const displayInfo = obj({
  id: str(64),
  name: str(120),
  /** Position and size in the computer's own desktop layout. */
  x: place,
  y: place,
  w: int(0, 32768),
  h: int(0, 32768),
  primary: bool,
});
export type DisplayInfo = Infer<typeof displayInfo>;

export const hostMsg = union('t', {
  /** Someone has to press Allow on the computer. */
  pending: obj({}),
  welcome: obj({
    v: int(1, 1000),
    host: obj({ id: str(64), name: str(80), os: oneOf('mac', 'windows', 'linux', 'browser') }),
    /** Secret for reconnecting without pairing again. Sent once, when first approved. */
    secret: opt(str(64)),
    caps: hostCaps,
    prefs: devicePrefs,
    displays: list(displayInfo, 32),
    /** Colour that tells this device's screen apart from the others. */
    tint: int(0, 255),
    /** Address of this computer that survives a change of IP address. Known about a second after the app starts. */
    stable: opt(str(200)),
  }),
  state: obj({
    phase: oneOf('preparing', 'connecting', 'live', 'paused', 'error'),
    /** Plain-language explanation for the person holding the device. */
    note: opt(str(400)),
  }),
  offer: obj({
    gen: generation,
    sdp: str(100_000),
    ice: opt(list(obj({ urls: str(300), username: opt(str(300)), credential: opt(str(300)) }), 8)),
  }),
  ice: obj({ gen: generation, c: opt(candidate) }),
  /** Video now arrives as sealed binary messages through the relay. */
  relay: obj({ gen: generation, codec: str(40), w: int(1, 16384), h: int(1, 16384) }),
  prefs: obj({ prefs: devicePrefs, displays: list(displayInfo, 32), caps: hostCaps, stable: opt(str(200)) }),
  ticket: obj({ token: str(64) }),
  pong: obj({ id: generation }),
  bye: obj({ why: oneOf('removed', 'stopped', 'quit', 'elsewhere') }),
});
export type HostMsg = Infer<typeof hostMsg>;

export function parseDeviceMsg(json: string): DeviceMsg {
  return deviceMsg(JSON.parse(json), 'device');
}
export function parseHostMsg(json: string): HostMsg {
  return hostMsg(JSON.parse(json), 'host');
}

/** Video through the relay. Header: kind, a spare byte, y, generation, frame number. */
export interface RelayFrame {
  /** An image is the whole picture. A piece replaces some rows of the last image. */
  kind: 'key' | 'delta' | 'image' | 'piece';
  gen: number;
  frame: number;
  /** The first row of a piece. */
  y?: number | undefined;
  data: Uint8Array;
}
const KINDS = ['key', 'delta', 'image', 'piece'] as const;

export function packRelayFrame(f: RelayFrame): Uint8Array {
  const out = new Uint8Array(12 + f.data.length);
  const view = new DataView(out.buffer);
  view.setUint8(0, KINDS.indexOf(f.kind));
  view.setUint16(2, f.y ?? 0);
  view.setUint32(4, f.gen);
  view.setUint32(8, f.frame);
  out.set(f.data, 12);
  return out;
}
export function unpackRelayFrame(bytes: Uint8Array): RelayFrame | null {
  const kind = KINDS[bytes[0] ?? 255];
  if (bytes.length < 12 || !kind) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const y = kind === 'piece' ? view.getUint16(2) : undefined;
  return { kind, gen: view.getUint32(4), frame: view.getUint32(8), y, data: bytes.subarray(12) };
}
