// Runs on a real Mac (see .github/workflows/macos-helper.yml): drives the real helper through the real
// wrappers and checks the result from other processes. Not part of the unit tests.
//   node macos-probe.ts <xrra-helper> <event-sink> [folder for screenshots]
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { DisplayMode } from '@xrra/core';
import { MacDisplayBackend } from '../../apps/desktop/src/displays/macos.ts';
import { askHelper, macPermissions } from '../../apps/desktop/src/displays/macos-helper.ts';
import type { MonitorRequest } from '../../apps/desktop/src/displays/types.ts';
import { MacInjector } from '../../apps/desktop/src/input/macos.ts';
import { BACK, FORWARD, LEFT, MIDDLE, RIGHT } from '../../apps/desktop/src/input/types.ts';

interface Screen {
  id: number;
  vendor: number;
  serial: number;
  main: boolean;
  active: boolean;
  mirrored: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
  pxW: number;
  pxH: number;
  hz: number;
}

type Seen = Record<string, unknown> & { type?: number; did?: string };

const [helper = '', sinkPath = '', shots = '.'] = process.argv.slice(2);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const run = (command: string, ...args: string[]): string => {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (error) {
    return `(${command} failed: ${error instanceof Error ? error.message : error})`;
  }
};
const screens = async (): Promise<Screen[]> => (await askHelper(helper, ['probe'])).displays as Screen[];
const near = (a: unknown, b: number, by = 0.01): boolean => typeof a === 'number' && Math.abs(a - b) <= by;

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`);
}
async function section(name: string, body: () => Promise<void>): Promise<void> {
  console.log(`\n## ${name}`);
  try {
    await body();
  } catch (error) {
    check(`${name} finished`, false, String(error instanceof Error ? (error.stack ?? error) : error));
    if (error instanceof Error && error.cause) console.log('      cause:', error.cause);
  }
}

async function poll<T>(ms: number, look: () => Promise<T> | T, good: (value: T) => boolean): Promise<[T, number]> {
  const start = Date.now();
  for (;;) {
    const value = await look();
    if (good(value) || Date.now() - start > ms) return [value, Date.now() - start];
    await sleep(20);
  }
}

const request = (key: string, w: number, h: number, more: Partial<DisplayMode> = {}): MonitorRequest => ({
  key,
  name: `Xrra ${key}`,
  mode: { logicalW: w, logicalH: h, pxW: w * 2, pxH: h * 2, scale: 2, hz: 60, ...more },
});

/** A window on this Mac that reports what it receives. */
class Sink {
  readonly events: Seen[] = [];
  private readonly child = spawn(sinkPath, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  private rest = '';
  private readonly waiting: Array<{ from: number; good(events: Seen[]): boolean; done(events: Seen[]): void }> = [];

  constructor() {
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (this.rest + chunk).split('\n');
      this.rest = lines.pop() ?? '';
      for (const line of lines) this.events.push(JSON.parse(line) as Seen);
      for (const wait of [...this.waiting]) {
        const since = this.events.slice(wait.from);
        if (!wait.good(since)) continue;
        this.waiting.splice(this.waiting.indexOf(wait), 1);
        wait.done(since);
      }
    });
  }

  /** Everything received from the start of `action` until `good`, or for two seconds. */
  async during(action: () => void | Promise<void>, good: (events: Seen[]) => boolean, ms = 2000): Promise<Seen[]> {
    const from = this.events.length;
    await action();
    return new Promise((resolve) => {
      const wait = { from, good, done: resolve };
      if (good(this.events.slice(from))) return resolve(this.events.slice(from));
      this.waiting.push(wait);
      setTimeout(() => {
        if (!this.waiting.includes(wait)) return;
        this.waiting.splice(this.waiting.indexOf(wait), 1);
        resolve(this.events.slice(from));
      }, ms);
    });
  }

  async tell(command: string, ms = 30_000): Promise<Seen> {
    const seen = await this.during(
      () => void this.child.stdin.write(`${command}\n`),
      (events) => events.some((event) => event.did === command),
      ms,
    );
    const answer = seen.find((event) => event.did === command);
    if (!answer) throw new Error(`the window did not answer "${command}"`);
    return answer;
  }

  async cursor(): Promise<[number, number]> {
    return (await this.tell('cursor')).cursor as [number, number];
  }

  close(): void {
    this.child.stdin.end();
  }
}

