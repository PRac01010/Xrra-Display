import { matches, type SystemDisplay } from './manager.ts';
import { parsePaths, sourceRect } from './windows-layout.ts';
import { loadNative, type Native } from './windows-native.ts';

let loaded: Native | undefined;

/**
 * What Chromium calls this display when it captures it. Its own list leaves out every display on a graphics adapter
 * where its fastest way to capture does not start, for example after the monitor driver crashed. It can capture those
 * all the same. Null when it is not certain which one is meant: another display may show something private.
 */
export async function captureId(display: SystemDisplay, native = (loaded ??= loadNative())): Promise<string | null> {
  const active = await native.topology('active');
  const names = new Set<string | null>();
  for (const path of parsePaths(active.paths)) {
    const rect = sourceRect(active, path);
    // Monitors that show the same share one name.
    if (rect && matches(display, rect)) names.add(native.sourceName(path.source));
  }
  const [name, ...others] = names;
  const number = name && !others.length ? native.screenNumber(name) : null;
  return number === null ? null : `screen:${number}:0`;
}
