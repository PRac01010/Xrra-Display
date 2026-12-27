import type { DevicePrefs, DisplayInfo, HostCaps, InputEvent, ScreenInfo } from '@xrra/core';

/** A relay this computer registers with, so devices can find it. */
export interface RelayConfig {
  id: 'lan' | 'web';
  url: string;
  /** Short code people can type. Only the public relay needs one; the LAN page is found by address. */
  code?: string;
  /** Connect only while something needs it, because an idle socket on a hosted relay costs money. */
  onDemand: boolean;
}

/** An address to put in the QR code or read aloud. */
export interface Address {
  relay: 'lan' | 'web';
  /** Without the secret, for example `http://192.168.1.20:7575/`. */
  url: string;
  /** "Wi-Fi", "Ethernet", "USB cable". */
  label: string;
}

export interface KnownDevice {
  id: string;
  name: string;
  kind: 'phone' | 'tablet' | 'computer' | 'tv';
  os: string;
  browser: string;
  /** One per place the page is installed on that device, newest last. */
  secrets: string[];
  prefs: DevicePrefs;
  tint: number;
  seen: number;
  /** How pictures got there the last time. */
  path?: 'direct' | 'relay';
}

/** A one-time key with which a known device sets itself up in a second place, such as the Home Screen. */
export interface Ticket {
  secret: string;
  expires: number;
  /** Id of the device. */
  device: string;
}

export interface HostData {
  /** Names this computer's room on every relay. Secret. */
  key: string;
  id: string;
  devices: KnownDevice[];
  /** Those not used yet. Older files have none. */
  tickets?: Ticket[];
}

export interface ScreenRequest {
  key: string;
  name: string;
  screen: ScreenInfo;
  prefs: DevicePrefs;
}

export interface OpenScreen {
  displayId: string;
  mode: 'extend' | 'mirror';
  /** Pixels to capture. The same for everyone who sees the display, see `CapturePool`. */
  w: number;
  h: number;
  /** More than this would be wasted on the device. */
  maxPixels?: number;
  /** Frames per second worth capturing. */
  fps: number;
  /** Changes whenever an existing capture has gone stale. */
  rev: number;
  /** Why this differs from what was asked for. */
  note?: string;
}

/** Something the person at the computer should fix, with a button when we can do it for them. */
export interface Problem {
  id: string;
  title: string;
  detail: string;
  action?: string;
  /** `blocking` means screens will not work at all until it is fixed. */
  level: 'blocking' | 'limited' | 'tip';
}

export interface HostSettings {
  openAtLogin: boolean;
  /** Seconds a monitor stays after its device vanishes. */
  grace: number;
  /** Address of a relay you run yourself. Empty turns it off. */
  relay: string;
  /** Stay connected to that relay even when nothing needs it. */
  relayAlways: boolean;
}

/**
 * What the firewall does with devices that call at an address. `closed`: nothing lets them in. `blocked`: a rule keeps
 * them out. `public`: they are let in, but not on networks marked as public, like this one. `policy`: the company's
 * rules alone count, and they leave this app out. `shut`: everything that comes in is refused.
 */
export type Gate = 'open' | 'closed' | 'blocked' | 'public' | 'policy' | 'shut';

export interface Adapter {
  ip: string;
  label: string;
  kind: 'wifi' | 'ethernet' | 'network' | 'usb' | 'shared' | 'cable' | 'vpn' | 'cellular' | 'virtual';
  name: string;
  /** The program behind a VPN. */
  product?: string;
  /** What the system says about the adapter. */
  about?: string;
  /** Name of the network it is on. */
  network?: string;
  gate?: Gate;
  /** Whether this app can open its own page there. */
  answers?: boolean;
  /** A device has come in here before, on this network. */
  proven: boolean;
}

/** A device that opened the page on the local network. */
export interface Visit {
  at: number;
  from: string;
  /** The address of this computer that it called. */
  to: string;
  /** Its page ran and connected to the relay. */
  calledBack: boolean;
  /** Its browser is too old to run the page. */
  old: boolean;
}

export interface NetworkInfo {
  port: number;
  /** Every one of them, also those no device could use. */
  adapters: Adapter[];
  visits: Visit[];
  /** A firewall from another maker than the system's, which we cannot look into. */
  guard?: string;
  /** An Android device on a cable is ready to use. */
  usb: boolean;
  /** `fix('let-in')` can change the firewall. `fix('firewall')` only shows where. */
  canOpen: boolean;
}

/** Everything the host page needs from its surroundings. Implemented by a plain browser and by the desktop app. */
export interface HostPlatform {
  readonly os: 'mac' | 'windows' | 'linux' | 'browser';
  readonly name: string;
  readonly caps: HostCaps;
  readonly relays: readonly RelayConfig[];
  readonly addresses: readonly Address[];
  readonly displays: readonly DisplayInfo[];
  readonly problems: readonly Problem[];
  /** Address that keeps working when this computer's IP address changes. */
  readonly stable?: string | undefined;
  /** Seconds a monitor stays after its device vanishes. */
  readonly grace: number;
  /** False while the window is hidden. Nobody could answer a question then. */
  readonly shown: boolean;

  load(): Promise<HostData>;
  save(data: HostData): void;
  /** Any of the readonly fields changed. */
  onChange(listener: () => void): () => void;
  /** Creates or updates the monitor for a device. Calling it again with a new size resizes it. */
  open(request: ScreenRequest): Promise<OpenScreen>;
  close(key: string): Promise<void>;
  capture(screen: OpenScreen, audio: boolean): Promise<MediaStream>;
  input(key: string, events: readonly InputEvent[]): void;
  /** Lets go of every button, finger and key this device holds. */
  release(key: string): void;
  fix(problemId: string): Promise<void>;

  /** Browser only: lets the person choose what to share. Must be called from a click. */
  pick?(): Promise<void>;
  /** Desktop app only. */
  readonly settings?: HostSettings;
  setSettings?(patch: Partial<HostSettings>): void;
  /** Seconds of processor time that this window, which encodes the pictures, has used so far. */
  worked?(): Promise<number | undefined>;
  /** Opens the system's own page for arranging monitors. */
  arrange?(): void;
  /** A text report without secrets, for finding out what is wrong. `seen` is what only the page knows. */
  report?(seen: Record<string, unknown>): Promise<string>;
  readonly network?: NetworkInfo;
  /** Looks at the network again. */
  check?(): Promise<void>;
  /** A device was let in for the first time, over this connection of the local relay. */
  newcomer?(peer: string): void;
  /** No code is on screen any more, so the order of the addresses may change. */
  settle?(): void;
}