const of = (events: Seen[], ...types: number[]): Seen[] => events.filter((event) => types.includes(event.type ?? -1));
const has =
  (count: number, ...types: number[]) =>
  (events: Seen[]): boolean =>
    of(events, ...types).length >= count;

async function input(sink: Sink, left: number, top: number): Promise<void> {
  const inject = new MacInjector(helper);
  try {
    console.log('window', await sink.tell(`place ${left} ${top} 600 400`));
    await sleep(500);
    await sink.tell('focus view');
    const [x, y] = [left + 300, top + 150];

    const cursorNear = async (cx: number, cy: number): Promise<[[number, number], number]> =>
      poll(
        2000,
        () => sink.cursor(),
        ([ax, ay]) => near(ax, cx, 1) && near(ay, cy, 1),
      );
    inject.moveTo(x, y);
    const [at] = await cursorNear(x, y);
    check('moveTo puts the pointer there', near(at[0], x, 1) && near(at[1], y, 1), { asked: [x, y], at });
    inject.moveBy(40, -25);
    const [by] = await cursorNear(x + 40, y - 25);
    check('moveBy moves the pointer by that much', near(by[0], x + 40, 1) && near(by[1], y - 25, 1), by);

    const times: number[] = [];
    for (let i = 0; i < 60; i++) {
      const start = performance.now();
      const seen = await sink.during(() => inject.moveTo(x + i, y), has(1, 5), 500);
      if (of(seen, 5).length) times.push(performance.now() - start);
      await sleep(5);
    }
    times.sort((a, b) => a - b);
    console.log(
      `      time from call to window: median ${times[times.length >> 1]?.toFixed(2)} ms,`,
      `worst ${times.at(-1)?.toFixed(2)} ms, ${times.length}/60 seen`,
    );
    check('every single move arrives', times.length === 60, times.length);

    const click = (button = LEFT): void => {
      inject.button(button, true);
      inject.button(button, false);
    };
    inject.moveTo(x, y);
    const clicks = await sink.during(
      () => {
        click();
        click();
        click();
      },
      has(6, 1, 2),
    );
    check(
      'quick clicks count 1, 2, 3',
      of(clicks, 1, 2)
        .map((e) => e.clicks)
        .join() === '1,1,2,2,3,3',
      of(clicks, 1, 2),
    );
    inject.moveTo(x + 60, y);
    const far = await sink.during(() => click(), has(2, 1, 2));
    check(
      'a click elsewhere starts again at 1',
      of(far, 1, 2)
        .map((e) => e.clicks)
        .join() === '1,1',
    );

    const drag = await sink.during(
      () => {
        inject.button(LEFT, true);
        inject.moveTo(x + 80, y + 10);
        inject.button(LEFT, false);
      },
      has(1, 2),
    );
    check(
      'moving with the button held is a drag',
      of(drag, 1, 2, 5, 6)
        .map((e) => e.type)
        .join() === '1,6,2',
      of(drag, 6),
    );

    inject.moveTo(x, y);
    const others = await sink.during(
      () => {
        for (const button of [MIDDLE, BACK, FORWARD]) click(button);
        click(RIGHT);
      },
      has(8, 3, 4, 25, 26),
    );
    check(
      'middle, back, forward and right buttons',
      of(others, 3, 4, 25, 26)
        .map((e) => `${e.type}:${e.button}`)
        .join() === '25:2,26:2,25:3,26:3,25:4,26:4,3:1,4:1',
      of(others, 3, 4, 25, 26).map((e) => `${e.type}:${e.button}`),
    );

    const down = of(await sink.during(() => inject.wheel(0, 30, false), has(1, 22)), 22)[0];
    check('wheel down scrolls the content up, in pixels', down?.dy === -30 && down.precise === true, down);
    const right = of(await sink.during(() => inject.wheel(20, 0, false), has(1, 22)), 22)[0];
    check('wheel right scrolls the content left', right?.dx === -20, right);

    const zoomIn = await sink.during(
      () => {
        inject.wheel(0, -20, true);
        inject.wheel(0, -30, true);
      },
      (events) => of(events, 30).some((e) => e.phase === 8),
    );
    const grown = of(zoomIn, 30).reduce((sum, e) => sum + Number(e.magnification), 0);
    check('zoom arrives as a pinch and ends', near(grown, 0.5) && of(zoomIn, 30).at(-1)?.phase === 8, of(zoomIn, 30));
    if (!of(zoomIn, 30).length) console.log('      instead:', zoomIn);

    const typed = await sink.during(
      () => {
        inject.key(56, true);
        inject.key(0, true);
        inject.key(0, false);
        inject.key(56, false);
        inject.key(0, true);
        inject.key(0, false);
      },
      has(4, 10, 11),
    );
    check(
      'Shift applies while held and not after',
      of(typed, 10)
        .map((e) => e.chars)
        .join() === 'A,a' && of(typed, 12).length === 2,
      of(typed, 10, 12),
    );
    const shortcut = await sink.during(
      () => {
        inject.key(55, true);
        inject.key(8, true);
        inject.key(8, false);
        inject.key(55, false);
      },
      has(2, 12),
    );
    const c = of(shortcut, 10)[0];
    check(
      'Command+C carries the Command flag',
      c?.key === 8 && (Number(c.flags) & 0x100000) !== 0,
      of(shortcut, 10, 12),
    );
    const arrow = of(
      await sink.during(
        () => {
          inject.key(123, true);
          inject.key(123, false);
        },
        has(1, 11),
      ),
      10,
    )[0];
    check('arrow keys look like real ones', arrow?.key === 123 && (Number(arrow.flags) & 0xa00000) === 0xa00000, arrow);
    const volume = await sink.during(
      () => {
        inject.key(73, true);
        inject.key(73, false);
      },
      has(2, 14),
    );
    console.log('      volume key:', of(volume, 14));
    const heldKey = await sink.during(
      async () => {
        inject.key(7, true);
        await sleep(1500);
        inject.key(7, false);
      },
      has(1, 11),
    );
    check('a held key repeats', of(heldKey, 10).filter((e) => e.repeat).length >= 3, of(heldKey, 10).length);

    const pen = { x, y, down: false, pressure: 0, tiltX: 45, tiltY: 18, eraser: false, barrel: false };
    const stroke = await sink.during(
      () => {
        inject.pen(pen);
        inject.pen({ ...pen, down: true, pressure: 0.25 });
        inject.pen({ ...pen, x: x + 5, down: true, pressure: 0.75 });
        inject.pen({ ...pen, x: x + 5 });
        inject.pen({ ...pen, eraser: true });
        inject.pen(null);
      },
      has(4, 24),
    );
    const near4 = of(stroke, 24).map((e) => `${e.entering ? 'in' : 'out'}:${e.pointer}`);
    check('pen and eraser come and go', near4.join() === 'in:1,out:1,in:3,out:3', near4);
    const [tip] = of(stroke, 1);
    const [slide] = of(stroke, 6);
    check('pen pressure', near(tip?.pressure, 0.25) && near(slide?.pressure, 0.75), [tip, slide]);
    check('pen tilt, away from the person is positive', near(tip?.tiltX, 0.5) && near(tip?.tiltY, -0.2));

    await sink.tell('focus text');
    await sink.tell('clear');
    const words = 'Zażółć gęślą jaźń, 日本語, 👩‍💻🇵🇱 é\n\tsecond line';
    inject.text(words);
    const [short] = await poll(
      3000,
      async () => (await sink.tell('text')).text,
      (text) => text === words,
    );
    check('text of every kind is typed', short === words, short);
    await sink.tell('clear');
    const long = Array.from({ length: 4000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join('');
    inject.text(long);
    // Nothing else is answered while the window still takes in characters.
    const [all, took] = await poll(
      40_000,
      async () => (await sink.tell('text', 40_000)).text,
      (text) => text === long,
    );
    check('4000 characters arrive complete', all === long, { length: String(all).length, ms: took });
    await sink.tell('focus view');

    const lifted = await sink.during(
      async () => {
        inject.key(56, true);
        inject.button(LEFT, true);
        await sleep(200);
        run('pkill', '-9', '-f', 'xrra-helper input');
      },
      (events) => has(1, 2)(events) && of(events, 12).some((e) => !(Number(e.flags) & 0x20000)),
      5000,
    );
    check(
      'a killed helper leaves nothing held',
      has(1, 2)(lifted) && of(lifted, 12).some((e) => !(Number(e.flags) & 0x20000)),
      of(lifted, 1, 2, 12),
    );
    const left2 = await sink.during(
      () => {
        inject.key(56, true);
        inject.dispose();
      },
      has(2, 12),
    );
    check(
      'closing releases held keys',
      !(Number(of(left2, 12).at(-1)?.flags) & 0x20000) && has(2, 12)(left2),
      of(left2, 12),
    );
  } finally {
    inject.dispose();
  }
}

async function monitors(): Promise<void> {
  const replaced: number[] = [];
  const displays = new MacDisplayBackend(helper, {
    onReplaced: (_key, placed) => replaced.push(placed.nativeId ?? 0),
    onLost: (key, error) => console.log('lost', key, error.message, error.cause),
  });
  console.log('status', await displays.status());
  const before = await screens();
  console.log('before', before);
  const find = async (id: number | undefined): Promise<Screen | undefined> =>
    (await screens()).find((s) => s.id === id);
  const shows = (s: Screen | undefined, w: number, h: number, scale = 2): boolean =>
    !!s && s.active && !s.mirrored && s.w === w && s.h === h && s.pxW === w * scale && s.pxH === h * scale;
  const gone = (id: number | undefined): Promise<[Screen | undefined, number]> =>
    poll(
      15_000,
      () => find(id),
      (s) => !s,
    );

  try {
    // The app starts it long before there is a monitor.
    const early = new MacInjector(helper);
    await sleep(500);
    let start = Date.now();
    const { nativeId: id } = await displays.create(request('ipad', 1194, 834));
    console.log(`      created in ${Date.now() - start} ms`);
    const made = await find(id);
    check(
      '1194x834 at 2x is part of the desktop with 2388x1668 pixels',
      shows(made, 1194, 834),
      made ?? (await screens()),
    );
    console.log(run('system_profiler', 'SPDisplaysDataType'));
    const index = (await screens()).findIndex((s) => s.id === id) + 1;
    run('screencapture', '-x', '-D', String(index), `${shots}/ipad.png`);
    const shot = run('sips', '-g', 'pixelWidth', '-g', 'pixelHeight', `${shots}/ipad.png`);
    check('it can be captured at full size', shot.includes('2388') && shot.includes('1668'), shot);
    check('the display is kept awake', run('pmset', '-g', 'assertions').includes('Xrra Display is showing'));

    await section('Input on the virtual monitor', async () => {
      const sink = new Sink();
      try {
        const place = await sink.tell(`place ${(made?.x ?? 0) + 200} ${(made?.y ?? 0) + 200} 600 400`);
        check('windows on it are Retina', place.scale === 2, place);
        const inject = early;
        inject.moveTo((made?.x ?? 0) + 597, (made?.y ?? 0) + 417);
        inject.moveBy(100_000, 0);
        const edge = (made?.x ?? 0) + 1194;
        const [at] = await poll(
          2000,
          () => sink.cursor(),
          ([ax]) => near(ax, edge, 1),
        );
        check('moveBy stops at the edge of the desktop', near(at[0], edge, 1), at);
        inject.dispose();
      } finally {
        sink.close();
      }
    });

    start = Date.now();
    const turned = await displays.update(request('ipad', 834, 1194));
    const turning = Date.now() - start;
    check('turns within three seconds', turning < 3000, { ms: turning });
    const portrait = await find(turned.nativeId);
    check('rotates in place', turned.nativeId === id && shows(portrait, 834, 1194), portrait);

    const phone = await displays.update(request('ipad', 560, 1212));
    check('phone size', shows(await find(phone.nativeId), 560, 1212), await find(phone.nativeId));
    const large = await displays.update(request('ipad', 2048, 1152, { hz: 120 }));
    check('4096x2304 pixels at 120 Hz', shows(await find(large.nativeId), 2048, 1152), await find(large.nativeId));

    const other = await displays.create(request('old-pc', 1366, 768, { pxW: 1366, pxH: 768, scale: 1 }));
    const both = await screens();
    check(
      'a second monitor at 1x beside the first',
      shows(
        both.find((s) => s.id === other.nativeId),
        1366,
        768,
        1,
      ) &&
        shows(
          both.find((s) => s.id === id),
          2048,
          1152,
        ),
      both,
    );
    await displays.destroy('old-pc');
    const [, otherGone] = await gone(other.nativeId);
    check('removing one leaves the other', !(await find(other.nativeId)) && !!(await find(id)), { ms: otherGone });

    run('pkill', '-9', '-f', 'xrra-helper display');
    const [revived, back] = await poll(
      40_000,
      () => replaced[0],
      (value) => value !== undefined,
    );
    const again = await find(revived);
    check(
      'comes back by itself after a crash, as the same monitor',
      again?.serial === made?.serial && !!again?.active,
      {
        ms: back,
        again,
      },
    );

    await displays.destroy('ipad');
    const [still, ms] = await gone(revived);
    check('is gone after destroy', !!again && !still, { ms });
    const assertions = run('pmset', '-g', 'assertions');
    check(
      'the display may sleep again',
      assertions.includes('PreventUserIdleDisplaySleep') && !assertions.includes('Xrra Display is showing'),
    );

    const parent = spawn(process.execPath, [fileURLToPath(import.meta.url), helper, 'hold'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const orphan = await new Promise<number>((resolve, reject) => {
      parent.stdout.setEncoding('utf8').once('data', (text: string) => resolve(Number(text)));
      parent.once('exit', () => reject(new Error('the parent ended early')));
    });
    const orphaned = await find(orphan);
    check('another process made a monitor', !!orphaned, orphan);
    parent.kill('SIGKILL');
    const [left, after] = await gone(orphan);
    check('kill -9 of the parent removes it', !!orphaned && !left, { ms: after });
  } finally {
    await displays.dispose();
  }
}

if (sinkPath === 'hold') {
  const { nativeId } = await new MacDisplayBackend(helper).create(request('orphan', 1024, 768));
  console.log(nativeId);
  setInterval(() => {}, 1000);
} else if (shots === 'diag') {
  const sink = new Sink();
  await sink.tell('place 120 120 600 400');
  await sink.tell('focus view');
  const held = async (name: string, before: (a: MacInjector) => unknown, focus = 'view'): Promise<void> => {
    const first = new MacInjector(helper);
    await sleep(400);
    first.moveTo(420, 270);
    await sleep(100);
    await before(first);
    await sleep(300);
    await sink.tell(`focus ${focus}`);
    const start = Date.now();
    const at: string[] = [];
    let seen = sink.events.length;
    const timer = setInterval(() => {
      for (; seen < sink.events.length; seen++) {
        const e = sink.events[seen] ?? {};
        at.push(`${Date.now() - start} type ${e.type ?? e.did} ${e.button ?? e.key}`);
      }
    }, 1);
    first.key(56, true);
    first.button(LEFT, true);
    await sleep(200);
    run('pkill', '-9', '-f', 'xrra-helper input');
    await sleep(1000);
    clearInterval(timer);
    const { held: down } = await sink.tell('cursor');
    console.log(
      `${at.some((x) => x.includes('type 2 ')) ? 'ok  ' : 'LOST'} ${name}: still down ${down}  ${at.join(' | ')}`,
    );
    first.button(LEFT, false);
    await sleep(100);
    first.dispose();
    await sleep(200);
  };
  const pen = { x: 420, y: 270, down: false, pressure: 0, tiltX: 45, tiltY: 18, eraser: false, barrel: false };
  const click = (a: MacInjector, button = LEFT): void => {
    a.button(button, true);
    a.button(button, false);
  };
  const tap = (a: MacInjector, ...keys: number[]): void => {
    for (const k of keys) a.key(k, true);
    for (const k of keys.reverse()) a.key(k, false);
  };
  const steps: Array<[string, (a: MacInjector) => unknown]> = [
    [
      'moves',
      async (a) => {
        for (let n = 0; n < 60; n++) {
          a.moveTo(420 + n, 270);
          await sleep(8);
        }
        a.moveTo(420, 270);
      },
    ],
    [
      'triple click',
      (a) => {
        click(a);
        click(a);
        click(a);
      },
    ],
    [
      'far click',
      async (a) => {
        a.moveTo(480, 270);
        await sleep(50);
        click(a);
      },
    ],
    [
      'drag',
      (a) => {
        a.button(LEFT, true);
        a.moveTo(500, 280);
        a.button(LEFT, false);
        a.moveTo(420, 270);
      },
    ],
    [
      'others',
      (a) => {
        for (const b of [4, 8, 16, 2]) click(a, b);
      },
    ],
    [
      'wheel and pinch',
      async (a) => {
        a.wheel(0, 30, false);
        a.wheel(20, 0, false);
        a.wheel(0, -20, true);
        a.wheel(0, -30, true);
        await sleep(600);
      },
    ],
    [
      'shift a, a, cmd c, arrow',
      (a) => {
        tap(a, 56, 0);
        tap(a, 0);
        tap(a, 55, 8);
        tap(a, 123);
      },
    ],
    [
      'volume',
      (a) => {
        tap(a, 73);
      },
    ],
    [
      'repeat',
      async (a) => {
        a.key(7, true);
        await sleep(1200);
        a.key(7, false);
      },
    ],
    [
      'pen',
      async (a) => {
        a.pen(pen);
        a.pen({ ...pen, down: true, pressure: 0.25 });
        a.pen({ ...pen, x: 425, down: true, pressure: 0.75 });
        a.pen({ ...pen, x: 425 });
        await sleep(200);
      },
    ],
    [
      'eraser',
      async (a) => {
        a.pen({ ...pen, eraser: true });
        a.pen(null);
        await sleep(300);
      },
    ],
    [
      'text',
      async (a) => {
        await sink.tell('focus text');
        a.text('Zażółć gęślą jaźń, 日本語, 👩‍💻🇵🇱 é\n\tsecond line');
        await sleep(500);
      },
    ],
    [
      'long text',
      async (a) => {
        a.text('hello'.repeat(800));
        await sleep(6000);
        await sink.tell('clear');
      },
    ],
  ];
  const upTo = (n: number) => async (a: MacInjector) => {
    for (const [, act] of steps.slice(0, n)) {
      await act(a);
      await sleep(50);
    }
  };
  await held('everything', upTo(steps.length));
  for (let n = 1; n <= steps.length; n++) await held(`up to ${steps[n - 1]?.[0]}`, upTo(n));
  for (const [name, act] of steps) await held(`only ${name}`, act);
  process.exit();
} else {
  console.log(run('sw_vers'));
  console.log('permissions', await macPermissions(helper));
  await section('Input', async () => {
    const sink = new Sink();
    try {
      await input(sink, 120, 120);
    } finally {
      sink.close();
    }
  });
  await section('Monitors', monitors);
  console.log(`\n${failures ? `${failures} failed` : 'all passed'}`);
  process.exit(failures ? 1 : 0);
}
