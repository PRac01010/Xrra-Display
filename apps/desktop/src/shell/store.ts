import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** One JSON file, readable by its owner only, replaced in one step so a crash cannot leave half of it. */
export class JsonFile<T extends object> {
  constructor(
    private readonly path: string,
    private readonly fallback: () => T,
  ) {}

  read(): T {
    const defaults = this.fallback();
    let text: string;
    try {
      text = readFileSync(this.path, 'utf8');
    } catch {
      return defaults;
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

  write(value: T): void {
    const next = `${this.path}.new`;
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(next, JSON.stringify(value, null, 2), { mode: 0o600 });
    chmodSync(next, 0o600);
    renameSync(next, this.path);
  }
}
