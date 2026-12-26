import type { DeviceMsg, HostMsg, LinkStats } from '@xrra/core';

export type LostReason = 'ice' | 'no-frames' | 'decode';

export interface ViewEvents {
  /** Reaches the host by whatever path is available. */
  signal(m: DeviceMsg): void;
  message(m: HostMsg): void;
  /** The first picture is on screen, or the connection is back from the dead. */
  first(): void;
  /** Nothing arrives any more, not even signs of life, or it does again. */
  quiet(on: boolean): void;
  /** The picture changed size. */
  resized(): void;
  lost(why: LostReason): void;
  /** The browser wants a tap before it plays anything. */
  blocked(): void;
}

/** One connection and the element showing its picture. */
export interface View {
  readonly kind: 'rtc' | 'relay';
  readonly gen: number;
  readonly el: HTMLVideoElement | HTMLCanvasElement;
  readonly width: number;
  readonly height: number;
  /** False when the message could not be handed over. */
  send(m: DeviceMsg, fast: boolean): boolean;
  stats(): Promise<LinkStats | null>;
  play(): void;
  close(): void;
}
