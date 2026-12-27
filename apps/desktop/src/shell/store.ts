import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

const pause = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Virus scanners and backup programs on Windows hold files open for a moment. */
export function patiently<T>(work: () => T): T {
  for (let tries = 0; ; tries++) {
    try {
      return work();
    } catch (e) {
      if (tries === 8 || !['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      pause(10 * 2 ** Math.min(tries, 4));
    }
  }
}

/** One JSON file, readable by its owner only, replaced in one step so a crash cannot leave half of it. */
export class JsonFile<T extends object> {
  constructor(
    private readonly path: string,
    private readonly fallback: () => T,
  ) {}

  /** Throws if there is a file that cannot be read. Going on without it would soon replace it by an empty one. */
  read(): T {
    const defaults = this.fallback();
    let text: string;
    try {
      text = patiently(() => readFileSync(this.path, 'utf8'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return defaults;
      throw e;
    }
    try {
      const saved: unknown = JSON.parse(text);
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) return { ...defaults, ...saved };
    } catch {}
    // Keep what cannot be read, in case it can be rescued by hand.
    try {
      renameSync(this.path, `${this.path}.damaged`);
    } catch {}
    return defaults;
  }

  /** Never throws: the app can go on with what it has in memory, and saves everything again next time. */
  write(value: T): boolean {
    const next = `${this.path}.new`;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const file = openSync(next, 'w', 0o600);
      try {
        writeSync(file, JSON.stringify(value, null, 2));
        // Without this, a power cut can leave the new name with nothing in it.
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      chmodSync(next, 0o600);
      patiently(() => renameSync(next, this.path));
      return true;
    } catch (e) {
      console.error(`could not save ${this.path}:`, e);
      return false;
    }
  }
}

interface Place {
  x: number;
  y: number;
}
/** More than anybody has devices. The ones that moved last are kept. */
const MAX_PLACES = 50;

/** Where the monitors of devices were, kept on disk so that a crash or restart does not shuffle them. */
export class SavedPlaces {
  private readonly places: Map<string, Place>;

  constructor(private readonly file: JsonFile<Record<string, Place>>) {
    const saved = Object.entries(file.read()).filter(([, p]) => Number.isInteger(p?.x) && Number.isInteger(p?.y));
    this.places = new Map(saved);
  }

  get(key: string): Place | undefined {
    return this.places.get(key);
  }

  set(key: string, { x, y }: Place): void {
    const old = this.places.get(key);
    if (old?.x === x && old.y === y) return;
    this.places.delete(key);
    this.places.set(key, { x, y });
    for (const first of this.places.keys()) if (this.places.size > MAX_PLACES) this.places.delete(first);
    this.save();
  }

  /** Forgets all others. */
  keep(keys: readonly string[]): void {
    const gone = [...this.places.keys()].filter((k) => !keys.includes(k));
    for (const key of gone) this.places.delete(key);
    if (gone.length) this.save();
  }

  private save(): void {
    this.file.write(Object.fromEntries(this.places));
  }
}
