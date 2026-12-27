import { DEFAULT_PREFS } from '@xrra/core';
import { describe, expect, it } from 'vitest';
import { factsOf } from '../src/host/facts.ts';
import { causesFor, lineFor, type Stage, stageOf } from '../src/host/help.ts';
import type { Adapter, Address, HostPlatform, NetworkInfo, Visit } from '../src/host/platform.ts';
import type { DeviceSession } from '../src/host/session.ts';

const START = 1000;
const wifi: Adapter = {
  ...{ ip: '192.168.1.9', label: 'Wi-Fi', kind: 'wifi', name: 'Wi-Fi', network: 'Office' },
  ...{ answers: true, gate: 'open', proven: false },
};
const cable: Adapter = { ...wifi, ip: '10.1.1.5', label: 'Ethernet', kind: 'ethernet', name: 'Ethernet' };
const vpn: Adapter = {
  ...wifi,
  ip: '10.8.0.2',
  label: 'VPN',
  kind: 'vpn',
  name: 'Ethernet 3',
  product: 'GlobalProtect',
};
const lan = (a: Adapter): Address => ({ relay: 'lan', url: `http://${a.ip}:7575/`, label: a.label });
const visit = (at: number, o: Partial<Visit> = {}): Visit => ({
  ...{ at, from: '192.168.1.50', to: wifi.ip, calledBack: false, old: false },
  ...o,
});
type Engine = Parameters<typeof stageOf>[0];
const make = (
  net: Partial<NetworkInfo> = {},
  o: Partial<Omit<Engine, 'platform'>> & { platform?: Partial<HostPlatform> } = {},
) => {
  const network = { port: 7575, adapters: [wifi], visits: [], usb: false, canOpen: true, ...net };
  const addresses = network.adapters.filter((a) => a.kind !== 'virtual').map(lan);
  return {
    ...{ pairingSince: START, arrived: 0, refusal: null, callers: [], sessions: new Map(), data: { devices: [] } },
    ...o,
    platform: { os: 'windows', problems: [], addresses, network, ...o.platform },
  } as unknown as Engine & Parameters<typeof factsOf>[0];
};
const session = (phase: string, seen: number, o = {}) =>
  new Map([
    ['a', { key: 'a', phase, note: '', device: { name: 'iPad', seen, prefs: DEFAULT_PREFS }, ...o }],
  ]) as unknown as Map<string, DeviceSession>;
const WAITING: Stage = { is: 'waiting', since: START };
const titles = (e: Engine, late = true, stage = WAITING, address = e.platform.addresses[0]) =>
  causesFor(e, stage, late, address).map((c) => c.title);

describe('stageOf', () => {
  const is = (...args: Parameters<typeof make>) => stageOf(make(...args)).is;
  it('goes by the newest thing that happened since the code went up', () => {
    expect(is()).toBe('waiting');
    expect(is({ visits: [visit(START - 1)] })).toBe('waiting');
    expect(is({ visits: [visit(1200)] })).toBe('opened');
    expect(is({ visits: [visit(1200, { old: true })] })).toBe('old');
    const back = { visits: [visit(1200, { calledBack: true })] };
    expect(is(back, { callers: [1250] })).toBe('connected');
    expect(is(back)).toBe('left');
    expect(is(back, { arrived: 1300, sessions: session('connecting', 1300) })).toBe('paired');
    expect(is(back, { arrived: 1300, sessions: session('live', 1300) })).toBe('live');
    expect(is({ visits: [visit(1400)] }, { arrived: 1300, sessions: session('live', 1300) })).toBe('opened');
  });
  it('does not take a device that was here all along for a new one', () => {
    expect(is({}, { arrived: 500, sessions: session('live', 500) })).toBe('waiting');
    expect(is({}, { refusal: { at: 900, why: 'denied' } })).toBe('waiting');
  });
  it('does not claim a picture on a page that is in the background', () => {
    const e = make({}, { arrived: 1300, sessions: session('paused', 1300) });
    expect(stageOf(e).is).toBe('paused');
    expect(lineFor(stageOf(e), false)).toMatch(/^iPad is connected, but its page is in the background\./);
    expect(titles(e, true, stageOf(e))).toEqual([]);
  });
  it('does not say that you turned a device away when nobody answered', () => {
    const e = make({}, { refusal: { at: 1200, why: 'unanswered' } });
    expect(lineFor(stageOf(e), false)).toBe('Nobody pressed Allow in time. Press Ask again on the device.');
  });
  it('knows nothing of the local network in a browser, and copes', () => {
    expect(is({}, { platform: { network: undefined } as never, callers: [1100] })).toBe('connected');
  });
});

