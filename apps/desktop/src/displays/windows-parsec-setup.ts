/** Downloads Parsec's driver from Parsec and installs it. Never bundled: we know of no permission to pass it on. */
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DisplayError } from './types.ts';
import { CANCELLED, elevated, quoted, RESTART, runPowerShell } from './windows-setup.ts';

export interface Installer {
  name: string;
  url: string;
  sha256: string;
}

/**
 * These exact files were examined: see docs/research/02-windows.md. Another version needs another look. Some copies of
 * Windows refuse to start the first, and where we saw that, the older one worked.
 */
export const PARSEC_INSTALLERS: readonly [Installer, ...Installer[]] = [
  {
    name: 'parsec-vdd-0.45.0.0.exe',
    url: 'https://builds.parsec.app/vdd/parsec-vdd-0.45.0.0.exe',
    sha256: 'e23332448fdaf5aa017cb308db5ef6855fac526a7ded05d80c039404126d5362',
  },
  {
    name: 'parsec-vdd-0.41.0.0.exe',
    url: 'https://builds.parsec.app/vdd/parsec-vdd-0.41.0.0.exe',
    sha256: '317977c5abd58f1c3f7b27ef7f96947efd07e6d35b27e415cea5daa6007629b1',
  },
];

export type Fetch = (url: string, init: { signal: AbortSignal; cache: 'no-store' }) => Promise<Response>;

const DOWNLOAD_MS = 2 * 60_000;
const INSTALL_MS = 5 * 60_000;

/** Exit codes of our own, far from those of installers. */
const BLOCKED = 61001;
const CHANGED = 61002;
const STUCK = -1;

export async function download(fetch: Fetch, { url, sha256 }: Installer = PARSEC_INSTALLERS[0]): Promise<Buffer> {
  let bytes: Buffer;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_MS), cache: 'no-store' });
    if (!response.ok) {
      throw new DisplayError(
        `Parsec's website did not hand out the driver (code ${response.status}). Try again later.`,
      );
    }
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof DisplayError) throw error;
    throw new DisplayError(
      "The driver could not be downloaded from Parsec's website. Check the internet connection and try again.",
    );
  }
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new DisplayError(
      "Parsec's website sent a different file than this app knows, so it was not used. Nothing was changed.",
    );
  }
  return bytes;
}

/**
 * Checks the file once more and runs it. While it is open like this, Windows lets nobody change, replace or move it,
 * so what was checked is what runs. The permission prompt then names Parsec as the publisher.
 */
export function installScript(path: string, sha256: string): string {
  return [
    `try { $file = [IO.File]::Open(${quoted(path)}, 'Open', 'Read', 'Read') } catch { exit ${BLOCKED} }`,
    "$hash = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($file)) -replace '-', ''",
    `if ($hash -ne '${sha256}') { exit ${CHANGED} }`,
    elevated(path, '/S'),
  ].join('\n');
}

const message = (code: number): string => {
  if (code === CANCELLED) return 'Windows needs your permission for this. Nothing was changed.';
  if (code === RESTART) return 'Almost done: restart the computer to finish.';
  if (code === BLOCKED) return "Windows or an antivirus program blocked Parsec's installer. Nothing was changed.";
  if (code === CHANGED) return "Another program changed Parsec's installer, so it was not used. Nothing was changed.";
  if (code === STUCK) return "Parsec's installer does not finish. Restart the computer, then open Xrra Display again.";
  return `Parsec's installer failed (code ${code}). Restart the computer and try again.`;
};

/** What to try, one after the other, until Parsec's driver answers. */
export const parsecSetups = (fetch: Fetch): (() => Promise<void>)[] =>
  PARSEC_INSTALLERS.map((installer) => () => installParsec(fetch, runPowerShell, installer));

export async function installParsec(
  fetch: Fetch,
  run = runPowerShell,
  installer = PARSEC_INSTALLERS[0],
): Promise<void> {
  const bytes = await download(fetch, installer);
  // The person's own temporary folder, closed to other people who use this computer.
  const folder = await mkdtemp(join(tmpdir(), 'xrra-parsec-'));
  let timer: NodeJS.Timeout | undefined;
  try {
    const path = join(folder, installer.name);
    await writeFile(path, bytes, { flag: 'wx' });
    const stuck = new Promise<number>((resolve) => {
      timer = setTimeout(resolve, INSTALL_MS, STUCK);
    });
    const code = await Promise.race([run(installScript(path, installer.sha256)), stuck]);
    if (code !== 0) throw new DisplayError(message(code));
  } finally {
    clearTimeout(timer);
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}
