import type { HostMsg } from '@xrra/core';

export interface Quality {
  /** Bits per second. */
  bitrate: number;
  fps: number;
  /** Shrink the picture if it has more pixels than this. For devices whose decoder gives up. */
  maxPixels: number;
}

export interface SendStats {
  /** For example `video/h264`. */
  codec: string;
  /** Sent since the connection began. */
  frames: number;
  encoder: string;
  /** Whether the graphics chip encodes. Missing when the browser does not say. */
  hardware?: boolean;
  /** `cpu`, `bandwidth` or `none`. */
  limit: string;
  /** Pictures per second and time to encode one, since the last time somebody asked. */
  fps: number;
  encodeMs: number;
}

/** One way of getting the picture to a device. */
export interface Link {
  readonly kind: 'rtc' | 'relay';
  readonly gen: number;
  /** Done once nothing reads the track before any more. */
  setVideo(track: MediaStreamTrack): Promise<void>;
  /**
   * Stops using the video, so that its capture can end. The last picture stays until the next `setVideo`.
   * Goes on when `track` is one that it has already given up, and only waits until nothing reads that any more.
   */
  letGo(track?: MediaStreamTrack): Promise<void>;
  setAudio(track: MediaStreamTrack | null): Promise<void>;
  setQuality(q: Quality): Promise<void>;
  setPaused(paused: boolean): Promise<void>;
  /** False when the message could not be handed over. */
  send(m: HostMsg): boolean;
  stats(): Promise<SendStats | null>;
  close(): void;
}