describe('causes when nobody opened the page', () => {
  it('says nothing while there is still time and nothing known to be wrong', () => {
    expect(titles(make({ adapters: [wifi, cable, vpn] }), false)).toEqual([]);
  });
  it('says at once what makes scanning useless', () => {
    const e = make({ adapters: [{ ...wifi, gate: 'closed' }] });
    expect(titles(e, false)).toEqual(['Windows does not let devices in yet']);
    expect(causesFor(e, WAITING, false, e.platform.addresses[0])[0]?.fix).toEqual({
      ...{ id: 'let-in', label: 'Let devices in' },
    });
    expect(titles(make({ adapters: [{ ...wifi, answers: false }] }), false)).toEqual([
      'Xrra Display cannot open its own page',
    ]);
  });
  it('sends people to the setup only for what the setup can solve', () => {
    const fix = (gate: Adapter['gate'], canOpen = true, os = 'windows') => {
      const e = make({ adapters: [{ ...wifi, gate }], canOpen }, { platform: { os } as never });
      const shown = causesFor(e, WAITING, false, e.platform.addresses[0])[0]?.fix;
      expect(factsOf(e, e.platform.addresses[0])[0]?.fix).toEqual(shown);
      return shown?.id;
    };
    expect(['closed', 'blocked', 'public'].map((g) => fix(g as Adapter['gate']))).toEqual([
      'let-in',
      'let-in',
      'let-in',
    ]);
    // A rule does not help against a switch that overrules every rule, nor against the company.
    expect([fix('shut'), fix('shut', false), fix('policy')]).toEqual(['firewall', 'firewall', undefined]);
    expect([fix('closed', false), fix('blocked', true, 'mac')]).toEqual(['firewall', 'firewall']);
  });
  it('does not blame a firewall that a device has already come through', () => {
    const e = make({ adapters: [{ ...wifi, gate: 'closed', proven: true }] });
    expect(titles(e, false)).toEqual([]);
    expect(titles(e)[0]).toBe('Is the device on the same Wi-Fi?');
  });
  it('puts what it knows before what it guesses, and stops at three', () => {
    expect(titles(make({ adapters: [wifi, cable, vpn] }))).toEqual([
      'A VPN is on: GlobalProtect',
      'Is the device on the same Wi-Fi?',
      'This computer is on more than one network',
    ]);
    expect(titles(make({ adapters: [{ ...wifi, gate: 'policy' }, vpn], usb: true }))).toEqual([
      "Your company's firewall keeps devices out",
      'An Android device is on a USB cable',
      'A VPN is on: GlobalProtect',
    ]);
    expect(titles(make())).toEqual(['Is the device on the same Wi-Fi?', 'Still nothing?']);
  });
  it('does not blame programs that leave the local network alone', () => {
    const tailscale = { ...vpn, product: 'Tailscale' };
    expect(titles(make({ adapters: [wifi, tailscale] })).join()).not.toContain('VPN');
  });
  it('fits the address that was chosen', () => {
    const e = make({ adapters: [wifi, vpn] });
    expect(titles(e, true, WAITING, lan(vpn))[0]).toBe('This address belongs to a VPN');
    const guest = make({ adapters: [{ ...wifi, network: 'Smith Guest' }] });
    expect(titles(guest)[0]).toBe('"Smith Guest" looks like a guest network');
    const usb: Address = { relay: 'lan', url: 'http://localhost:7575/', label: 'Android on USB' };
    expect(titles(e, true, WAITING, usb)).toEqual(['Is it the device on the cable?']);
    const web: Address = { relay: 'web', url: 'https://x.example/', label: 'Web relay' };
    expect(titles(e, true, WAITING, web)).toEqual(['Is the device online?']);
    // We cannot see who opens a page that another server hands out.
    expect(lineFor(WAITING, false, web)).toBe('No device has connected yet.');
    expect(lineFor(WAITING, false, usb)).toBe('No device has opened the page yet.');
  });
  it('mentions the firewall as a guess when Windows did not say', () => {
    const { gate: _, ...silent } = wifi;
    expect(titles(make({ adapters: [silent] }))).toContain('The firewall may keep devices out');
    expect(titles(make({ adapters: [silent] }, { platform: { os: 'mac' } })).join()).not.toContain('firewall');
    const guarded = make({ adapters: [silent], guard: 'Norton 360' });
    expect(titles(guarded)).toContain('Norton 360 may keep devices out');
    expect(factsOf(guarded, lan(silent))[1]).toMatchObject({ title: 'Norton 360 is the firewall here' });
  });
});

