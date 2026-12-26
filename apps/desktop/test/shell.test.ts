import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { NetworkInterfaceInfo } from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lanAddresses, withEarlier } from '../src/shell/addresses.ts';
import { LanServer, localHost } from '../src/shell/lan.ts';
import { answerFor } from '../src/shell/mdns.ts';
import { JsonFile, SavedPlaces } from '../src/shell/store.ts';
import { parseDevices } from '../src/shell/usb.ts';

const net = (address: string, o: Partial<NetworkInterfaceInfo> = {}) =>
  ({ address, family: 'IPv4', internal: false, netmask: '', mac: '', cidr: null, ...o }) as NetworkInterfaceInfo;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'xrra-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('lanAddresses', () => {
  it('puts Wi-Fi first, VPNs last and leaves out what devices cannot reach', () => {
    const got = lanAddresses({
      lo: [net('127.0.0.1', { internal: true })],
      docker0: [net('172.17.0.1')],
      'vEthernet (WSL)': [net('172.20.0.1')],
      utun4: [net('10.8.0.2')],
      Ethernet: [net('192.168.1.5'), net('fe80::1', { family: 'IPv6', scopeid: 1 } as never)],
      'Wi-Fi': [net('192.168.1.9')],
    });
    expect(got).toEqual([
      { ip: '192.168.1.9', label: 'Wi-Fi' },
      { ip: '192.168.1.5', label: 'Ethernet' },
      { ip: '10.8.0.2', label: 'VPN' },
    ]);
  });
  it('tells two networks of the same kind apart', () => {
    const got = lanAddresses({ en0: [net('192.168.1.9')], en7: [net('10.0.0.2')] });
    expect(got.map((a) => a.label)).toEqual(['Network (192.168.1.9)', 'Network (10.0.0.2)']);
  });
});

describe('answerFor', () => {
  it('names the address on the network of whoever asks', () => {
    const mine = ['192.168.1.5', '10.0.0.2'];
    expect(answerFor('10.0.0.77', mine)).toEqual(['10.0.0.2']);
    expect(answerFor('172.16.0.1', mine)).toEqual(mine);
  });
});

describe('JsonFile', () => {
  const file = () => new JsonFile(join(dir, 'sub', 'a.json'), () => ({ a: 1, b: 2 }));
  it('starts from defaults and fills in what older versions did not know', () => {
    expect(file().read()).toEqual({ a: 1, b: 2 });
    file().write({ a: 5 } as never);
    expect(file().read()).toEqual({ a: 5, b: 2 });
  });
  it.runIf(process.platform !== 'win32')('is private to its owner', () => {
    file().write({ a: 1, b: 2 });
    expect(statSync(join(dir, 'sub', 'a.json')).mode & 0o777).toBe(0o600);
  });
  it('sets a damaged file aside instead of losing it', () => {
    file().write({ a: 1, b: 2 });
    const path = join(dir, 'sub', 'a.json');
    writeFileSync(path, '{"a":');
    expect(file().read()).toEqual({ a: 1, b: 2 });
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(`${path}.damaged`, 'utf8')).toBe('{"a":');
  });
});

describe('SavedPlaces', () => {
  it('survives a restart, ignores nonsense and does not grow forever', () => {
    const path = join(dir, 'places.json');
    const open = () => new SavedPlaces(new JsonFile(path, () => ({})));
    writeFileSync(path, '{"bad":{"x":"1"},"worse":null}');
    const places = open();
    expect([places.get('bad'), places.get('worse')]).toEqual([undefined, undefined]);
    for (let i = 0; i < 60; i++) places.set(`d${i}`, { x: i, y: 0 });
    expect([open().get('d9'), open().get('d10'), open().get('d59')]).toEqual([
      undefined,
      { x: 10, y: 0 },
      { x: 59, y: 0 },
    ]);
  });
});

describe('JsonFile on a disk that refuses', () => {
  it('says so instead of taking the app down', () => {
    // A folder in the place of the file cannot be replaced by a file.
    mkdirSync(join(dir, 'b.json', 'x'), { recursive: true });
    expect(new JsonFile(join(dir, 'b.json'), () => ({})).write({ a: 1 })).toBe(false);
  });
});

describe('localHost', () => {
  it('accepts names of this network and refuses public ones that could be pointed here', () => {
    const own = 'Office-PC.corp.example';
    for (const h of ['192.168.1.4:7575', '[fe80::1]:7575', 'localhost:7575', 'xrra.local', 'pc7:7575', 'office-pc.lan'])
      expect([h, localHost(h, own)]).toEqual([h, true]);
    for (const h of ['evil.example:7575', 'office-pc-evil.example', 'a.b.c', '', undefined, 'x y'])
      expect([h, localHost(h, own)]).toEqual([h, false]);
  });
});

