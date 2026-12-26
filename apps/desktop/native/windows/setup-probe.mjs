// Runs install() or uninstall() the way the app does, elevation included: SETUP=install node setup-probe.mjs
import { fileURLToPath } from 'node:url';
import { createWindowsBackends } from '../../src/displays/windows.ts';

const [backend] = createWindowsBackends({
  resources: fileURLToPath(new URL('./dist', import.meta.url)),
  appExe: process.execPath,
});
await backend[process.env.SETUP]();
const status = await backend.status();
console.log(status);
process.exit(status.state === (process.env.SETUP === 'install' ? 'ready' : 'installable') ? 0 : 1);
