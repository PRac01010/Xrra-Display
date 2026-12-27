import { Helper, type Message } from '../displays/macos-helper.ts';
import type { Contact, Injector, PenSample } from './types.ts';

const MAX_RETRY_MS = 10_000;
/** A helper that has lived this long is healthy, and earlier failures are forgotten. */
const HEALTHY_MS = 10_000;
const FAILURES = 3;

/** Input on macOS, posted as system events by a long-lived `xrra-helper` process. Coordinates are points. */
export class MacInjector implements Injector {
  /** macOS has no public way to accept fingers from an app; gestures arrive as pointer and wheel. */
  readonly touchable = false;
  readonly pennable = true;

  private readonly path: string;
  private readonly firstRetryMs: number;
  private helper: Helper | null = null;
  private granted: boolean | null = null;
  private failures = 0;
  /** Starts the next helper, or declares the current one healthy. */
  private timer: NodeJS.Timeout | undefined;
  /** What the system believes is held down, so a crashed helper cannot leave it stuck. */
  private readonly buttons = new Set<number>();
  private readonly keys = new Set<number>();

  constructor(helperPath: string, firstRetryMs = 250) {
    this.path = helperPath;
    this.firstRetryMs = firstRetryMs;
    this.start();
  }

  problem(): string | null {
    if (this.failures >= FAILURES)
      return 'Touch, mouse and keyboard stopped working because part of Xrra Display keeps closing. Install the app again.';
    if (this.granted === false)
      return 'macOS is blocking touch, mouse and keyboard from your devices. Turn on Xrra Display in System Settings, under Privacy & Security, Accessibility. If it is on already, remove it there with the minus button and come back here.';
    return null;
  }

  requestPermission(): void {
    this.send({ op: 'request' });
  }

  moveTo(x: number, y: number): void {
    this.send({ op: 'move', x, y });
  }

  moveBy(dx: number, dy: number): void {
    this.send({ op: 'by', x: dx, y: dy });
  }

  button(button: number, down: boolean): void {
    this.hold(this.buttons, button, down, { op: 'button', button, down });
  }

  wheel(dx: number, dy: number, zoom: boolean): void {
    this.send({ op: zoom ? 'zoom' : 'wheel', x: dx, y: dy });
  }

  key(native: number, down: boolean): void {
    this.hold(this.keys, native, down, { op: 'key', key: native, down });
  }

  text(text: string): void {
    this.send({ op: 'text', text });
  }

  touch(_contacts: readonly Contact[]): void {}

  pen(sample: PenSample | null): void {
    this.send(sample ? { op: 'pen', ...sample } : { op: 'penOut' });
  }

  dispose(): void {
    clearTimeout(this.timer);
    const helper = this.helper;
    this.helper = null;
    void helper?.stop();
  }

  private send(message: Message): boolean {
    if (!this.helper?.running) return false;
    this.helper.send(message);
    return true;
  }

  private hold(held: Set<number>, what: number, down: boolean, message: Message): void {
    if (!this.send(message)) return;
    if (down) held.add(what);
    else held.delete(what);
  }

  private start(): void {
    const helper = new Helper(this.path, ['input'], {
      message: (message) => {
        if (typeof message.granted === 'boolean') this.granted = message.granted;
      },
      closed: () => {
        if (this.helper !== helper) return;
        this.helper = null;
        clearTimeout(this.timer);
        const wait = Math.min(MAX_RETRY_MS, this.firstRetryMs * 2 ** this.failures++);
        this.timer = setTimeout(() => this.start(), wait);
      },
    });
    this.helper = helper;
    this.timer = setTimeout(() => {
      this.failures = 0;
    }, HEALTHY_MS);
    for (const button of [...this.buttons]) this.button(button, false);
    for (const key of [...this.keys]) this.key(key, false);
  }
}
