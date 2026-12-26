// A device behind bad Wi-Fi: a network namespace whose only way out is the link in bad-link.py.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const PERFECT = { loss: 0, delay: 1, jitter: 0, rate: 0, queue: 250, hold: [], every: [], down: false, udp: true };

/** Why this machine cannot do it, or nothing. */
export function missing() {
  if (process.platform !== 'linux') return 'it needs Linux';
  if (process.getuid() !== 0) return 'it needs to run as root, to create a network';
  if (!existsSync('/dev/net/tun')) return 'there is no /dev/net/tun';
  if (spawnSync('python3', ['--version']).error) return 'it needs python3';
  const name = `xrra-try-${process.pid}`;
  if (spawnSync('ip', ['netns', 'add', name]).status !== 0) return 'this system does not allow network namespaces';
  spawnSync('ip', ['netns', 'del', name]);
  return '';
}

export class BadLink {
  /** `n` keeps runs at the same time apart. */
  constructor(n) {
    const name = `xrra-${n}`;
    this.name = name;
    this.net = `10.77.${n % 250}`;
    this.hostIp = `${this.net}.1`;
    // Left behind if an earlier run was killed.
    spawnSync('ip', ['netns', 'del', name], { stdio: 'ignore' });
    this.child = spawn('python3', [join(import.meta.dirname, 'bad-link.py'), name, this.hostIp, `${this.net}.2`], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    this.lines = createInterface({ input: this.child.stdout })[Symbol.asyncIterator]();
    this.ready = this.lines.next().then(({ value }) => {
      if (value !== 'ready') throw new Error('the bad link did not start');
      this.set({});
    });
  }

  /** What is not mentioned is perfect. */
  set(settings) {
    this.child.stdin.write(`${JSON.stringify({ ...PERFECT, ...settings })}\n`);
  }
  async stats() {
    this.child.stdin.write('stats\n');
    return JSON.parse((await this.lines.next()).value);
  }

  inside(...command) {
    return execFileSync('ip', ['netns', 'exec', this.name, ...command], { encoding: 'utf8' });
  }
  /** Interfaces inside, other than its own loopback. There must be exactly one. */
  ways() {
    return this.inside('ls', '/sys/class/net')
      .split(/\s+/)
      .filter((n) => n && n !== 'lo');
  }
  /** As when a device joins another access point and gets a new address there. */
  move(last) {
    const dev = this.ways()[0];
    this.inside('ip', 'addr', 'flush', 'dev', dev);
    this.inside('ip', 'addr', 'add', `${this.net}.${last}/24`, 'dev', dev);
    this.inside('ip', 'route', 'add', 'default', 'dev', dev);
  }
  /** Runs `program` inside. The debugging pipes of a browser pass through. */
  wrapper(file, program) {
    writeFileSync(file, `#!/bin/sh\nexec ip netns exec ${this.name} '${program}' "$@"\n`, { mode: 0o755 });
    return file;
  }

  stop() {
    return new Promise((done) => {
      if (this.child.exitCode !== null) return done();
      this.child.once('exit', done);
      this.child.stdin.end();
    });
  }
}