describe('parseDevices', () => {
  it('uses only devices that accepted this computer', () => {
    const out = 'List of devices attached\nR52N\tdevice\nXYZ\tunauthorized\nemulator-5554\toffline\n\n';
    expect(parseDevices(out)).toEqual(['R52N']);
  });
});

describe('withEarlier', () => {
  it('keeps the latest addresses, and says the same again when nothing has changed', () => {
    const a = withEarlier([], ['192.168.1.20', '10.0.0.2']);
    expect(withEarlier(a, ['192.168.1.20', '10.0.0.2'])).toEqual(a);
    expect(withEarlier(a, ['192.168.1.31'])).toEqual([...a, '192.168.1.31']);
    expect(withEarlier(a, ['192.168.1.20'])).toEqual(['10.0.0.2', '192.168.1.20']);
    const many = Array.from({ length: 30 }, (_, i) => `10.0.0.${i}`).reduce((all, ip) => withEarlier(all, [ip]), a);
    expect([many.length, many.at(-1)]).toEqual([10, '10.0.0.29']);
  });
});

describe('LanServer', () => {
  it('lets in a page from an earlier address after a restart with a new one', async () => {
    const file = new JsonFile(join(dir, 'lately.json'), () => ({ port: 0, lately: [] as string[] }));
    const start = async (ip: string) => {
      const saved = file.read();
      const lately = withEarlier(saved.lately, [ip]);
      const hosts = () => [...lately, 'desk.local'];
      const lan = new LanServer({ webDir: dir, port: saved.port, key: 'k'.repeat(43), hosts, host: '127.0.0.1' });
      await lan.start();
      file.write({ port: lan.port, lately });
      return lan;
    };
    await (await start('192.168.1.20')).stop();
    const lan = await start('192.168.1.31');
    const { WebSocket } = await import('ws');
    const from = (origin: string) =>
      new Promise<boolean>((resolve) => {
        const headers = { host: `desk.local:${lan.port}` };
        const ws = new WebSocket(`ws://127.0.0.1:${lan.port}/api/ws`, { origin, headers });
        ws.on('open', () => {
          ws.close();
          resolve(true);
        });
        ws.on('error', () => resolve(false));
      });
    try {
      expect(await from(`http://192.168.1.20:${lan.port}`)).toBe(true);
      expect(await from(`http://192.168.1.99:${lan.port}`)).toBe(false);
    } finally {
      await lan.stop();
    }
  });

  it('serves the device page but not the host window, and moves on when its port is taken', async () => {
    writeFileSync(join(dir, 'index.html'), '<p>device</p>');
    writeFileSync(join(dir, 'host.html'), '<p>host</p>');
    const make = (port: number) =>
      new LanServer({ webDir: dir, port, key: 'k'.repeat(43), hosts: () => ['xrra.local'], host: '127.0.0.1' });
    const a = make(0);
    await a.start();
    const b = make(a.port);
    await b.start();
    try {
      expect(b.port).not.toBe(a.port);
      const get = (path: string) => fetch(`http://127.0.0.1:${a.port}${path}`);
      expect(await (await get('/')).text()).toContain('device');
      for (const path of ['/host', '/host.html', '/%68ost.html', '//host.html', '/./host.html', '/HOST.html']) {
        const r = await get(path);
        expect([path, r.status === 200 && (await r.text()).includes('<p>host')]).toEqual([path, false]);
      }
      const from = async (origin: string, headers = {}) => {
        const { WebSocket } = await import('ws');
        const ws = new WebSocket(`ws://127.0.0.1:${a.port}/api/ws`, { origin, headers });
        return new Promise<boolean>((resolve) => {
          ws.on('open', () => {
            ws.close();
            resolve(true);
          });
          ws.on('error', () => resolve(false));
        });
      };
      expect(await from(`http://127.0.0.1:${a.port}`)).toBe(true);
      expect(await from(`http://xrra.local:${a.port}`)).toBe(true);
      expect(await from('app://xrra')).toBe(true);
      expect(await from('http://evil.example')).toBe(false);
      expect(await from('http://evil.example', { host: 'evil.example' })).toBe(false);
    } finally {
      await Promise.all([a.stop(), b.stop()]);
    }
  });
});
