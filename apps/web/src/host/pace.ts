/** What the pictures for one device cost at the moment. */
export interface Load {
  /** Pictures per second it could use. */
  want: number;
  /** Pictures per second it gets. */
  fps: number;
  /** How long encoding one takes. */
  encodeMs: number;
}

/** Below this, moving things are hard to follow. If even this is too much, the encoders skip what they cannot do. */
const SLOWEST = 10;
/** Slower than this, people wonder what is wrong. */
const CHOPPY = 20;
const HINT_AFTER_MS = 5000;
const HINT_STAYS_MS = 30_000;

/**
 * The same limit for everyone, such that all of them together keep `cores` processor cores busy.
 * A device that wants less than the limit leaves the rest to the others.
 */
export function evenLimit(loads: readonly Load[], cores: number): number {
  let left = cores * 1000;
  let weight = loads.reduce((sum, l) => sum + l.encodeMs, 0);
  for (const l of [...loads].sort((a, b) => a.want - b.want)) {
    if (l.want * weight > left) return left / weight;
    left -= l.want * l.encodeMs;
    weight -= l.encodeMs;
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * Shares the processor when it has to encode the pictures for several devices. Chromium's own protection looks at
 * one device at a time and gives speed back late: half a minute after the others went quiet, a device still had about
 * a quarter of its speed.
 */
export class Pace {
  limit = Number.POSITIVE_INFINITY;
  /** Worth telling the person, since moving pictures look choppy. */
  choppy = false;
  private at = 0;
  private worked: number | undefined;
  private slowSince = 0;
  private fineSince = 0;

  /** Half of the processor stays free for what the person is doing. */
  constructor(private readonly cores: number) {}

  /**
   * True when something changed. Call it about once a second. `worked` is the processor time used so far, in seconds.
   * With it, an encoder that waits for its turn next to other programs does not count as work.
   */
  update(loads: readonly Load[], worked?: number, now = performance.now()): boolean {
    const { limit: before, choppy } = this;
    const took = loads.reduce((sum, l) => sum + (l.fps * l.encodeMs) / 1000, 0);
    const used = (Number(worked) - Number(this.worked)) / ((now - this.at) / 1000);
    const share = took > 0 && used >= 0 ? Math.min(1, used / took) : 1;
    this.at = now;
    this.worked = worked;
    // A device at the limit would take more. Any other has little going on, or cannot go faster anyway.
    const wants = loads.map((l) => ({
      ...l,
      want: l.fps > before * 0.75 ? l.want : Math.min(l.want, l.fps * 1.2),
      encodeMs: l.encodeMs * share,
    }));
    // Down at once and up in steps: the cost of a picture is only known at the current pace.
    // One device alone has nobody to share with, and would only be slowed down after every hiccup.
    const fair = loads.length > 1 ? Math.min(evenLimit(wants, this.cores / 2), before * 1.5) : Number.POSITIVE_INFINITY;
    const next = Math.max(SLOWEST, fair);
    if (next < before * 0.85 || next > before * 1.15) this.limit = next > 120 ? Number.POSITIVE_INFINITY : next;

    const slow = this.limit < CHOPPY || loads.some((l) => l.fps > 3 && l.encodeMs * CHOPPY > 1000);
    if (slow) this.fineSince = 0;
    else {
      this.fineSince ||= now;
      this.slowSince = 0;
    }
    if (slow) this.slowSince ||= now;
    if (this.slowSince && now - this.slowSince >= HINT_AFTER_MS) this.choppy = true;
    else if (this.fineSince && now - this.fineSince >= HINT_STAYS_MS) this.choppy = false;
    return this.limit !== before || this.choppy !== choppy;
  }
}

/** A picture that takes this long leaves less than five in a second. */
const HOPELESS_MS = 200;
const RETRY_MS = 5000;
/** A busy computer needs this long to show what a change brings. */
const SETTLE_MS = 2000;

/**
 * Whether moving pictures get half the width and height, because the processor cannot encode them all.
 * Scrolling text is the worst case: the fewer pictures there are, the further the text has moved between two of them,
 * and the longer each one takes. Full size comes back when little moves, and is tried again from time to time.
 */
export class Relief {
  on = false;
  private wait = RETRY_MS;
  private at = 0;

  /** True when something changed. Call it about once a second. */
  update({ fps, encodeMs }: Omit<Load, 'want'>, now = performance.now()): boolean {
    const work = (fps * encodeMs) / 1000;
    if (this.on) {
      if (now - this.at < SETTLE_MS || (work > 0.3 && now - this.at < this.wait)) return false;
      // A picture that takes over a second may finish in none of the seconds that are counted.
    } else if (!fps || encodeMs < HOPELESS_MS || (work < 0.6 && encodeMs < 1000)) return false;
    // Too much again right after the last try, so the next one can wait longer.
    else this.wait = this.at && now - this.at < RETRY_MS ? Math.min(this.wait * 2, 60_000) : RETRY_MS;
    this.on = !this.on;
    this.at = now;
    return true;
  }
}
