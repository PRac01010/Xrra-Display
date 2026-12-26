import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';

/** Stands in for nodejs.org. `asked` lists the files that were fetched. */
export async function nodeSite(name, file) {
  const bytes = readFileSync(file);
  const site = { asked: [], damaged: false, url: '', close: () => server.close() };
  const server = createServer((request, response) => {
    site.asked.push(request.url);
    if (request.url === '/latest-v24.x/SHASUMS256.txt') {
      const hash = createHash('sha256').update(bytes).digest('hex');
      const other = `${'0'.repeat(64)}  node-v24.9.1-headers.tar.gz\n`;
      response.end(`${other}${hash}  ${name}\n${other}`);
    } else if (request.url === `/v24.9.1/${name}`) {
      response.end(site.damaged ? bytes.subarray(1) : bytes);
    } else response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  site.url = `http://127.0.0.1:${server.address().port}`;
  return site;
}

export function program(path, lines) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${lines}\n`);
  chmodSync(path, 0o755);
}

/** Does what make.mjs does as seen from outside, in no time. `made` is the file or folder it leaves. */
export function fakeMake(folder, made, code = 0) {
  const path = join(folder, 'make fake.mjs');
  writeFileSync(
    path,
    `import { mkdirSync, writeFileSync } from 'node:fs';
    const [first, second] = process.argv.slice(2);
    if (first === '--check') process.exit(second === 'x64' ? 0 : 1);
    console.log('  1 of 1: making');
    ${made.endsWith('.app') ? `mkdirSync(first + '/${made}', { recursive: true }); writeFileSync(first + '/${made}/new', '');` : `writeFileSync(first + '/${made}', 'new');`}
    process.exit(${code});`,
  );
  return path;
}

export const run = (command, args, options) =>
  new Promise((resolve) => {
    execFile(command, args, { encoding: 'utf8', ...options }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, text: stdout + stderr }),
    );
  });
