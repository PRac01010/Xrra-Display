import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

interface Package {
  name: string;
  version: string;
  license: string;
  homepage?: string;
  dependencies?: Record<string, string>;
}

/** The parts of this project that are built into the pages, the app and the server. koffi stays a package with its own licence. */
const PARTS = ['packages/core', 'apps/web', 'server'];

/** Packages that name their licence but come without its text. */
const COPYRIGHT: Record<string, string> = {
  'qrcode-generator': 'Copyright (c) 2009 Kazuhiko Arase',
};

const read = (dir: string): Package => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Package;

function find(name: string, from: string): string {
  for (let dir = from; ; dir = dirname(dir)) {
    const place = join(dir, 'node_modules', name);
    if (existsSync(join(place, 'package.json'))) return place;
    if (dir === dirname(dir)) throw new Error(`${name} is not installed`);
  }
}

/** The licence of this project, then those of every package that ships with it. */
export function licenses(root: string): string {
  const own = readFileSync(join(root, 'LICENSE'), 'utf8').trim();
  const terms = own.slice(own.indexOf('Permission is hereby granted'));
  const found = new Map<string, string>();

  const add = (dir: string): void => {
    for (const name of Object.keys(read(dir).dependencies ?? {})) {
      if (found.has(name)) continue;
      const place = find(name, dir);
      const { version, license, homepage } = read(place);
      const file = readdirSync(place).find((f) => /^(licen[cs]e|copying)/i.test(f));
      let text = file && readFileSync(join(place, file), 'utf8').trim();
      if (!text && license === 'MIT' && COPYRIGHT[name]) text = `${COPYRIGHT[name]}\n\n${terms}`;
      if (!name.startsWith('@xrra/')) {
        if (!text) throw new Error(`${name} has no licence text. Add its copyright line to apps/web/licenses.ts.`);
        found.set(name, `${name} ${version} (${license})\n${homepage ? `${homepage}\n` : ''}\n${text}`);
      }
      add(place);
    }
  };
  for (const part of PARTS) add(join(root, part));

  const line = `\n\n${'-'.repeat(80)}\n\n`;
  const others = [...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, text]) => text);
  return `${[own, 'Xrra Display contains the following software and fonts of others.', ...others].join(line)}\n`;
}
