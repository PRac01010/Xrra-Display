// biome-ignore-all format: one table row per line pair keeps this reviewable
import { hasOwn } from '../bytes.ts';

/** KeyboardEvent.code -> [Linux evdev, macOS virtual key, Windows scan code (0x100 = extended)]. */
type Row = readonly [evdev: number, mac: number | null, win: number | null];

const ROWS: Record<string, Row> = {
  Escape: [1, 53, 0x01], Digit1: [2, 18, 0x02], Digit2: [3, 19, 0x03], Digit3: [4, 20, 0x04], Digit4: [5, 21, 0x05],
  Digit5: [6, 23, 0x06], Digit6: [7, 22, 0x07], Digit7: [8, 26, 0x08], Digit8: [9, 28, 0x09], Digit9: [10, 25, 0x0a],
  Digit0: [11, 29, 0x0b], Minus: [12, 27, 0x0c], Equal: [13, 24, 0x0d], Backspace: [14, 51, 0x0e], Tab: [15, 48, 0x0f],
  KeyQ: [16, 12, 0x10], KeyW: [17, 13, 0x11], KeyE: [18, 14, 0x12], KeyR: [19, 15, 0x13], KeyT: [20, 17, 0x14],
  KeyY: [21, 16, 0x15], KeyU: [22, 32, 0x16], KeyI: [23, 34, 0x17], KeyO: [24, 31, 0x18], KeyP: [25, 35, 0x19],
  BracketLeft: [26, 33, 0x1a], BracketRight: [27, 30, 0x1b], Enter: [28, 36, 0x1c], ControlLeft: [29, 59, 0x1d],
  KeyA: [30, 0, 0x1e], KeyS: [31, 1, 0x1f], KeyD: [32, 2, 0x20], KeyF: [33, 3, 0x21], KeyG: [34, 5, 0x22],
  KeyH: [35, 4, 0x23], KeyJ: [36, 38, 0x24], KeyK: [37, 40, 0x25], KeyL: [38, 37, 0x26], Semicolon: [39, 41, 0x27],
  Quote: [40, 39, 0x28], Backquote: [41, 50, 0x29], ShiftLeft: [42, 56, 0x2a], Backslash: [43, 42, 0x2b],
  KeyZ: [44, 6, 0x2c], KeyX: [45, 7, 0x2d], KeyC: [46, 8, 0x2e], KeyV: [47, 9, 0x2f], KeyB: [48, 11, 0x30],
  KeyN: [49, 45, 0x31], KeyM: [50, 46, 0x32], Comma: [51, 43, 0x33], Period: [52, 47, 0x34], Slash: [53, 44, 0x35],
  ShiftRight: [54, 60, 0x36], NumpadMultiply: [55, 67, 0x37], AltLeft: [56, 58, 0x38], Space: [57, 49, 0x39],
  CapsLock: [58, 57, 0x3a], F1: [59, 122, 0x3b], F2: [60, 120, 0x3c], F3: [61, 99, 0x3d], F4: [62, 118, 0x3e],
  F5: [63, 96, 0x3f], F6: [64, 97, 0x40], F7: [65, 98, 0x41], F8: [66, 100, 0x42], F9: [67, 101, 0x43],
  F10: [68, 109, 0x44], NumLock: [69, 71, 0x45], ScrollLock: [70, null, 0x46], Numpad7: [71, 89, 0x47],
  Numpad8: [72, 91, 0x48], Numpad9: [73, 92, 0x49], NumpadSubtract: [74, 78, 0x4a], Numpad4: [75, 86, 0x4b],
  Numpad5: [76, 87, 0x4c], Numpad6: [77, 88, 0x4d], NumpadAdd: [78, 69, 0x4e], Numpad1: [79, 83, 0x4f],
  Numpad2: [80, 84, 0x50], Numpad3: [81, 85, 0x51], Numpad0: [82, 82, 0x52], NumpadDecimal: [83, 65, 0x53],
  IntlBackslash: [86, 10, 0x56], F11: [87, 103, 0x57], F12: [88, 111, 0x58], IntlRo: [89, 94, 0x73],
  NumpadEnter: [96, 76, 0x11c], ControlRight: [97, 62, 0x11d], NumpadDivide: [98, 75, 0x135],
  PrintScreen: [99, null, 0x137], AltRight: [100, 61, 0x138], Home: [102, 115, 0x147], ArrowUp: [103, 126, 0x148],
  PageUp: [104, 116, 0x149], ArrowLeft: [105, 123, 0x14b], ArrowRight: [106, 124, 0x14d], End: [107, 119, 0x14f],
  ArrowDown: [108, 125, 0x150], PageDown: [109, 121, 0x151], Insert: [110, 114, 0x152], Delete: [111, 117, 0x153],
  AudioVolumeMute: [113, 74, 0x120], AudioVolumeDown: [114, 73, 0x12e], AudioVolumeUp: [115, 72, 0x130],
  NumpadEqual: [117, 81, 0x59], Pause: [119, null, null], IntlYen: [124, 93, 0x7d], MetaLeft: [125, 55, 0x15b],
  MetaRight: [126, 54, 0x15c], ContextMenu: [127, 110, 0x15d], MediaTrackNext: [163, null, 0x119],
  MediaPlayPause: [164, null, 0x122], MediaTrackPrevious: [165, null, 0x110],
};

export type HostOs = 'mac' | 'windows' | 'linux';

/** Native key number, or null for a key this system does not have. X11 keycodes are evdev + 8. */
export function nativeKey(code: string, os: HostOs): number | null {
  if (!hasOwn(ROWS, code)) return null;
  const row = ROWS[code] as Row;
  return os === 'linux' ? row[0] + 8 : os === 'mac' ? row[1] : row[2];
}

export const KEY_CODES: readonly string[] = Object.keys(ROWS);

const SWAP: Record<string, string> = {
  MetaLeft: 'ControlLeft', MetaRight: 'ControlRight', ControlLeft: 'MetaLeft', ControlRight: 'MetaRight',
};

/**
 * Cmd+C on an iPad keyboard should copy on a Windows computer, and Ctrl+C on an Android keyboard
 * should copy on a Mac. When the two sides disagree about the shortcut key, swap the pair.
 */
export function translateKey(code: string, deviceIsApple: boolean, os: HostOs): string {
  return deviceIsApple !== (os === 'mac') ? (SWAP[code] ?? code) : code;
}
