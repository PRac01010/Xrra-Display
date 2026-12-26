import type { InputEvent } from '@xrra/core';
import type { HostData, HostPlatform, HostSettings, NetworkInfo, OpenScreen, ScreenRequest } from './platform.ts';

/** What the desktop app knows, sent to its window whenever something changes. */
export type HostState = Pick<
  HostPlatform,
  'name' | 'caps' | 'relays' | 'addresses' | 'displays' | 'problems' | 'stable' | 'grace' | 'shown'
> & { os: 'mac' | 'windows' | 'linux'; settings: HostSettings; network: NetworkInfo };

/** Functions the desktop app's preload script puts on `window.xrraBridge`. */
export interface HostBridge {
  state(): Promise<HostState>;
  onState(listener: (s: HostState) => void): void;
  load(): Promise<HostData>;
  save(data: HostData): void;
  open(request: ScreenRequest): Promise<OpenScreen>;
  close(key: string): Promise<void>;
  /** The next `getDisplayMedia` call gets this display. */
  aim(displayId: string): Promise<void>;
  input(key: string, events: readonly InputEvent[]): void;
  release(key: string): void;
  fix(problemId: string): Promise<void>;
  setSettings(patch: Partial<HostSettings>): void;
  worked(): Promise<number | undefined>;
  arrange(): void;
  report(seen: Record<string, unknown>): Promise<string>;
  check(): Promise<void>;
  newcomer(peer: string): void;
  settle(): void;
  /** The app is about to quit: say goodbye to the devices, then resolve. */
  onQuit(listener: () => Promise<void>): void;
}
