import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const run = (file: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 5000, windowsHide: true }, (e, out) => (e ? reject(e) : resolve(out)));
  });

/** Serial numbers of phones and tablets that are connected and have accepted this computer. */
export function parseDevices(out: string): string[] {
  return out
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.split(/\s+/))
    .filter((p) => p[1] === 'device' && p[0])
    .map((p) => p[0] as string);
}

/**
 * With Android's `adb` tool installed, a device on a USB cable can open this app as `localhost`.
 * That is faster than Wi-Fi, and browsers trust the address enough to keep the screen awake.
 */
export class UsbCable {
  connected = false;
  private timer: NodeJS.Timeout | undefined;
  private adb: string | null | undefined;

  constructor(
    private readonly port: () => number,
    private readonly changed: () => void,
  ) {}

  /** Look now and then every so many milliseconds, or stop. */
  watch(every: number | null): void {
    clearInterval(this.timer);
    this.timer = undefined;
    if (every === null) return;
    void this.look();
    this.timer = setInterval(() => void this.look(), every);
    this.timer.unref();
  }

  private async look(): Promise<void> {
    if (this.adb === null) return;
    if (this.adb === undefined) {
      const { ANDROID_HOME: home, LOCALAPPDATA: local, HOME: user } = process.env;
      const name = process.platform === 'win32' ? 'adb.exe' : 'adb';
      const places = [
        home && join(home, 'platform-tools', name),
        local && join(local, 'Android', 'Sdk', 'platform-tools', name),
        user && join(user, 'Library', 'Android', 'sdk', 'platform-tools', name),
      ];
      this.adb = places.find((p): p is string => !!p && existsSync(p)) ?? 'adb';
    }
    const adb = this.adb;
    let found = false;
    try {
      for (const id of parseDevices(await run(adb, ['devices']))) {
        await run(adb, ['-s', id, 'reverse', `tcp:${this.port()}`, `tcp:${this.port()}`]);
        found = true;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') this.adb = null;
    }
    if (found === this.connected) return;
    this.connected = found;
    this.changed();
  }
}
