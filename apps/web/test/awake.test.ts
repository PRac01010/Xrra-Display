import { beforeEach, expect, it, vi } from 'vitest';
import { Awake } from '../src/device/awake.ts';

class Lock {
  released = false;
  async release(): Promise<void> {
    this.released = true;
  }
}
let locks: Lock[];
let answers: Array<() => void>;
let tap: boolean;
let doc: { hidden: boolean };
const held = () => locks.filter((l) => !l.released).length;
/** Browsers take a moment to answer, longer than the parts of one tap are apart. */
const answer = async (): Promise<void> => {
  while (answers.length) {
    for (const a of answers.splice(0)) a();
    await new Promise((r) => setImmediate(r));
  }
};

beforeEach(() => {
  vi.useRealTimers();
  locks = [];
  answers = [];
  tap = true;
  doc = { hidden: false };
  vi.stubGlobal('document', doc);
  vi.stubGlobal('navigator', {
    wakeLock: {
      request: () => {
        const allowed = tap;
        return new Promise((resolve, reject) =>
          answers.push(() => {
            if (!allowed) return reject(new Error('NotAllowedError'));
            const lock = new Lock();
            locks.push(lock);
            resolve(lock);
          }),
        );
      },
    },
  });
});

it('one tap takes one lock, although it is several events', async () => {
  const awake = new Awake();
  awake.follow('live');
  awake.ask();
  awake.ask();
  awake.ask();
  await answer();
  awake.ask();
  await answer();
  expect(locks.length).toBe(1);
  expect(held()).toBe(1);
});

it('a refusal when the finger lands does not cost the yes when it lifts', async () => {
  tap = false;
  const awake = new Awake();
  awake.follow('live');
  tap = true;
  awake.ask();
  await answer();
  expect(held()).toBe(1);
});

it.each(['ended', 'offline', 'nowhere'] as const)('lets the screen go dark once it is %s', async (stage) => {
  const awake = new Awake();
  awake.follow('live');
  await answer();
  awake.follow(stage);
  expect(held()).toBe(0);
  awake.ask();
  await answer();
  expect(held()).toBe(0);
});

it('gives back a lock that arrives after the end', async () => {
  const awake = new Awake();
  awake.follow('live');
  awake.follow('ended');
  await answer();
  expect(locks.length).toBe(1);
  expect(held()).toBe(0);
});

it('stays on through a short loss of the connection, but not all night', async () => {
  const awake = new Awake();
  awake.follow('live');
  await answer();
  vi.useFakeTimers();
  awake.follow('reconnecting');
  vi.advanceTimersByTime(60_000);
  awake.follow('live');
  vi.advanceTimersByTime(60 * 60_000);
  expect(held()).toBe(1);
  awake.follow('reconnecting');
  vi.advanceTimersByTime(60 * 60_000);
  expect(held()).toBe(0);
});

it('asks again after the browser took the lock from a hidden page', async () => {
  const awake = new Awake();
  awake.follow('live');
  await answer();
  doc.hidden = true;
  locks[0]?.release();
  awake.ask();
  await answer();
  expect(locks.length).toBe(1);
  doc.hidden = false;
  awake.ask();
  await answer();
  expect(held()).toBe(1);
});
