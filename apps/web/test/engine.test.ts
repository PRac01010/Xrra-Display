import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DeviceHandshake,
  type DeviceMsg,
  fromB64,
  type HostMsg,
  Hub,
  HubClient,
  inviteId,
  parseHandshake,
  parseHostMsg,
  type RejectReason,
  randomBytes,
  roomForKey,
  type SecureChannel,
  type SocketLike,
  toB64,
} from '@xrra/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { attachRelay, type Relay } from '../../../server/src/relay.ts';
import { HostEngine } from '../src/host/engine.ts';
import type { HostData, HostPlatform } from '../src/host/platform.ts';

let server: Server;
let relay: Relay;
let url: string;
let engine: HostEngine;
let saved: HostData;
let closed: string[];
let inputs: string[];
let grace: number;
const devices: Device[] = [];
const makeSocket = (u: string) => new WebSocket(u) as unknown as SocketLike;

async function until<T>(what: string, get: () => T, ms = 3000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 5))) {
    const v = get();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}

/** The device side of pairing without a page around it. */
class Device {
  readonly got: HostMsg[] = [];
  readonly refused: RejectReason[] = [];
  sas = '';
  private channel: SecureChannel | null = null;
  private hs: DeviceHandshake | null = null;
  readonly hub: HubClient;

  constructor(
    readonly id: string,
    psk?: Uint8Array,
  ) {
    this.hub = new HubClient({
      url,
      role: { join: '' },
      makeSocket,
      events: {
        host: (on) => on && this.shake(psk),
        message: (_f, d) => this.hear(d),
      },
    }).start();
    devices.push(this);
  }
  shake(psk?: Uint8Array): void {
    this.channel = null;
    this.hs = psk ? new DeviceHandshake('psk', inviteId(psk), psk) : new DeviceHandshake('sas');
    this.hub.send(JSON.stringify(this.hs.offer));
  }
  private hear(d: string): void {
    if (!d.startsWith('{')) {
      if (this.channel) this.got.push(parseHostMsg(this.channel.open(d)));
      return;
    }
    const m = parseHandshake(JSON.parse(d));
    if (m.h === 0) this.refused.push(m.err);
    else if (m.h === 2 && this.hs) {
      const hello: DeviceMsg = {
        ...{ t: 'hello', v: 1, id: this.id, name: 'iPad', kind: 'tablet', os: 'iPadOS', browser: 'Safari' },
        screen: { w: 1194, h: 834, dpr: 2 },
        caps: { rtc: false, decoders: [], touch: 5, apple: true },
      };
      const { channel, sas, reveal } = this.hs.finish(m, JSON.stringify(hello));
      this.channel = channel;
      this.sas = sas;
      this.hub.send(JSON.stringify(reveal));
    }
  }
  send(m: DeviceMsg): void {
    if (this.channel) this.hub.send(this.channel.seal(JSON.stringify(m)));
  }
  find<T extends HostMsg['t']>(t: T): Extract<HostMsg, { t: T }> | undefined {
    return this.got.find((m) => m.t === t) as Extract<HostMsg, { t: T }> | undefined;
  }
  welcome() {
    return until('a welcome', () => this.find('welcome'));
  }
}

