import type { DisplayMode, Rect, Scaling } from '@xrra/core';

export type Place = Pick<Rect, 'x' | 'y'>;

/** What we know about a new monitor's place on the desktop. Enough to find it among Electron's displays. */
export interface PlacedDisplay {
  /** macOS: CGDirectDisplayID, which equals Electron's display id. */
  nativeId?: number;
  /** Windows and Linux: position in physical desktop pixels. */
  rect?: Rect;
  /** It is not in `MonitorRequest.place`, because that is taken or next to nothing. Asking again later may help. */
  makeshift?: boolean;
  /** Monitors of other devices that are in makeshift places too, now that everything has been arranged. */
  others?: { key: string; place: Place }[];
}

export interface BackendStatus {
  /** `ready` can create monitors now. `installable` needs one approval first. */
  state: 'ready' | 'installable' | 'unavailable';
  /** One plain sentence for the person at the computer. Empty if this backend has nothing to add. */
  detail: string;
}

export interface MonitorRequest {
  /** Stable per device, so the system remembers its arrangement. */
  key: string;
  /** Shown in the system's display settings. */
  name: string;
  mode: DisplayMode;
  /** Where it was last time, in physical desktop pixels, for systems that do not remember that themselves. */
  place?: Place | undefined;
}

/** Creates real monitors. One implementation per system; the manager tries them in order. */
export interface DisplayBackend {
  readonly id: string;
  readonly scaling: Scaling;
  /** Monitors stay where it puts them. So when the neighbour of one goes away, it has to be asked to close the gap. */
  readonly arranges?: boolean;
  status(): Promise<BackendStatus>;
  /** One-time setup that may show the system's own permission prompt. */
  install?(): Promise<void>;
  uninstall?(): Promise<void>;
  /** Resolves once the monitor is part of the extended desktop. */
  create(request: MonitorRequest): Promise<PlacedDisplay>;
  /** Changes size or rotation. Keeps the same monitor identity. */
  update(request: MonitorRequest): Promise<PlacedDisplay>;
  destroy(key: string): Promise<void>;
  /** Removes everything this backend created. Must also hold if the app is killed. */
  dispose(): Promise<void>;
}

export class DisplayError extends Error {
  override name = 'DisplayError';
}
