/**
 * Repeats one request to a driver from a thread of its own. Parsec's driver removes its monitors after about a second
 * without it, and Windows can hold up the app's main thread for longer than that while monitors change.
 */
import { Worker } from 'node:worker_threads';

export interface Pulse {
  /** Where koffi is. Its functions cannot be handed to another thread, so that one loads them again. */
  koffi: string;
  prototypes: { open: string; close: string; send: string };
  path: string;
  code: number;
  input: Buffer;
  everyMs: number;
}

/** As text, because the app is one bundled file and a thread cannot start in the middle of one. */
const THREAD = `
  const { parentPort, workerData } = require('node:worker_threads');
  const { koffi, prototypes, path, code, input, everyMs, stopped } = workerData;
  const { load } = require(koffi);
  const kernel32 = load('kernel32.dll');
  const close = kernel32.func(prototypes.close);
  const send = load('ntdll.dll').func(prototypes.send);
  const handle = kernel32.func(prototypes.open)(path, 0xc0000000, 3, null, 3, 0x80, null);
  if (BigInt.asUintN(64, BigInt(handle)) === 0xffffffffffffffffn) throw new Error('Opening the display driver failed');
  const [block, output] = [Buffer.alloc(16), Buffer.alloc(4)];
  const beat = () => send(handle, null, null, null, block, code, input, input.length, output, output.length);
  beat();
  parentPort.postMessage('started');
  while (Atomics.wait(stopped, 0, 0, everyMs) === 'timed-out') beat();
  close(handle);
`;

const START_MS = 10_000;

/** Resolves after the first request, with a function that ends it. */
export function startPulse(pulse: Pulse, patienceMs = START_MS): Promise<() => void> {
  const stopped = new Int32Array(new SharedArrayBuffer(4));
  const thread = new Worker(THREAD, { eval: true, workerData: { ...pulse, stopped } });
  thread.unref();
  const end = () => {
    Atomics.store(stopped, 0, 1);
    Atomics.notify(stopped, 0);
  };
  let timer: NodeJS.Timeout | undefined;
  return new Promise<() => void>((resolve, reject) => {
    timer = setTimeout(() => {
      // If it gets through after all, it ends by itself.
      end();
      reject(new Error('The display driver does not respond'));
    }, patienceMs);
    thread.once('message', () => resolve(end));
    thread.on('error', reject);
  }).finally(() => clearTimeout(timer));
}