beforeEach(async () => {
  closed = [];
  inputs = [];
  grace = 0.1;
  const key = toB64(randomBytes(32));
  saved = { key, id: 'host', devices: [] };
  const hub = new Hub({ media: true, onlyDefaultRoom: true, defaultRoom: () => roomForKey(key) });
  server = createServer();
  relay = attachRelay(server, hub, {});
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/ws`;
  vi.stubGlobal('WebSocket', WebSocket);
  const platform: HostPlatform = {
    os: 'linux',
    name: 'Desk',
    caps: { extend: true, input: true, touch: false, pen: false, audio: false },
    relays: [{ id: 'lan', url, onDemand: false }],
    addresses: [],
    displays: [],
    problems: [],
    get grace() {
      return grace;
    },
    load: () => Promise.resolve(saved),
    save: (d) => {
      saved = structuredClone(d);
    },
    onChange: () => () => {},
    open: () => Promise.resolve({ displayId: '1', mode: 'extend', w: 100, h: 100, fps: 60, rev: 1 }),
    close: (k) => {
      closed.push(k);
      return Promise.resolve();
    },
    capture: () => Promise.reject(new Error('no screen in a test')),
    input: (k, e) => inputs.push(`${k}:${e.length}`),
    release: () => {},
    fix: () => Promise.resolve(),
  };
  engine = await new HostEngine(platform).start();
  await until('the relay', () => engine.relays[0]?.state === 'ready');
});
afterEach(async () => {
  for (const d of devices.splice(0)) d.hub.stop();
  await engine.stop();
  await relay.close();
  server.closeAllConnections();
  server.close();
  vi.unstubAllGlobals();
});

const token = (): Uint8Array => {
  engine.openPairing();
  return fromB64(engine.inviteToken);
};

describe('pairing with a scanned code', () => {
  it('lets one device in, once, and gives it a secret of its own', async () => {
    const t = token();
    const a = new Device('a', t);
    const secret = (await a.welcome()).secret;
    expect(secret).toBeTruthy();
    expect(saved.devices).toMatchObject([{ id: 'a', name: 'iPad', secrets: [secret] }]);
    const b = new Device('b', t);
    await until('a refusal', () => b.refused.length);
    expect(b.refused).toEqual(['expired']);
    expect(saved.devices).toHaveLength(1);
    expect(engine.inviteToken).not.toBe(toB64(t));
  });
  it('gives the second iPad another name and colour', async () => {
    await new Device('a', token()).welcome();
    await new Device('b', token()).welcome();
    expect(saved.devices.map((d) => [d.name, d.tint])).toEqual([
      ['iPad', 0],
      ['iPad 2', 1],
    ]);
  });
  it('knows a returning device by its secret, also with pairing closed', async () => {
    const a = new Device('a', token());
    const { secret = '' } = await a.welcome();
    engine.closePairing();
    a.hub.stop();
    const again = new Device('whatever it claims', fromB64(secret));
    expect((await again.welcome()).secret).toBeUndefined();
    expect(saved.devices.map((d) => d.id)).toEqual(['a']);
  });
  it('refuses a made-up secret', async () => {
    const x = new Device('x', randomBytes(32));
    await until('a refusal', () => x.refused.length);
    expect(x.refused).toEqual(['unknown-device']);
  });
  it('refuses the code once the panel is closed', async () => {
    const t = token();
    engine.closePairing();
    const x = new Device('x', t);
    await until('a refusal', () => x.refused.length);
    expect(engine.sessions.size).toBe(0);
  });
});

describe('pairing by comparing digits', () => {
  it('needs an open panel', async () => {
    const x = new Device('x');
    await until('a refusal', () => x.refused.length);
    expect(x.refused).toEqual(['pairing-closed']);
  });
  it('shows the same digits on both sides and waits for Allow', async () => {
    engine.openPairing();
    const a = new Device('a');
    const approval = await until('a question', () => engine.approval);
    await until('pending', () => a.find('pending'));
    expect(approval.digits).toBe(a.sas);
    expect(engine.sessions.size).toBe(0);
    a.send({ t: 'input', e: [{ k: 'u', n: 1 }] });
    const b = new Device('b');
    await until('a refusal', () => b.refused.length);
    expect(b.refused).toEqual(['busy']);
    expect(inputs).toEqual([]);
    approval.allow();
    await a.welcome();
    expect(engine.approval).toBeNull();
  });
  it('turns the device away on Deny, and forgets the question when it leaves', async () => {
    engine.openPairing();
    const a = new Device('a');
    (await until('a question', () => engine.approval)).deny();
    await until('a refusal', () => a.refused.length);
    expect(a.refused).toEqual(['denied']);
    expect(saved.devices).toEqual([]);
    const b = new Device('b');
    await until('a question', () => engine.approval);
    b.hub.stop();
    await until('no question', () => !engine.approval);
  });
});

describe('sessions', () => {
  it('sets the same device up in a second place with a ticket', async () => {
    const a = new Device('a', token());
    await a.welcome();
    a.send({ t: 'ticket' });
    const { token: ticket } = await until('a ticket', () => a.find('ticket'));
    const home = new Device('home screen copy', fromB64(ticket));
    expect((await home.welcome()).secret).toBeTruthy();
    expect(saved.devices).toHaveLength(1);
    expect(saved.devices[0]?.secrets).toHaveLength(2);
    // The newest page wins.
    await until('a goodbye', () => a.find('bye'));
    expect(a.find('bye')?.why).toBe('elsewhere');
    expect(engine.sessions.size).toBe(1);
  });
  it('keeps the monitor for a while after the device vanished, then takes it down', async () => {
    grace = 0.3;
    const a = new Device('a', token());
    const { secret = '' } = await a.welcome();
    await until('a session', () => engine.sessions.get('a'));
    a.hub.stop();
    await until('away', () => engine.sessions.get('a')?.phase === 'away');
    const back = new Device('a', fromB64(secret));
    await back.welcome();
    await new Promise((r) => setTimeout(r, 400));
    expect(closed).toEqual([]);
    back.hub.stop();
    await until('the end', () => closed.length);
    expect(closed).toEqual(['a']);
    expect(engine.sessions.size).toBe(0);
  });
  it('ends at once when the device says goodbye', async () => {
    grace = 60;
    const a = new Device('a', token());
    await a.welcome();
    a.send({ t: 'bye' });
    await until('the end', () => closed.length);
  });
  it('passes input on only from paired devices, and settings both ways', async () => {
    const a = new Device('a', token());
    await a.welcome();
    a.send({ t: 'input', e: [{ k: 'm', n: 1, x: 0, y: 0, b: 0 }] });
    await until('input', () => inputs.length);
    expect(inputs).toEqual(['a:1']);
    a.send({ t: 'prefs', patch: { quality: 'data-saver' } });
    await until('saved settings', () => saved.devices[0]?.prefs.quality === 'data-saver');
    engine.setPrefs('a', { audio: true });
    await until('settings on the device', () => a.got.some((m) => m.t === 'prefs' && m.prefs.audio));
  });
  it('forgets a removed device completely', async () => {
    const a = new Device('a', token());
    const { secret = '' } = await a.welcome();
    a.send({ t: 'ticket' });
    const { token: ticket } = await until('a ticket', () => a.find('ticket'));
    engine.remove('a');
    await until('a goodbye', () => a.find('bye'));
    expect(a.find('bye')?.why).toBe('removed');
    for (const key of [secret, ticket]) {
      const x = new Device('a', fromB64(key));
      await until('a refusal', () => x.refused.length);
    }
    expect(saved.devices).toEqual([]);
  });
});
