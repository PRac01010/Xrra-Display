import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';

export type Message = Record<string, unknown>;

export interface HelperListener {
  message(message: Message): void;
  /** Called once, whatever ended the process. The reason is for logs, not for the person. */
  closed(reason: string): void;
}

/** Longer than any line the helper writes; more means it is not our helper talking. */
const MAX_LINE = 1 << 20;
/** How long the helper may leave its input unread before we call it stuck. */
const STALL_MS = 3000;
const EXIT_MS = 2000;

/** One running `xrra-helper` process, speaking a JSON object per line in each direction. */
export class Helper {
  /** Resolves once the process is gone. */
  readonly ended: Promise<void>;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly listener: HelperListener;
  private partial = '';
  private lastError = '';
  private fault = '';
  private stalledAt = 0;
  private over = false;

  constructor(path: string, args: readonly string[], listener: HelperListener) {
    this.listener = listener;
    this.child = spawn(path, args, { stdio: 'pipe' });
    this.ended = new Promise((resolve) => {
      const finish = (reason: string): void => {
        if (this.over) return;
        this.over = true;
        resolve();
        listener.closed(this.fault || reason);
      };
      this.child.once('error', (error) => finish(error.message));
      this.child.once('close', (code, signal) =>
        finish([`exit ${signal ?? code}`, this.lastError.trim()].filter(Boolean).join(': ')),
      );
    });
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => this.read(chunk));
    this.child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      this.lastError = (this.lastError + chunk).slice(-2000);
    });
    this.child.stdin
      .on('error', () => {})
      .on('drain', () => {
        this.stalledAt = 0;
      });
  }

  get running(): boolean {
    return !this.over;
  }

  send(message: Message): void {
    if (this.over || this.child.stdin.writableEnded) return;
    if (this.stalledAt && Date.now() - this.stalledAt > STALL_MS) {
      this.kill('stopped reading its input');
      return;
    }
    if (!this.child.stdin.write(`${JSON.stringify(message)}\n`)) this.stalledAt ||= Date.now();
  }

  /** Closing its input is how the helper is told to clean up and leave. */
  async stop(): Promise<void> {
    if (this.over) return;
    this.child.stdin.end();
    const timer = setTimeout(() => this.kill('did not leave when asked'), EXIT_MS);
    await this.ended;
    clearTimeout(timer);
  }

  kill(reason: string): void {
    this.fault ||= reason;
    this.child.kill('SIGKILL');
  }

  private read(chunk: string): void {
    const lines = (this.partial + chunk).split('\n');
    this.partial = lines.pop() ?? '';
    if (this.partial.length > MAX_LINE) {
      this.partial = '';
      this.kill('wrote something that is not a message');
    }
    for (const line of lines) {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) this.listener.message(value as Message);
    }
  }
}

/** Runs the helper for a single answer. macOS checks a new program for many seconds before it starts for the first time. */
export function askHelper(path: string, args: readonly string[], timeoutMs = 30_000): Promise<Message> {
  return new Promise((resolve, reject) => {
    const helper = new Helper(path, args, {
      message: resolve,
      closed: (reason) => {
        clearTimeout(timer);
        reject(new Error(`xrra-helper ${args.join(' ')}: ${reason}`));
      },
    });
    const timer = setTimeout(() => helper.kill('gave no answer'), timeoutMs);
  });
}

export interface MacPermissions {
  /** Allowed to see the screen. */
  screen: boolean;
  /** Allowed to move the pointer and type. */
  input: boolean;
}

/**
 * What macOS allows right now. A fresh process is asked each time, because the app itself can keep
 * reporting an old answer until it is restarted.
 */
export async function macPermissions(path: string, requestScreen = false): Promise<MacPermissions> {
  const answer = await askHelper(path, requestScreen ? ['permissions', 'request-screen'] : ['permissions']);
  return { screen: answer.screen === true, input: answer.input === true };
}
