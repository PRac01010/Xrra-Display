import { type DeviceCaps, fromB64, type Hello, randomBytes, type ScreenInfo, toBase32 } from '@xrra/core';

const ua = navigator.userAgent;
const iPhone = /iP(hone|od)/.test(ua);
// iPads have claimed to be Macs since iPadOS 13.
const iPad = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
const android = /Android/.test(ua);

export const isApple = iPhone || iPad || /Macintosh/.test(ua);
export const isIos = iPhone || iPad;
export const isAndroid = android;
export const isStandalone =
  (navigator as { standalone?: boolean }).standalone === true ||
  matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;

function describe(): Pick<Hello, 'kind' | 'os' | 'browser' | 'name'> {
  const os = isIos ? (iPad ? 'iPadOS' : 'iOS') : android ? 'Android' : osName();
  const browser = /SamsungBrowser/.test(ua)
    ? 'Samsung Internet'
    : /Silk/.test(ua)
      ? 'Silk'
      : /Edg/.test(ua)
        ? 'Edge'
        : /Firefox|FxiOS/.test(ua)
          ? 'Firefox'
          : /Chrome|CriOS/.test(ua)
            ? 'Chrome'
            : /Safari/.test(ua)
              ? 'Safari'
              : 'Browser';
  const tv = /TV|AFT[A-Z]|BRAVIA/.test(ua);
  const kind = tv ? 'tv' : iPhone || (android && /Mobile/.test(ua)) ? 'phone' : iPad || android ? 'tablet' : 'computer';
  const model = android ? /;\s*([^;)]+?)(?: Build\/|\))/.exec(ua)?.[1] : undefined;
  const name = iPad
    ? 'iPad'
    : iPhone
      ? 'iPhone'
      : model && model !== 'K'
        ? model
        : `${os} ${kind === 'computer' ? 'computer' : kind}`;
  return { kind, os, browser, name: name.slice(0, 80) };
}
function osName(): string {
  if (/Windows/.test(ua)) return 'Windows';
  if (/Macintosh/.test(ua)) return 'macOS';
  if (/CrOS/.test(ua)) return 'ChromeOS';
  return 'Linux';
}
export const about = describe();

/** H.264 strings from most to least demanding, for the relay path. */
const DECODERS = ['avc1.640034', 'avc1.64002a', 'avc1.42e034', 'avc1.42e02a'];

export async function capabilities(): Promise<DeviceCaps> {
  const decoders: string[] = [];
  if (typeof VideoDecoder !== 'undefined')
    for (const codec of DECODERS) {
      const r = await VideoDecoder.isConfigSupported({ codec, optimizeForLatency: true }).catch(() => null);
      if (r?.supported) decoders.push(codec);
    }
  return {
    rtc: typeof RTCPeerConnection !== 'undefined',
    decoders,
    pieces: true,
    touch: navigator.maxTouchPoints || 0,
    apple: isApple,
  };
}

export function screenOf(el: HTMLElement): ScreenInfo {
  const r = el.getBoundingClientRect();
  const clamp = (n: number): number => Math.min(16384, Math.max(50, Math.round(n)));
  return { w: clamp(r.width), h: clamp(r.height), dpr: Math.round((window.devicePixelRatio || 1) * 1000) / 1000 };
}

/** The same, but on-screen keyboards do not count: on older Android they shorten the page. */
export function screenWithout(field: HTMLElement, el: HTMLElement): () => ScreenInfo {
  let size = screenOf(el);
  return () => {
    const now = screenOf(el);
    if (document.activeElement !== field || now.w !== size.w || now.h >= size.h) size = now;
    return size;
  };
}

interface Saved {
  id: string;
  hosts: Record<string, { secret: string; name: string; stable?: string | undefined }>;
}
const KEY = 'xrra-device';

function read(): Saved {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Saved | null;
    if (v && typeof v.id === 'string' && v.hosts) return v;
  } catch {
    // Private browsing or a damaged entry. Pairing still works, it just is not remembered.
  }
  return { id: toBase32(randomBytes(15)), hosts: {} };
}

/** What this browser remembers about the computers it has been paired with. */
export class Memory {
  private data = read();

  constructor() {
    this.write();
  }
  get id(): string {
    return this.data.id;
  }
  /** Rooms of computers seen before, most recent last. */
  get rooms(): Array<{ room: string; name: string; stable: string }> {
    return Object.entries(this.data.hosts).map(([room, h]) => ({ room, name: h.name, stable: h.stable ?? '' }));
  }
  secret(room: string): Uint8Array | null {
    try {
      const s = this.data.hosts[room]?.secret;
      const bytes = s ? fromB64(s) : null;
      return bytes?.length === 32 ? bytes : null;
    } catch {
      return null;
    }
  }
  remember(room: string, secret: string | undefined, name: string, stable?: string): void {
    const known = this.data.hosts[room];
    const next = secret ?? known?.secret;
    if (!next) return;
    delete this.data.hosts[room];
    this.data.hosts[room] = { secret: next, name, stable };
    this.write();
  }
  forget(room: string): void {
    delete this.data.hosts[room];
    this.write();
  }
  private write(): void {
    try {
      localStorage.setItem(KEY, JSON.stringify(this.data));
    } catch {}
  }
}

let adding = /[#&]add=1/.test(location.hash);
/** The page moved to its lasting address in the middle of being added to the Home Screen. True once. */
export function resumeAdding(): boolean {
  const was = adding;
  adding = false;
  return was;
}

/** `#r=<room or code>&k=<one-time secret>` */
export function readHash(hash = location.hash): { room: string; token: Uint8Array | null } {
  const q = new URLSearchParams(hash.replace(/^#/, ''));
  let token: Uint8Array | null = null;
  try {
    const t = fromB64(q.get('k') ?? '');
    if (t.length === 32) token = t;
  } catch {}
  return { room: (q.get('r') ?? '').slice(0, 32), token };
}
export function hashFor(room: string, token = '', add = false): string {
  const parts = [room && `r=${room}`, token && `k=${token}`, add && 'add=1'].filter(Boolean);
  return parts.length ? `#${parts.join('&')}` : '';
}
export function writeHash(room: string, token = ''): void {
  history.replaceState(null, '', location.pathname + location.search + hashFor(room, token));
}

/** Whether the computer in this room also answers at another address, for example a name instead of a number. */
export function answers(host: string, room: string, ms = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(`ws://${host}/api/ws`);
    } catch {
      return resolve(false);
    }
    const done = (ok: boolean): void => {
      clearTimeout(timer);
      ws.onopen = ws.onmessage = ws.onerror = null;
      ws.close();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), ms);
    ws.onopen = () => ws.send(JSON.stringify({ t: 'join', v: 1, room }));
    // The first thing a relay says is which room it has.
    ws.onmessage = (e) => done(String(e.data).includes(`"${room}"`));
    ws.onerror = () => done(false);
  });
}
