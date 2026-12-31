import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { expect, it } from 'vitest';
import { licenses } from '../licenses.ts';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const text = licenses(root);

it('begins with the licence of this project', () => {
  expect(text.startsWith(readFileSync(`${root}/LICENSE`, 'utf8').trim())).toBe(true);
});

it('has the copyright and the terms of a package that comes without a licence file', () => {
  const [, part = ''] = text.split(/^qrcode-generator .*$/m);
  expect(part).toContain('Copyright (c) 2009 Kazuhiko Arase');
  expect(part).toContain('Permission is hereby granted');
});

it('covers everything that ends up in the pages, and is published with them', { timeout: 30_000 }, async () => {
  const used = new Set<string>();
  const result = await build({
    configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
    logLevel: 'error',
    build: { write: false },
    plugins: [
      {
        name: 'what-is-used',
        generateBundle(_options, bundle) {
          for (const file of Object.values(bundle)) {
            const from = file.type === 'chunk' ? file.moduleIds : file.originalFileNames;
            for (const path of from) {
              const name = /.*node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(path)?.[1];
              if (name) used.add(name);
            }
          }
        },
      },
    ],
  });
  expect([...used]).toEqual(expect.arrayContaining(['preact', 'qrcode-generator']));
  for (const name of used) expect(text, name).toMatch(new RegExp(`^${name} \\d`, 'm'));
  const files = [result].flat().flatMap((r) => ('output' in r ? r.output : []));
  const published = files.find((f) => f.fileName === 'licenses.txt');
  expect(published?.type === 'asset' && String(published.source)).toBe(text);
});
