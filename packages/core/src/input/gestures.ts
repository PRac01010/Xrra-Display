/**
 * Turns raw fingers into mouse input, for hosts that cannot accept real touch.
 *
 * Pure logic: contacts and the clock are passed in, so every gesture is testable.
 *
 * direct     Tap clicks where you touch. Dragging scrolls, or drags, as configured. Hold then lift is a
 *            right click; hold then move always drags. Two fingers scroll, pinch zooms, two-finger tap
 *            is a right click.
 * trackpad   The whole screen is a laptop trackpad. Tap clicks, tap-then-drag drags.
 */
export interface Finger {
  id: number;
  x: number;
  y: number;
}

export interface GestureOutput {
  /** Absolute mouse in page pixels. */
  mouse(x: number, y: number, buttons: number): void;
  relative(dx: number, dy: number, buttons: number): void;
  wheel(dx: number, dy: number, zoom: boolean): void;
  /** A hold has been recognised: show it, so people learn that lifting now means right click. */
  hold?(x: number, y: number): void;
  /** Three-finger tap: open the toolbar. */
  menu?(): void;
}

export interface GestureConfig {
  mode: 'direct' | 'trackpad';
  drag: 'drag' | 'scroll';
}

const SLOP = 9;
const TAP_MS = 260;
const HOLD_MS = 420;
const DOUBLE_MS = 380;
const DOUBLE_SLOP = 28;
const PINCH_SLOP = 22;
/** Speed left after one second of coasting. */
const FRICTION = 0.04;
const MIN_FLING = 120;

type State =
  | { s: 'idle' }
  /** One finger down, meaning not yet known. */
  | { s: 'press'; x: number; y: number; at: number; held: boolean }
  | { s: 'drag' }
  | {
      s: 'scroll';
      mode: 'undecided' | 'pan' | 'zoom';
      cx: number;
      cy: number;
      dist: number;
      at: number;
      moved: boolean;
      count: number;
    }
  /** Gesture finished; ignore whatever fingers remain. */
  | { s: 'spent' };

export class Gestures {
  private state: State = { s: 'idle' };
  private fingers: Finger[] = [];
  private lastTap = { x: 0, y: 0, at: Number.NEGATIVE_INFINITY };
  private velocity = { x: 0, y: 0, at: 0 };
  private coasting = false;

  constructor(
    private readonly out: GestureOutput,
    public config: GestureConfig,
  ) {}

  /** Every finger currently down, whenever anything changes. */
  update(next: readonly Finger[], now: number): void {
    const before = this.fingers;
    this.fingers = next.map((f) => ({ ...f }));
    if (next.length > before.length) this.down(now);
    else if (next.length < before.length) this.up(before, now);
    else if (next.length > 0) this.move(before, now);
  }

  /** The system took the touch away. Never produces a click. */
  cancel(): void {
    this.fingers = [];
    if (this.state.s === 'drag') this.release();
    this.state = { s: 'idle' };
    this.coasting = false;
  }

  /** Call every animation frame while {@link active}. */
  tick(now: number): void {
    const st = this.state;
    if (st.s === 'press' && !st.held && now - st.at >= HOLD_MS && this.config.mode === 'direct') {
      st.held = true;
      this.out.hold?.(st.x, st.y);
    }
    if (this.coasting) this.coast(now);
  }

  get active(): boolean {
    return this.state.s !== 'idle' || this.coasting;
  }

  private at = { x: 0, y: 0 };

  private mouse(x: number, y: number, b: number): void {
    this.at = { x, y };
    if (this.config.mode === 'trackpad') this.out.relative(0, 0, b);
    else this.out.mouse(x, y, b);
  }
  private release(): void {
    this.mouse(this.at.x, this.at.y, 0);
  }
  private click(x: number, y: number, button: number): void {
    this.mouse(x, y, 0);
    this.mouse(x, y, button);
    this.mouse(x, y, 0);
  }

  private center(): { x: number; y: number; dist: number } {
    const n = this.fingers.length;
    let x = 0;
    let y = 0;
    for (const f of this.fingers) {
      x += f.x / n;
      y += f.y / n;
    }
    const [a, b] = this.fingers;
    return { x, y, dist: a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0 };
  }

  private down(now: number): void {
    this.coasting = false;
    const c = this.center();
    const st = this.state;
    if (this.fingers.length === 1) {
      const f = this.fingers[0] as Finger;
      this.state = { s: 'press', x: f.x, y: f.y, at: now, held: false };
      return;
    }
    // Extra fingers during a drag are palms and thumbs, not a new gesture.
    if (st.s === 'drag' || st.s === 'spent') return;
    const at = st.s === 'press' || st.s === 'scroll' ? st.at : now;
    const moved = st.s === 'scroll' ? st.moved : false;
    this.state = {
      s: 'scroll',
      mode: 'undecided',
      cx: c.x,
      cy: c.y,
      dist: c.dist,
      at,
      moved,
      count: this.fingers.length,
    };
    this.velocity = { x: 0, y: 0, at: now };
  }

  private isSecondTap(x: number, y: number, now: number): boolean {
    const l = this.lastTap;
    const gap = now - l.at;
    // A press that turned into a slide has no time any more, and is never part of a double tap.
    return (
      gap >= 0 && gap < DOUBLE_MS && (this.config.mode === 'trackpad' || Math.hypot(x - l.x, y - l.y) < DOUBLE_SLOP)
    );
  }

