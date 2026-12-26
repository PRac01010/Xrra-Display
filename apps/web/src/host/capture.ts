import type { HostPlatform, OpenScreen } from './platform.ts';

export interface Capture {
  track: MediaStreamTrack;
  release(): void;
}

interface Source {
  stream: Promise<MediaStream>;
  users: number;
}

/** Two screens with the same key can share a capture. */
export const captureKey = (s: OpenScreen): string => `${s.displayId}:${s.w}x${s.h}@${s.fps}:${s.rev}`;

/** Shares one capture between every device showing the same display. */
export class CapturePool {
  private readonly sources = new Map<string, Source>();
  /** The system lets a page pick one display at a time, so captures must start one after another. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(private readonly platform: Pick<HostPlatform, 'capture'>) {}

  video(screen: OpenScreen): Promise<Capture> {
    return this.take(`v:${captureKey(screen)}`, screen, false);
  }
  audio(screen: OpenScreen): Promise<Capture> {
    return this.take(`a:${screen.rev}`, screen, true);
  }

  /** The next request starts a new capture. Those who still use the old one keep it. */
  forget(screen: OpenScreen): void {
    this.sources.delete(`v:${captureKey(screen)}`);
  }

  private async take(key: string, screen: OpenScreen, audio: boolean): Promise<Capture> {
    let source = this.sources.get(key);
    if (!source) {
      const stream = this.turn.then(() => this.platform.capture(screen, audio));
      this.turn = stream.catch(() => {});
      source = { stream, users: 0 };
      this.sources.set(key, source);
    }
    const mine = source;
    mine.users++;
    const leave = (): void => {
      if (--mine.users > 0) return;
      if (this.sources.get(key) === mine) this.sources.delete(key);
      mine.stream
        .then((s) => {
          for (const t of s.getTracks()) t.stop();
        })
        .catch(() => {});
    };
    try {
      const stream = await mine.stream;
      const original = audio ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
      if (!original || original.readyState === 'ended') throw new Error(audio ? 'no-audio' : 'capture-ended');
      const forget = (): void => {
        if (this.sources.get(key) === mine) this.sources.delete(key);
      };
      original.addEventListener('ended', forget, { once: true });
      const track = original.clone();
      let released = false;
      return {
        track,
        release: () => {
          if (released) return;
          released = true;
          track.stop();
          leave();
        },
      };
    } catch (e) {
      leave();
      if (this.sources.get(key) === mine) this.sources.delete(key);
      throw e;
    }
  }
}
