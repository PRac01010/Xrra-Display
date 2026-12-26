import type { Stage } from './client.ts';

/** How long a lost picture may keep the screen on. Its last image must not shine all night. */
const LOST_MS = 5 * 60_000;

/**
 * Keeps the device's screen on while it shows the computer's, and lets it go dark after that. Browsers only offer this
 * over https. Without it live video keeps the screen on, and in compatible mode nothing does, which the panel says.
 */
export class Awake {
  private lock: WakeLockSentinel | null = null;
  private stage: Stage = 'connecting';
  private wanted = false;
  private due = false;
  private asking = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  follow(stage: Stage): void {
    if (stage === this.stage) return;
    this.stage = stage;
    clearTimeout(this.timer);
    if (stage === 'reconnecting') this.timer = setTimeout(() => this.stop(), LOST_MS);
    else if (stage === 'live') {
      this.wanted = true;
      this.ask();
    } else this.stop();
  }

  /** Safari only says yes during a tap, and browsers take the lock away while the page is hidden. So ask again then. */
  async ask(): Promise<void> {
    this.due = true;
    // One at a time: each request that succeeds is a lock of its own. The lift of a finger can count where its landing
    // did not, so what was asked meanwhile is not forgotten.
    if (this.asking) return;
    this.asking = true;
    while (this.due && this.wanted && !document.hidden && this.lock?.released !== false) {
      this.due = false;
      this.lock = (await navigator.wakeLock?.request('screen').catch(() => null)) ?? null;
    }
    this.asking = false;
    if (!this.wanted) this.stop();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.wanted = false;
    this.lock?.release().catch(() => {});
    this.lock = null;
  }
}