  private move(before: readonly Finger[], now: number): void {
    const st = this.state;
    const f = this.fingers[0] as Finger;
    const prev = before.find((p) => p.id === f.id) ?? f;
    if (st.s === 'press') {
      const far = Math.hypot(f.x - st.x, f.y - st.y) > SLOP;
      if (this.config.mode === 'trackpad') {
        const second = this.isSecondTap(st.x, st.y, st.at);
        if (far && second) {
          this.state = { s: 'drag' };
          this.out.relative(f.x - st.x, f.y - st.y, 1);
        } else if (!second) this.out.relative(f.x - prev.x, f.y - prev.y, 0);
        if (far && !second) this.state = { s: 'press', x: f.x, y: f.y, at: Number.NEGATIVE_INFINITY, held: false };
        return;
      }
      if (!far) return;
      if (st.held || this.config.drag === 'drag' || this.isSecondTap(st.x, st.y, st.at)) {
        // Press where the finger first landed, so the drag grabs what was touched.
        this.mouse(st.x, st.y, 0);
        this.mouse(st.x, st.y, 1);
        this.mouse(f.x, f.y, 1);
        this.state = { s: 'drag' };
      } else {
        this.mouse(st.x, st.y, 0);
        this.state = { s: 'scroll', mode: 'pan', cx: st.x, cy: st.y, dist: 0, at: st.at, moved: true, count: 1 };
        this.velocity = { x: 0, y: 0, at: st.at };
        this.pan(this.state, now);
      }
      return;
    }
    if (st.s === 'drag') {
      if (this.config.mode === 'trackpad') this.out.relative(f.x - prev.x, f.y - prev.y, 1);
      else this.mouse(f.x, f.y, 1);
      return;
    }
    if (st.s !== 'scroll' || this.fingers.length !== Math.min(st.count, 2)) return;
    const c = this.center();
    if (st.mode === 'undecided') {
      const travel = Math.hypot(c.x - st.cx, c.y - st.cy);
      const spread = Math.abs(c.dist - st.dist);
      if (spread > PINCH_SLOP && spread > travel * 1.5) st.mode = 'zoom';
      else if (travel > SLOP) st.mode = 'pan';
      else return;
      st.moved = true;
      if (this.config.mode === 'direct') this.mouse(st.cx, st.cy, 0);
    }
    if (st.mode === 'zoom') {
      this.out.wheel(0, st.dist - c.dist, true);
      st.dist = c.dist;
    } else this.pan(st, now);
  }

  private pan(st: Extract<State, { s: 'scroll' }>, now: number): void {
    const c = this.center();
    const dx = c.x - st.cx;
    const dy = c.y - st.cy;
    st.cx = c.x;
    st.cy = c.y;
    if (dx || dy) this.out.wheel(-dx, -dy, false);
    const dt = Math.max(1, now - this.velocity.at) / 1000;
    const k = Math.min(1, dt * 18);
    this.velocity = {
      x: this.velocity.x + (-dx / dt - this.velocity.x) * k,
      y: this.velocity.y + (-dy / dt - this.velocity.y) * k,
      at: now,
    };
  }

  private up(before: readonly Finger[], now: number): void {
    const st = this.state;
    const left = this.fingers.length;
    if (st.s === 'press') {
      const quick = now - st.at < TAP_MS;
      if (st.held) this.click(st.x, st.y, 2);
      else if (quick || (this.config.mode === 'direct' && now - st.at < HOLD_MS)) {
        // Fingers wander between the taps of a double click; the computer expects them in one spot.
        const p = this.config.mode === 'direct' && this.isSecondTap(st.x, st.y, now) ? this.lastTap : st;
        this.click(p.x, p.y, 1);
        this.lastTap = { x: p.x, y: p.y, at: now };
      }
    } else if (st.s === 'drag') {
      this.release();
      this.state = left ? { s: 'spent' } : { s: 'idle' };
      return;
    } else if (st.s === 'scroll') {
      if (!st.moved && now - st.at < TAP_MS + 120) {
        if (st.count === 2) {
          const n = before.length;
          this.click(
            before.reduce((a, f) => a + f.x / n, 0),
            before.reduce((a, f) => a + f.y / n, 0),
            2,
          );
        } else if (st.count >= 3) this.out.menu?.();
      } else if (st.mode === 'pan' && now - this.velocity.at < 60) {
        this.coasting = Math.hypot(this.velocity.x, this.velocity.y) > MIN_FLING;
        this.velocity.at = now;
      }
    }
    this.state = left ? { s: 'spent' } : { s: 'idle' };
  }

  private coast(now: number): void {
    const v = this.velocity;
    const dt = Math.min(100, now - v.at) / 1000;
    if (dt <= 0) return;
    const decay = FRICTION ** dt;
    // Exact distance under exponential decay, so the result does not depend on frame rate.
    const reach = (1 - decay) / -Math.log(FRICTION);
    this.out.wheel(v.x * reach, v.y * reach, false);
    this.velocity = { x: v.x * decay, y: v.y * decay, at: now };
    if (Math.hypot(this.velocity.x, this.velocity.y) < 20) this.coasting = false;
  }
}
