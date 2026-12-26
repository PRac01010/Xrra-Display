import { networkInterfaces } from 'node:os';

export type AdapterKind = 'wifi' | 'ethernet' | 'network' | 'usb' | 'shared' | 'cable' | 'vpn' | 'cellular' | 'virtual';

export interface LanAddress {
  ip: string;
  /** In words, and different for every address. */
  label: string;
  kind: AdapterKind;
  /** The system's name for the adapter. */
  name: string;
  /** The program behind a VPN, when we know it. */
  product?: string;
}

/** What the system says about each adapter, by its name: "Intel(R) Wi-Fi 6 AX201", "iPhone USB". */
export type Descriptions = Readonly<Record<string, string>>;

/** Most likely to be on the same network as a tablet first. */
const RANK: Record<AdapterKind, number> = {
  ...{ wifi: 0, ethernet: 1, network: 2, usb: 3, shared: 4, cable: 5 },
  ...{ vpn: 6, cellular: 7, virtual: 8 },
};
const LABEL: Record<AdapterKind, string> = {
  wifi: 'Wi-Fi',
  ethernet: 'Ethernet',
  network: 'Network',
  usb: 'USB cable',
  shared: 'Hotspot of this computer',
  cable: 'Direct cable',
  vpn: 'VPN',
  cellular: 'Mobile data',
  virtual: 'Inside this computer',
};

