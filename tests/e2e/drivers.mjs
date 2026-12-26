// Just enough of two standard protocols to use real Firefox (WebDriver BiDi) and WebKitGTK (WebDriver) as devices.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import WebSocket from 'ws';
import { until } from './lib.mjs';

/** Named keys as WebDriver spells them. */
const KEYS = { Backspace: '\ue003', Enter: '\ue006', Shift: '\ue008', Control: '\ue009', Escape: '\ue00c' };

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/** A browser that hangs or has died must not hold up the test for good. */
async function within(what, promise, ms = 30_000) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000} seconds`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What both browsers offer, in the words Playwright uses, so helpers in lib.mjs work with either. */
class Page {
  // The function travels as text, so it can only use its arguments.
  evaluate(fn, ...args) {
    return this.run(`(${fn})(...${JSON.stringify(args)})`);
  }
  text() {
    return this.evaluate(() => document.querySelector('#app').textContent);
  }
  /** Middle of the first match, once nothing else covers it: a person could not press it otherwise. */
  spot(selector, text) {
    return until(`${text ?? selector} to be pressable`, () =>
      this.evaluate(
        (sel, label) => {
          const el = [...document.querySelectorAll(sel)].find((e) => !label || e.textContent.trim() === label);
          // Panels slide in, and a slow machine can show the same half-way place twice.
          const moving = document.getAnimations().some((a) => a.pending || a.effect.target?.contains(el));
          if (!el || moving) return null;
          el.scrollIntoView({ block: 'nearest' });
          const r = el.getBoundingClientRect();
          const at = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          const top = document.elementFromPoint(at.x, at.y);
          return el.contains(top) || top?.contains(el) ? at : null;
        },
        selector,
        text,
      ),
    );
  }
  async press(selector, text) {
    const { x, y } = await this.spot(selector, text);
    await this.tap(x, y);
  }
  has(selector) {
    return this.evaluate((s) => document.querySelector(s) !== null, selector);
  }
  move(x, y, type = 'mouse') {
    return this.pointer(type, [{ type: 'pointerMove', x: Math.round(x), y: Math.round(y) }]);
  }
  tap(x, y, type = this.finger) {
    return this.pointer(type, [
      { type: 'pointerMove', x: Math.round(x), y: Math.round(y) },
      { type: 'pointerDown', button: 0 },
      { type: 'pause', duration: 60 },
      { type: 'pointerUp', button: 0 },
    ]);
  }
  pointer(type, actions) {
    return this.act([{ type: 'pointer', id: type, parameters: { pointerType: type }, actions }]);
  }
  /** `combo` keys are held while the last one is pressed. */
  key(...combo) {
    const keys = combo.map((k) => KEYS[k] ?? k);
    const down = keys.map((value) => ({ type: 'keyDown', value }));
    const up = keys.reverse().map((value) => ({ type: 'keyUp', value }));
    return this.act([{ type: 'key', id: 'keys', actions: [...down, ...up] }]);
  }
}

// Firefox

const PREFS = {
  // As on a phone or tablet.
  'dom.w3c_touch_events.enabled': 1,
  'dom.maxtouchpoints.testing.value': 5,
  'app.update.disabledForTesting': true,
  'datareporting.policy.dataSubmissionEnabled': false,
  // The test talks to this machine only.
  'network.proxy.type': 0,
};

class FirefoxPage extends Page {
  finger = 'touch';
  id = 0;
  waiting = new Map();
  constructor(socket, logs) {
    super();
    this.socket = socket;
    socket.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.type === 'event') {
        const { level, text, stackTrace } = m.params;
        const where = stackTrace?.callFrames?.[0];
        logs.push(`firefox ${level === 'error' ? 'ERROR' : level}: ${text} ${where?.functionName ?? ''}`);
        return;
      }
      const p = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (m.type === 'error') p?.reject(new Error(`${m.error}: ${m.message}`));
      else p?.resolve(m.result);
    });
  }
  call(method, params = {}) {
    const id = ++this.id;
    this.socket.send(JSON.stringify({ id, method, params }));
    const answer = new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
    return within(`Firefox (${method})`, answer);
  }
  async start() {
    await this.call('session.new', { capabilities: {} });
    await this.call('session.subscribe', { events: ['log.entryAdded'] });
    this.context = (await this.call('browsingContext.getTree')).contexts[0].context;
  }
  async run(source) {
    const r = await this.call('script.evaluate', {
      expression: `(async () => JSON.stringify(await ${source}))()`,
      target: { context: this.context },
      awaitPromise: true,
      userActivation: false,
    });
    if (r.type === 'exception') throw new Error(r.exceptionDetails.text);
    return r.result.value === undefined ? undefined : JSON.parse(r.result.value);
  }
  goto(url) {
    return this.call('browsingContext.navigate', { context: this.context, url, wait: 'complete' });
  }
  reload() {
    return this.call('browsingContext.reload', { context: this.context, wait: 'complete' });
  }
  /** Runs in every page from now on, before anything else. */
  before(fn) {
    return this.call('script.addPreloadScript', { functionDeclaration: String(fn) });
  }
  size(width, height, devicePixelRatio = 2) {
    return this.call('browsingContext.setViewport', {
      context: this.context,
      viewport: { width, height },
      devicePixelRatio,
    });
  }
  act(actions) {
    return this.call('input.performActions', { context: this.context, actions });
  }
  async screenshot({ path }) {
    const { data } = await this.call('browsingContext.captureScreenshot', { context: this.context });
    writeFileSync(path, Buffer.from(data, 'base64'));
  }
}

export async function openFirefox({ binary, dir, env, logs, prefs = {} }) {
  mkdirSync(dir, { recursive: true });
  const profile = mkdtempSync(join(dir, 'firefox-'));
  writeFileSync(
    join(profile, 'user.js'),
    Object.entries({ ...PREFS, ...prefs })
      .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});\n`)
      .join(''),
  );
  const child = spawn(
    binary,
    ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port=0', 'about:blank'],
    { env: { ...env, HOME: profile }, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const close = () => stop(child);
  try {
    const started = new Promise((resolve, reject) => {
      let text = '';
      child.stderr.on('data', (d) => {
        text += d;
        const m = /WebDriver BiDi listening on (ws:\S+)/.exec(text);
        if (m) resolve(m[1]);
      });
      child.once('error', reject);
      child.once('exit', () => reject(new Error(`Firefox did not start: ${text.slice(-300)}`)));
    });
    const address = await within('Firefox', started);
    const socket = new WebSocket(`${address}/session`);
    await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
    const page = new FirefoxPage(socket, logs);
    await page.start();
    return Object.assign(page, { close });
  } catch (e) {
    await close();
    throw e;
  }
}

// WebKitGTK

class WebKitPage extends Page {
  finger = 'mouse';
  constructor(base) {
    super();
    this.base = base;
  }
  async call(method, path, body) {
    const request = fetch(`${this.base}${path}`, {
      method,
      ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
    const res = await within(`WebKitGTK (${path})`, request);
    const { value } = await res.json();
    if (!res.ok) throw new Error(`${value.error}: ${value.message}`);
    return value;
  }
  async run(source) {
    const text = await this.call('POST', '/execute/async', {
      script: `const done = arguments[0];
        (async () => JSON.stringify(await ${source}))().then((v) => done({ v }), (e) => done({ e: String(e) }));`,
      args: [],
    });
    if (text.e) throw new Error(text.e);
    return text.v === undefined || text.v === null ? undefined : JSON.parse(text.v);
  }
  goto(url) {
    return this.call('POST', '/url', { url });
  }
  reload() {
    return this.call('POST', '/refresh', {});
  }
  /** The window has a toolbar, so it is made larger until the page itself has the wanted size. */
  size(width, height) {
    return until(`a page of ${width}x${height}`, async () => {
      const [w, h] = await this.evaluate(() => [innerWidth, innerHeight]);
      if (w === width && h === height) return true;
      const r = await this.call('GET', '/window/rect');
      await this.call('POST', '/window/rect', { width: r.width + width - w, height: r.height + height - h });
      return false;
    });
  }
  act(actions) {
    return this.call('POST', '/actions', { actions });
  }
  async screenshot({ path }) {
    writeFileSync(path, Buffer.from(await this.call('GET', '/screenshot'), 'base64'));
  }
}

export async function openWebKit({ driver, browser, dir, env, args = [] }) {
  const port = await freePort();
  // Its toolbar would not let the window become as narrow as a phone.
  mkdirSync(join(dir, 'gtk-3.0'), { recursive: true });
  writeFileSync(
    join(dir, 'gtk-3.0/gtk.css'),
    '* { min-width: 0; min-height: 0; padding: 0; margin: 0; border-width: 0; font-size: 2px; }',
  );
  const child = spawn(driver, [`--port=${port}`], {
    env: { ...env, HOME: dir, XDG_CONFIG_HOME: dir },
    stdio: 'ignore',
  });
  let session;
  const close = async () => {
    if (session) await within('WebKitGTK', fetch(session, { method: 'DELETE' }), 5000).catch(() => {});
    await stop(child);
  };
  try {
    const root = `http://127.0.0.1:${port}`;
    await until('WebKitWebDriver', () => fetch(`${root}/status`).then((r) => r.ok));
    const page = new WebKitPage(root);
    const { sessionId } = await page.call('POST', '/session', {
      capabilities: {
        alwaysMatch: { 'webkitgtk:browserOptions': { binary: browser, args: ['--automation', ...args] } },
      },
    });
    session = page.base = `${root}/session/${sessionId}`;
    return Object.assign(page, { close });
  } catch (e) {
    await close();
    throw e;
  }
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((r) => child.once('exit', r));
  child.kill();
  const force = setTimeout(() => child.kill('SIGKILL'), 4000);
  await gone;
  clearTimeout(force);
}
