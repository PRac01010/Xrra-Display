import { networkInterfaces } from 'node:os';

export interface LanAddress {
  ip: string;
  label: string;
}

/** Networks that only exist inside this computer. Devices cannot reach them. */
const INTERNAL =
  /^(docker|br-|veth|virbr|vmnet|vboxnet|lxc|podman|bridge1\d\d|vEthernet|VMware|VirtualBox|Hyper-V|WSL)/i;

const kindOf = (name: string, ip: string): [label: string, rank: number] => {
  if (ip.startsWith('169.254.')) return ['Direct cable', 4];
  const second = Number(ip.split('.')[1]);
  if (
    /tailscale|^utun|^tun|^tap|wireguard|^wg|zerotier|vpn/i.test(name) ||
    (ip.startsWith('100.') && second >= 64 && second < 128)
  )
    return ['VPN', 5];
  if (/wi-?fi|wireless|^wl/i.test(name)) return ['Wi-Fi', 0];
  if (/usb|rndis|iphone|ipad/i.test(name)) return ['USB cable', 2];
  if (/ethernet|^eth|^en[ops]/i.test(name)) return ['Ethernet', 1];
  return ['Network', 3];
};

/** Addresses a device could use, the most likely one first. */
export function lanAddresses(interfaces = networkInterfaces()): LanAddress[] {
  const found: Array<LanAddress & { rank: number }> = [];
  for (const [name, list] of Object.entries(interfaces)) {
    if (INTERNAL.test(name)) continue;
    for (const a of list ?? []) {
      if (a.internal || a.family !== 'IPv4') continue;
      const [label, rank] = kindOf(name, a.address);
      found.push({ ip: a.address, label, rank });
    }
  }
  found.sort((a, b) => a.rank - b.rank);
  return found.map(({ ip, label }) => ({
    ip,
    label: found.filter((o) => o.label === label).length > 1 ? `${label} (${ip})` : label,
  }));
}

/** A few networks, and a few addresses on each. */
const MAX_KEPT = 10;

/** The latest addresses of this computer, with those of today last. */
export const withEarlier = (earlier: readonly string[], now: readonly string[]): string[] =>
  [...earlier.filter((ip) => !now.includes(ip)), ...now].slice(-MAX_KEPT);
