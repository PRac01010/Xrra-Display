import type { HostState } from '../../../web/src/host/bridge.ts';

/** Enough of an address to see which ones belong together. */
const part = (ip: string): string => (ip.includes(':') ? 'IPv6' : ip.replace(/\.\d+$/, '.x'));

/** What helps to find out what is wrong, without keys, full addresses, and names that people or companies chose. */
export function reportOf(state: HostState, app: Record<string, unknown>, seen: Record<string, unknown>): string {
  const { name: _, addresses, relays, displays, network, settings, ...rest } = state;
  return JSON.stringify(
    {
      ...app,
      // A device's own monitor carries the name of the device.
      displays: displays.map(({ name: _, ...d }) => d),
      offered: addresses.map((a) => a.label.replace(/ \(.*\)$/, '')),
      network: {
        ...network,
        adapters: network.adapters.map(({ ip, label: _l, network: _on, name, ...a }) => ({
          ip: part(ip),
          // A connection to a company is often called after it.
          ...(a.kind !== 'vpn' && { name }),
          ...a,
        })),
        visits: network.visits.map((v) => ({ ...v, from: part(v.from), to: part(v.to) })),
      },
      relays: relays.map((r) => r.id),
      ...seen,
      ...rest,
      settings: { ...settings, relay: settings.relay ? 'set' : '' },
    },
    null,
    2,
  );
}
