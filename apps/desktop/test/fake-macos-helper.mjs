#!/usr/bin/env node
// Stands in for xrra-helper. FAKE names a folder: `plan.json` in it says how each process of a role
// behaves in turn (the last entry repeats), and every process appends what it saw to `log.jsonl`.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const dir = process.env.FAKE;
const [role] = process.argv.slice(2);
const log = (entry) =>
  appendFileSync(join(dir, 'log.jsonl'), `${JSON.stringify({ pid: process.pid, role, ...entry })}\n`);
const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

const plans = JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8'))[role] ?? [{}];
const counter = join(dir, `${role}.count`);
let turn = 0;
try {
  turn = Number(readFileSync(counter, 'utf8'));
} catch {}
writeFileSync(counter, String(turn + 1));
const plan = plans[Math.min(turn, plans.length - 1)];
log({ start: turn });

if (plan.stderr) process.stderr.write(plan.stderr);
if (plan.garbage) process.stdout.write('dyld: warning\n{"half": \n[1,2]\nnull\n\u0000\u0001\n');
for (const message of plan.say ?? []) say(message);
if (plan.exit !== undefined) process.exit(plan.exit);

if (plan.deaf) {
  setInterval(() => {}, 1000);
} else {
  createInterface({ input: process.stdin })
    .on('line', (line) => {
      const message = JSON.parse(line);
      log({ got: message });
      if (plan.dieOn === message.op) process.kill(process.pid, 'SIGKILL');
      const answer = plan[message.op];
      if (answer === 'silence' || message.id === undefined) return;
      say({ ...(answer ?? { display: 100 + turn }), id: message.id });
      if (plan.dieAfterMs) setTimeout(() => process.kill(process.pid, 'SIGKILL'), plan.dieAfterMs);
    })
    .on('close', () => {
      log({ end: true });
      if (!plan.stubborn) process.exit(0);
      setInterval(() => {}, 1000);
    });
}
