import type { HostPlatform, OpenScreen } from './platform.ts';

export interface Capture {
  track: MediaStreamTrack;
  release(): void;
}

/** Stops all reading of a track and of copies of it. */
type LetGo = (track: MediaStreamTrack) => Promise<void> | undefined;

interface Source {
  stream: Promise<MediaStream>;
  displayId: string;
  rev: number;
  /** What was handed out. */
  tracks: Map<MediaStreamTrack, LetGo | undefined>;
  over: boolean;
}

/** Two screens with the same key can share a capture. */
export const captureKey = (s: OpenScreen): string => `${s.displayId}:${s.w}x${s.h}@${s.fps}:${s.rev}`;

/** Shares one capture between every device showing the same display. */
export class CapturePool {
  private readonly sources = new Map<string, Source>();
  /** The system lets a page pick one display at a time, so captures must start one after another. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(private readonly platform: Pick<HostPlatform, 'capture'>) {}

  video(screen: OpenScreen, letGo?: LetGo): Promise<Capture> {
    // Chromium gives a second capture of a display the size and the faults of the first. So the old one ends before.
    for (const [key, s] of this.sources)
      if (key.startsWith('v:') && s.displayId === screen.displayId && s.rev !== screen.rev) this.end(key, s);
    return this.take(`v:${captureKey(screen)}`, screen, false, letGo);
  }
  audio(screen: OpenScreen): Promise<Capture> {
    return this.take(`a:${screen.rev}`, screen, true);
  }

  /** The next request starts a new capture. Those who still use the old one hear that it ended. */
  forget(screen: OpenScreen): void {
    const key = `v:${captureKey(screen)}`;
    const source = this.sources.get(key);
    if (source) this.end(key, source);
  }

  private end(key: string, source: Source): void {
    if (this.sources.get(key) === source) this.sources.delete(key);
    source.over = true;
    source.stream
      .then((s) => {
        for (const t of s.getTracks()) {
          // Chromium holds on to the last thirty or so streams. A listener would make it keep the device's session too.
          t.onended = null;
          t.stop();
        }
      })
      .catch(() => {});
    // As long as anybody reads a copy, the old capture lives on, so the next one waits for that too.
    this.turn = Promise.allSettled([this.turn, ...[...source.tracks].map(([t, letGo]) => letGo?.(t))]);
    for (const t of source.tracks.keys()) {
      t.stop();
      // Browsers only report an end that they caused.
      t.dispatchEvent(new Event('ended'));
    }
  }

  private async take(key: string, screen: OpenScreen, audio: boolean, letGo?: LetGo): Promise<Capture> {
    let source = this.sources.get(key);
    if (!source) {
      const stream = this.turn.then(() => this.platform.capture(screen, audio));
      this.turn = stream.catch(() => {});
      source = { stream, displayId: screen.displayId, rev: screen.rev, tracks: new Map(), over: false };
      this.sources.set(key, source);
    }
    const mine = source;
    try {
      const stream = await mine.stream;
      const original = audio ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
      if (mine.over || !original || original.readyState === 'ended')
        throw new Error(audio ? 'no-audio' : 'capture-ended');
      // One listener, however many devices come and go while the original lives.
      original.onended = () => {
        if (this.sources.get(key) === mine) this.sources.delete(key);
      };
      const track = original.clone();
      mine.tracks.set(track, letGo);
      return {
        track,
        release: () => {
          if (!mine.tracks.delete(track)) return;
          track.stop();
          if (!mine.tracks.size) this.end(key, mine);
        },
      };
    } catch (e) {
      if (!mine.tracks.size) this.end(key, mine);
      throw e;
    }
  }
}
