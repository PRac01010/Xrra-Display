import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const css = ['device/device.css', 'shared/ui.css']
  .map((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8'))
  .join('\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');

it('the device page uses no styles that Safari of iOS 12 ignores', () => {
  const newer = /\bclamp\(|[^-]\bgap:|\binset:|aspect-ratio|\d[dsl]v[hw]\b|:is\(|:where\(|:has\(/g;
  expect(css.match(newer) ?? []).toEqual([]);
});

it('selectors that older Safari does not know stand alone, or their neighbours are ignored too', () => {
  const lists = css.match(/[^{}]*:focus-visible[^{}]*(?=\{)/g) ?? [];
  expect(lists.filter((s) => s.includes(','))).toEqual([]);
});