/** Networks that only exist inside this computer. A Hyper-V switch can also be the real network, so those are named. */
const INTERNAL =
  /^(docker|br-|veth(?!ernet)|virbr|vmnet|vnic|vboxnet|lxc|podman|bridge1\d\d)|vEthernet \((WSL|Default Switch|Docker|nat\b|.*internal)|VMware (Network|Virtual)|VirtualBox|Parallels (Shared|Host)|Docker|\bWSL|Hyper-V Virtual Switch/i;
const INTERNAL_MAC = /^0a:00:27:/i;

const VPNS: ReadonlyArray<readonly [name: RegExp, mac: RegExp | null, product: string]> = [
  [/anyconnect|cisco secure client/i, /^00:05:9a:3c:/i, 'Cisco Secure Client'],
  [/globalprotect|pangp/i, /^02:50:41:/i, 'GlobalProtect'],
  [/forti(net|client|ssl)/i, /^00:09:0f:/i, 'FortiClient'],
  [/pulse secure|juniper networks|ivanti/i, /^02:05:85:/i, 'Ivanti Secure Access'],
  [/check ?point/i, null, 'Check Point'],
  [/sonicwall|netextender/i, null, 'SonicWall'],
  [/zscaler/i, null, 'Zscaler'],
  [/netskope/i, null, 'Netskope'],
  [/cloudflare/i, null, 'Cloudflare WARP'],
  [/tailscale/i, null, 'Tailscale'],
  [/zerotier|^zt/i, null, 'ZeroTier'],
  [/nordlynx|nordvpn/i, null, 'NordVPN'],
  [/openvpn|tap-(windows|win32)/i, /^00:ff:/i, 'OpenVPN'],
  [/wireguard|wintun|^wg\d/i, null, 'WireGuard'],
];
const NO_MAC = '00:00:00:00:00:00';

interface Found {
  kind: AdapterKind;
  product?: string;
}

function identify(name: string, a: { address: string; mac: string; netmask: string }, about: string): Found | null {
  const { address: ip, mac, netmask } = a;
  const text = `${name} ${about}`;
  if (INTERNAL.test(text) || INTERNAL_MAC.test(mac)) {
    // The Mac's own Internet Sharing looks like the network of a virtual machine, except for its address.
    return { kind: /^bridge1/.test(name) && ip.startsWith('192.168.2.') ? 'shared' : 'virtual' };
  }
  const known = VPNS.find(([n, m]) => n.test(name) || n.test(about) || m?.test(mac));
  if (known) return { kind: 'vpn', product: known[2] };
  const wifi = /wi-?fi|wireless (lan|network|adapter)|802\.11|^wl/i.test(text);
  if (!wifi && /cellular|mobile broadband|wwan|\blte\b|^wwp|^rmnet/i.test(text)) return { kind: 'cellular' };
  const second = Number(ip.split('.')[1]);
  // Tunnels have no hardware address, and often a network of a single address.
  if (
    /vpn|^utun|^tun|^tap|^ppp|^ipsec/i.test(text) ||
    mac === NO_MAC ||
    netmask === '255.255.255.255' ||
    (!wifi && ip.startsWith('100.') && second >= 64 && second < 128)
  )
    return { kind: 'vpn' };
  // Where the hotspot of Windows always lives.
  if (ip === '192.168.137.1') return { kind: 'shared' };
  // An address the computer made up for want of a better one. On Wi-Fi that means there is no connection yet.
  if (ip.startsWith('169.254.')) return wifi || /bluetooth/i.test(text) ? null : { kind: 'cable' };
  if (wifi) return { kind: 'wifi' };
  if (/rndis|remote ndis|iphone|ipad|apple mobile device/i.test(text) || /^usb\d/.test(name)) return { kind: 'usb' };
  // The real network through a switch of Hyper-V, or one between virtual machines. Not certain enough to go first.
  if (/^vEthernet/i.test(name)) return { kind: 'network' };
  if (/ethernet|\blan\b|gbe|^eth|^en[opsx]\S*\d/i.test(text)) return { kind: 'ethernet' };
  return { kind: 'network' };
}

/** Names an adapter together with the network it is on, because the same adapter meets other networks elsewhere. */
export const placeOf = (a: { name: string; ip: string }): string =>
  `${a.name} ${a.ip.split('.').slice(0, 3).join('.')}`;

/** Every address of this computer that is not loopback, the most useful one first. */
export function allAddresses(
  interfaces = networkInterfaces(),
  about: Descriptions = {},
  /** Places where a device has reached this computer before, the latest one last. */
  proven: readonly string[] = [],
): LanAddress[] {
  const found: Array<LanAddress & { rank: number }> = [];
  for (const [name, list] of Object.entries(interfaces))
    for (const a of list ?? []) {
      if (a.internal || a.family !== 'IPv4') continue;
      const is = identify(name, a, about[name] ?? '');
      if (!is) continue;
      // A VPN stays last: what came in through it was hardly on the Wi-Fi next to this computer.
      const worked = RANK[is.kind] < RANK.vpn ? proven.indexOf(placeOf({ name, ip: a.address })) : -1;
      const rank = worked < 0 ? RANK[is.kind] : -1 - worked;
      found.push({ ip: a.address, label: LABEL[is.kind], name, ...is, rank });
    }
  found.sort((a, b) => a.rank - b.rank);
  return found.map(({ rank: _, ...a }) => ({
    ...a,
    label: found.filter((o) => o.label === a.label).length > 1 ? `${a.label} (${a.ip})` : a.label,
  }));
}

/** Addresses a device could use, the most likely one first. That one did counts more than what we make of the name. */
export function lanAddresses(...args: Parameters<typeof allAddresses>): LanAddress[] {
  return allAddresses(...args).filter(
    (a) => (a.kind !== 'virtual' && a.kind !== 'cellular') || args[2]?.includes(placeOf(a)),
  );
}

const MAX_PLACES = 20;

/** Remembers where new devices came in, which decides the order of the addresses from the next time on. */
export class Places {
  /** Stays as it is while a code is on screen. Otherwise the code could change under the camera. */
  order: readonly string[];

  constructor(
    private known: readonly string[],
    private readonly save: (known: string[]) => void,
  ) {
    this.order = known;
  }

  has(a: LanAddress): boolean {
    return this.known.includes(placeOf(a));
  }
  learn(a: LanAddress): void {
    const place = placeOf(a);
    if (this.known.at(-1) === place) return;
    const known = [...this.known.filter((p) => p !== place), place].slice(-MAX_PLACES);
    this.known = known;
    this.save(known);
  }
  /** The code is gone. */
  settle(): void {
    this.order = this.known;
  }
}

/** Tells whether the addresses are others than at the last call. Having none is a state like any other. */
export function addressWatch(read = () => allAddresses().map((a) => a.ip)): () => boolean {
  const now = (): string => read().sort().join();
  let before = now();
  return () => {
    const last = before;
    before = now();
    return before !== last;
  };
}

/** A few networks, and a few addresses on each. */
const MAX_KEPT = 10;

/** The latest addresses of this computer, with those of today last. */
export const withEarlier = (earlier: readonly string[], now: readonly string[]): string[] =>
  [...earlier.filter((ip) => !now.includes(ip)), ...now].slice(-MAX_KEPT);