describe('causes further along', () => {
  it('waits, and then blames neither network nor firewall', () => {
    const e = make({ adapters: [{ ...wifi, gate: 'closed' }, vpn] });
    for (const is of ['opened', 'connected', 'left'] as const) {
      expect(titles(e, false, { is, since: START })).toEqual([]);
      const late = titles(e, true, { is, since: START });
      expect([is, late.length > 0, /firewall|Windows|Wi-Fi/.test(late.join())]).toEqual([is, true, false]);
    }
  });
  it('points to what this computer needs when a paired device stays dark', () => {
    const s = session('connecting', START).get('a') as DeviceSession;
    const problem = { id: 'capture', level: 'blocking', title: 'macOS does not let it', detail: '' } as const;
    expect(titles(make({}, { platform: { problems: [problem] } }), false, { is: 'paired', since: START })).toEqual([
      'macOS does not let it',
    ]);
    expect(titles(make(), true, { is: 'paired', since: START, session: s })).toEqual(['Reload the page on the device']);
    const told = { ...s, note: 'Check the Wi-Fi.' } as DeviceSession;
    expect(titles(make(), true, { is: 'paired', since: START, session: told })).toEqual([]);
    expect(lineFor({ is: 'paired', since: START, session: told }, true)).toBe('iPad is paired. Check the Wi-Fi.');
    expect(lineFor({ is: 'paired', since: START, session: s }, true)).toBe('iPad is paired but shows no picture.');
  });
});

describe('factsOf', () => {
  it('starts with what is wrong', () => {
    const e = make({ adapters: [{ ...wifi, gate: 'blocked' }, vpn, { ...wifi, ip: '172.17.0.1', kind: 'virtual' }] });
    const facts = factsOf(e, lan(wifi));
    expect(facts.filter((f) => f.wrong).map((f) => f.title)).toEqual([
      'Windows keeps devices out',
      'A VPN is on: GlobalProtect',
    ]);
    expect(facts[0]?.fix?.label).toBe('Let devices in');
    const text = facts.map((f) => `${f.title} ${f.detail}`).join('\n');
    expect(text).toContain('192.168.1.9, port 7575');
    expect(text).toContain('Wi-Fi "Office", 192.168.1.9. 1 more inside this computer');
  });
  it('tells how known devices got here the last time', () => {
    const d = {
      id: 'a',
      name: 'iPad',
      os: 'iPadOS',
      browser: 'Safari',
      seen: Date.now() - 3 * 86_400_000,
      path: 'relay',
    };
    const e = make({}, { data: { devices: [d] } } as never);
    expect(factsOf(e, lan(wifi)).find((f) => f.title.startsWith('iPad'))?.detail).toBe(
      'Last here 3 days ago, compatible connection.',
    );
  });
  it('says what encodes the picture only when that is known, and leaves advice to the note of the device', () => {
    const encoder = (sendStats: object) => {
      const e = make({}, { sessions: session('live', START, { sendStats }) });
      return factsOf(e, lan(wifi)).find((f) => f.title === 'Video encoder')?.detail;
    };
    expect(encoder({ codec: 'video/h264', hardware: true, limit: 'none' })).toBe('H264 from the graphics chip.');
    expect(encoder({ codec: 'video/h264', hardware: false, limit: 'cpu' })).toBe('H264 from the processor.');
    expect(encoder({ codec: 'video/h264', limit: 'none' })).toBe('H264.');
  });
  it('is about the address that was chosen', () => {
    const e = make({ adapters: [wifi, { ...cable, gate: 'closed' }] });
    const about = (a: Address | undefined) => factsOf(e, a).map((f) => f.title);
    expect(about(lan(cable))).toContain('Devices find this computer at 10.1.1.5, port 7575');
    expect(about(lan(cable))[0]).toBe('Windows does not let devices in yet');
    expect(about(lan(wifi))).toContain('Devices find this computer at 192.168.1.9, port 7575');
    // With a cable chosen, the network is still worth knowing about.
    const usb: Address = { relay: 'lan', url: 'http://localhost:7575/', label: 'Android on USB' };
    expect(about(usb)).toEqual(about(lan(wifi)));
  });
  it('says so when there is no network at all', () => {
    expect(factsOf(make({ adapters: [] }), undefined)[0]).toMatchObject({
      title: 'This computer is not on a network',
      wrong: true,
    });
  });
});
