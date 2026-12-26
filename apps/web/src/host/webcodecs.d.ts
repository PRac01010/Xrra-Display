// Chromium-only, so TypeScript's DOM library leaves it out. Used only on the host, which is Chromium.
declare class MediaStreamTrackProcessor {
  constructor(init: { track: MediaStreamTrack; maxBufferSize?: number });
  readonly readable: ReadableStream<VideoFrame>;
}
