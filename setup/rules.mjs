import { existsSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

/** What the build tools ask for. On Windows, only 24.15 handles every path with an accent (nodejs/node#61950). */
export function newEnough(version, windowsFolder = '') {
  const [major, minor] = version.split('.').map(Number);
  const [first, second] = /[^ -~]/.test(windowsFolder) ? [24, 15] : [22, 12];
  return major > first || (major === first && minor >= second);
}

/** Not on the PATH everywhere, and a .cmd file on Windows, so npm is looked for next to Node.js. */
export function npmOf(node) {
  const places = ['node_modules', '../lib/node_modules'];
  return places.map((place) => join(dirname(node), place, 'npm/bin/npm-cli.js')).find(existsSync);
}

/** Made during the build, or not needed for it. */
const LEAVE_OUT = new Set(['node_modules', '.git', 'dist', 'release', 'stage']);
/** Not made during the build, because that takes Microsoft's tools. Used if someone made it. */
const DRIVER = join('apps', 'desktop', 'native', 'windows', 'dist');

/** Whether a path inside the project folder is copied for the build. */
export function isSource(path) {
  return `${path}${sep}`.startsWith(DRIVER + sep) || !path.split(sep).some((name) => LEAVE_OUT.has(name));
}

/** What to do about a failure, from the end of its output. */
export function advice(output) {
  const has = (pattern) => pattern.test(output);
  if (has(/ENOSPC|no space left|not enough space/i)) return 'The disk is full. Free 3 GB, then run this again.';
  if (has(/SELF_SIGNED_CERT|UNABLE_TO_(GET|VERIFY)|CERT_|ERR_(TLS|SSL)/))
    return 'An antivirus program or a company network looks into secure connections here, and that is in the way. Try another network, or pause the web protection of the antivirus program, then run this again.';
  if (has(/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRE|ENETUNREACH|EHOSTUNREACH|EIDLETIMEOUT|ERR_SOCKET|fetch failed/))
    return 'A download did not get through. Check the internet connection, then run this again.';
  if (has(/\bEBUSY|\bEPERM|\bEACCES/))
    return 'Another program, often an antivirus program, kept a file locked. Wait a minute, then run this again.';
  if (has(/xcrun|clang|codesign/)) return "Apple's command line tools did not work. Update macOS, then run this again.";
  return 'Run this again. If it stops at the same place, the log says what happened.';
}
