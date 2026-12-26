import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { expect, it } from 'vitest';

it('the styles of the device page work in Safari of iOS 12 once built', async () => {
  const configFile = fileURLToPath(new URL('../vite.config.ts', import.meta.url));
  const built = await build({ configFile, logLevel: 'silent', build: { write: false } });
  const files = 'output' in built ? built.output : [];
  const read = (name: string): string => {
    const f = files.find((f) => f.fileName === name);
    return f?.type === 'asset' ? String(f.source) : '';
  };
  const links = read('index.html').match(/assets\/[^"]+\.css/g) ?? [];
  const css = links.map(read).join('\n');
  expect(css).toContain('.waiting');
  expect(css).toContain('.scrim');

  // The build rewrites some of these, clamp() for one. The rest Safari would ignore without a word.
  const newer = /\bclamp\(|[^-]gap:|\binset:|aspect-ratio:|\d[dsl]v[hw]\b|:is\(|:where\(|:has\(/g;
  expect(css.match(newer) ?? []).toEqual([]);
  // A rule is ignored as a whole when one of its selectors is unknown.
  const rules = css.match(/[^{}]*:focus-visible[^{}]*(?=\{)/g) ?? [];
  expect(rules.filter((r) => r.includes(','))).toEqual([]);
}, 60_000);
