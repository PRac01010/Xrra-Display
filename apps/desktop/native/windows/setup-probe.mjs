// Installs the driver the way the app does, elevation included: node setup-probe.mjs
import { fileURLToPath } from 'node:url';
import { createWindowsBackends } from '../../src/displays/windows.ts';

const [backend] = createWindowsBackends({
  resources: fileURLToPath(new URL('./dist', import.meta.url)),
  appExe: process.execPath,
});
await backend.install();
const status = await backend.status();
console.log(status);
process.exit(status.state === 'ready' ? 0 : 1);
