import { build } from 'esbuild';

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  logLevel: 'warning',
  logOverride: { 'empty-import-meta': 'silent' },
  absWorkingDir: import.meta.dirname,
};
await Promise.all([
  build({
    ...shared,
    entryPoints: { main: 'src/shell/main.ts' },
    format: 'cjs',
    outdir: 'dist',
    outExtension: { '.js': '.cjs' },
    // koffi loads its native part by path, so it stays a real package.
    external: ['electron', 'koffi', 'bufferutil', 'utf-8-validate'],
  }),
  build({
    ...shared,
    entryPoints: { preload: 'src/shell/preload.ts' },
    format: 'cjs',
    outdir: 'dist',
    outExtension: { '.js': '.cjs' },
    external: ['electron'],
  }),
]);
