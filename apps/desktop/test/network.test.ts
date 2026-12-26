import type { NetworkInterfaceInfo } from 'node:os';
import { describe, expect, it } from 'vitest';
import { allAddresses, lanAddresses, placeOf } from '../src/shell/addresses.ts';
import {
  macGate,
  macPorts,
  readNetwork,
  type WindowsNetwork,
  windowsFacts,
  windowsGate,
  windowsScript,
} from '../src/shell/network.ts';

const net = (address: string, mac = '3c:22:fb:11:22:33', netmask = '255.255.255.0') =>
  [{ address, family: 'IPv4', internal: false, netmask, mac, cidr: null }] as NetworkInterfaceInfo[];
const kinds = (...args: Parameters<typeof allAddresses>) => allAddresses(...args).map((a) => [a.ip, a.kind]);

describe('the first address offered', () => {
  it('is the real network on a Windows PC with a company VPN and virtual machines', () => {
    const interfaces = {
      // Windows names every cable-like adapter "Ethernet", also those of VPN programs.
      'Ethernet 3': net('10.20.0.7', '00:05:9a:3c:7a:00', '255.255.255.255'),
      'Ethernet 4': net('10.30.0.7', '02:50:41:00:00:01'),
      'Local Area Connection* 9': net('10.40.0.7'),
      'vEthernet (Default Switch)': net('172.28.0.1', '00:15:5d:01:02:03'),
      'VMware Network Adapter VMnet8': net('192.168.80.1', '00:50:56:c0:00:08'),
      'Ethernet 5': net('192.168.56.1', '0a:00:27:00:00:05'),
      'Ethernet 2': net('192.168.99.1'),
      Cellular: net('100.80.1.2', '00:00:00:00:00:00'),
      Ethernet: net('192.168.1.5'),
      'Wi-Fi': net('192.168.1.9'),
    };
    const about = {
      'Local Area Connection* 9': 'Fortinet SSL VPN Virtual Ethernet Adapter',
      'Ethernet 2': 'VirtualBox Host-Only Ethernet Adapter',
      Ethernet: 'Realtek PCIe GbE Family Controller',
      'Wi-Fi': 'Intel(R) Wi-Fi 6 AX201 160MHz',
    };
    expect(lanAddresses(interfaces, about).map((a) => [a.ip, a.kind, a.product])).toEqual([
      ['192.168.1.9', 'wifi', undefined],
      ['192.168.1.5', 'ethernet', undefined],
      ['10.20.0.7', 'vpn', 'Cisco Secure Client'],
      ['10.30.0.7', 'vpn', 'GlobalProtect'],
      ['10.40.0.7', 'vpn', 'FortiClient'],
    ]);
    expect(kinds(interfaces, about).filter(([, k]) => k === 'virtual' || k === 'cellular')).toHaveLength(5);
  });

  it('is still offered when Hyper-V has taken over the real adapter, or inside a virtual machine', () => {
    expect(
      kinds({
        'vEthernet (External Switch)': net('192.168.1.5', '3c:22:fb:11:22:33'),
        'vEthernet (WSL (Hyper-V firewall))': net('172.20.0.1', '00:15:5d:01:02:03'),
      }),
    ).toEqual([
      ['192.168.1.5', 'network'],
      ['172.20.0.1', 'virtual'],
    ]);
    const guest = { Ethernet: 'Microsoft Hyper-V Network Adapter' };
    expect(kinds({ Ethernet: net('192.168.1.7', '00:15:5d:01:02:03') }, guest)).toEqual([['192.168.1.7', 'ethernet']]);
    const parallels = { Ethernet: 'Parallels Ethernet Adapter' };
    expect(kinds({ Ethernet: net('10.211.55.3', '00:1c:42:01:02:03') }, parallels)[0]?.[1]).toBe('ethernet');
  });

  it('is named by what the Mac says about it', () => {
    const interfaces = {
      utun4: net('100.90.1.2', '00:00:00:00:00:00', '255.255.255.255'),
      bridge100: net('192.168.2.1'),
      bridge101: net('10.211.55.2'),
      en5: net('192.168.1.8'),
      en7: net('172.20.10.2', '3c:22:fb:11:22:33', '255.255.255.240'),
      en0: net('192.168.1.9'),
    };
    const about = macPorts(
      '\nHardware Port: USB 10/100/1000 LAN\nDevice: en5\nEthernet Address: a\n\nHardware Port: iPhone USB\nDevice: en7\nEthernet Address: b\n\nHardware Port: Wi-Fi\nDevice: en0\nEthernet Address: c\n\nVLAN Configurations\n===================\n',
    );
    expect(about).toEqual({ en5: 'USB 10/100/1000 LAN', en7: 'iPhone USB', en0: 'Wi-Fi' });
    expect(allAddresses(interfaces, about).map((a) => a.label)).toEqual([
      ...['Wi-Fi', 'Ethernet', 'USB cable', 'Hotspot of this computer', 'VPN', 'Inside this computer'],
    ]);
  });

  it('knows the names Linux uses', () => {
    expect(
      kinds({
        wg0: net('10.8.0.2', '00:00:00:00:00:00', '255.255.255.255'),
        tailscale0: net('100.101.1.2', '00:00:00:00:00:00', '255.255.255.255'),
        wwp0s20f0u6: net('10.99.1.2', '00:00:00:00:00:00'),
        docker0: net('172.17.0.1', '02:42:ac:11:00:01'),
        'br-1a2b': net('172.18.0.1', '02:42:ac:12:00:01'),
        enp0s31f6: net('192.168.1.5'),
        wlp2s0: net('192.168.1.9'),
      }).map(([, k]) => k),
    ).toEqual(['wifi', 'ethernet', 'vpn', 'vpn', 'cellular', 'virtual', 'virtual']);
  });

  it('leaves out Wi-Fi without a connection, and keeps a cable between two computers', () => {
    expect(kinds({ 'Wi-Fi': net('169.254.3.4'), Ethernet: net('169.254.5.6') })).toEqual([['169.254.5.6', 'cable']]);
  });

  it('is where a device came in the last time, but only on the same network', () => {
    const at = (wifi: string, cable: string) => ({ 'Wi-Fi': net(wifi), Ethernet: net(cable), utun1: net('10.8.0.2') });
    const cable = placeOf({ name: 'Ethernet', ip: '192.168.1.5' });
    const vpn = placeOf({ name: 'utun1', ip: '10.8.0.2' });
    const first = (i: ReturnType<typeof at>, proven: string[]) => lanAddresses(i, {}, proven)[0]?.label;
    expect(first(at('192.168.7.9', '192.168.1.5'), [])).toBe('Wi-Fi');
    expect(first(at('192.168.7.9', '192.168.1.44'), [cable, vpn])).toBe('Ethernet');
    expect(first(at('192.168.7.9', '10.1.1.5'), [cable])).toBe('Wi-Fi');
    const wifi = placeOf({ name: 'Wi-Fi', ip: '192.168.7.9' });
    expect(first(at('192.168.7.9', '192.168.1.5'), [cable, wifi])).toBe('Wi-Fi');
    expect(first(at('192.168.7.9', '192.168.1.5'), [wifi, cable])).toBe('Ethernet');
    // Our guess about an adapter was wrong if a device came in through it.
    const odd = { docker0: net('172.17.0.1'), Ethernet: net('192.168.1.5') };
    const guess = (proven: string[]) => lanAddresses(odd, {}, proven).map((a) => a.ip);
    expect(guess([])).toEqual(['192.168.1.5']);
    expect(guess([placeOf({ name: 'docker0', ip: '172.17.0.1' })])).toEqual(['192.168.1.5', '172.17.0.1']);
  });
});

