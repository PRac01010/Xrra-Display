import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { licenses } from './licenses.ts';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  root: here('.'),
  plugins: [
    {
      name: 'licenses',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'licenses.txt', source: licenses(here('../..')) });
      },
    },
  ],
  // The device page has to run on tablets whose last update was iOS 12.
  build: {
    target: ['es2017', 'safari12', 'chrome64'],
    cssTarget: ['safari12', 'chrome64'],
    modulePreload: false,
    rollupOptions: { input: { index: here('index.html'), host: here('host.html') } },
  },
});
