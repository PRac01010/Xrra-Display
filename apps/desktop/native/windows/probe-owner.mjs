// Child of the probes: owns monitors through the app's own backend and does what its parent asks.
import { fileURLToPath } from 'node:url';
import { createWindowsBackends } from '../../src/displays/windows.ts';
import { beDpiAware } from './probe-lib.mjs';

beDpiAware();
const [backend] = createWindowsBackends({ resources: fileURLToPath(new URL('./dist', import.meta.url)) });

process.on('message', async ({ id, method, args }) => {
  try {
    process.send({ id, result: await backend[method](...args) });
  } catch (error) {
    process.send({ id, error: String(error?.stack ?? error) });
  }
});
process.on('disconnect', () => process.exit());