describe('the Windows firewall', () => {
  const exe = 'C:\\Program Files\\Xrra Display\\Xrra Display.exe';
  const rule = (action: string, o = '') =>
    `v2.31|Action=${action}|Active=TRUE|Dir=In|Protocol=6|${o}App=${exe.toLowerCase()}|Name=Xrra Display|`;
  const pc = (local: string[], company: Partial<WindowsNetwork['company']> = {}, on = {}): WindowsNetwork => ({
    adapters: [],
    networks: [],
    local: { rules: local, profiles: { public: { EnableFirewall: 1, DoNotAllowExceptions: 0, ...on } } },
    company: { rules: [], profiles: {}, ...company },
  });
  const gate = (w: WindowsNetwork, category: 'public' | 'private' | 'domain' = 'public') =>
    windowsGate(w, category, exe, 7575);

  it('is open for the rule our setup makes, on every network', () => {
    const w = pc([rule('Allow', 'RA4=LocalSubnet|RA6=LocalSubnet|')]);
    expect([gate(w), gate(w, 'private'), gate(w, 'domain')]).toEqual(['open', 'open', 'open']);
  });
  it('tells a rule for private networks from none at all', () => {
    const w = pc([rule('Allow', 'Profile=Domain|Profile=Private|')]);
    expect([gate(w), gate(w, 'private'), gate(w, 'domain')]).toEqual(['public', 'open', 'open']);
    expect(gate(pc([]))).toBe('closed');
  });
  it('is blocked after someone pressed Cancel, whatever else is allowed', () => {
    const w = pc([rule('Allow'), rule('Block', 'Profile=Public|')]);
    expect([gate(w), gate(w, 'private')]).toEqual(['blocked', 'open']);
  });
  it('ignores rules that are off, for others, outgoing, or for other traffic', () => {
    const none = [
      rule('Allow').replace('Active=TRUE', 'Active=FALSE'),
      rule('Allow').replace('Dir=In', 'Dir=Out'),
      rule('Allow').replace('Protocol=6', 'Protocol=17'),
      rule('Allow').replace('display.exe', 'other.exe'),
      rule('Allow', 'LPort=80|'),
      rule('Allow', 'RA4=10.1.2.3/255.255.255.255|'),
      'v2.31|Action=Allow|Active=TRUE|Dir=In|Protocol=6|Svc=lanmanserver|Name=x|',
    ];
    expect(gate(pc(none))).toBe('closed');
    expect(gate(pc(['v2.31|Action=Allow|Active=TRUE|Dir=In|Protocol=6|LPort2_10=7000-8000|Name=x|']))).toBe('open');
  });
  it('knows when only the company decides', () => {
    const alone = { profiles: { public: { AllowLocalPolicyMerge: 0 } } };
    expect(gate(pc([rule('Allow')], alone))).toBe('policy');
    expect(gate(pc([], { ...alone, rules: [rule('Allow')] }))).toBe('open');
    expect(gate(pc([rule('Allow')], { rules: [rule('Block')] }))).toBe('blocked');
  });
  it('respects the switches for all of it', () => {
    expect(gate(pc([], {}, { EnableFirewall: 0 }))).toBe('open');
    expect(gate(pc([rule('Allow')], {}, { DoNotAllowExceptions: 1 }))).toBe('shut');
    expect(gate(pc([], { profiles: { public: { EnableFirewall: 1 } } }, { EnableFirewall: 0 }))).toBe('closed');
  });
  it('says nothing when Windows did not answer', () => {
    expect(windowsFacts('', exe, 7575).gate('Wi-Fi')).toBeUndefined();
    const empty = {
      adapters: [],
      networks: [],
      local: { rules: [], profiles: {} },
      company: { rules: [], profiles: {} },
    };
    expect(windowsFacts(JSON.stringify(empty), exe, 7575).gate('Wi-Fi')).toBeUndefined();
  });
  it('does not speak for a firewall of another maker, unless that one is off', () => {
    const w = pc([]);
    const at = (state: number) => {
      const f = windowsFacts(JSON.stringify({ ...w, guards: [{ name: 'Norton 360', state }] }), exe, 7575);
      return [f.guard, f.gate('Wi-Fi')];
    };
    expect(at(0x041000)).toEqual(['Norton 360', undefined]);
    expect(at(0x040000)).toEqual([undefined, 'closed']);
  });
  it('is asked in words that survive a command line', () => {
    const script = windowsScript("Philippa's [new] Display.exe");
    expect(script).not.toMatch(/["\n]/);
    expect(script).toContain("Philippa''s ?new? Display.exe");
  });
  it.runIf(process.platform === 'win32')('answers on a real one', { timeout: 30_000 }, async () => {
    const f = await readNetwork(process.execPath, 7575);
    expect(Object.keys(f.about)).not.toEqual([]);
    expect(f.guard ?? f.gate('any')).toBeTruthy();
  });
  it('joins each adapter with its network', () => {
    const f = windowsFacts(
      JSON.stringify({
        ...pc([rule('Allow', 'Profile=Private|')]),
        adapters: [{ name: 'Wi-Fi', about: 'Intel(R) Wi-Fi 6' }],
        networks: [
          { adapter: 'Wi-Fi', name: 'Office', category: 'Private' },
          { adapter: 'Ethernet', name: 'corp.example', category: 'DomainAuthenticated' },
        ],
      }),
      exe,
      7575,
    );
    expect([f.about['Wi-Fi'], f.names['Wi-Fi']]).toEqual(['Intel(R) Wi-Fi 6', 'Office']);
    expect(['Wi-Fi', 'Ethernet', 'unheard of'].map(f.gate)).toEqual(['open', 'closed', 'public']);
  });
});

describe('the firewall of a Mac', () => {
  it('understands what its tool prints', () => {
    const on = 'Firewall is enabled. (State = 1)';
    const some = 'Block all DISABLED!';
    expect(macGate('Firewall is disabled. (State = 0)', some, '')).toBe('open');
    expect(macGate('Firewall is enabled. (State = 2)', some, '')).toBe('shut');
    expect(macGate(on, 'Firewall has block all state set to enabled.', '')).toBe('shut');
    expect(macGate(on, some, 'Incoming connection to the application is blocked')).toBe('blocked');
    expect(macGate(on, some, 'Incoming connection to the application is permitted')).toBe('open');
    expect(macGate(on, some, 'The application is not part of the firewall')).toBeUndefined();
    expect(macGate('', '', '')).toBeUndefined();
  });
});
