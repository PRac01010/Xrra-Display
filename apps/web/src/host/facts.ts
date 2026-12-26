import type { HostEngine } from './engine.ts';
import { adapterFor, ago, type Cause, firewallCause, VPN_ADVICE, vpnOf } from './help.ts';
import type { Adapter, Address, KnownDevice, NetworkInfo } from './platform.ts';
import type { DeviceSession } from './session.ts';

/** One line of "Check connection". */
export interface Fact extends Cause {
  wrong?: boolean;
}

const placed = (a: Adapter): string => {
  const on = a.network ? ` "${a.network}"` : '';
  return `${a.label}${on}${a.label.includes(a.ip) ? '' : `, ${a.ip}`}`;
};

function reach(a: Adapter | undefined, port: number): Fact {
  if (!a)
    return {
      title: 'This computer is not on a network',
      detail: 'Connect it to the Wi-Fi the device uses.',
      wrong: true,
    };
  const title = `Devices find this computer at ${a.ip}, port ${port}`;
  if (a.answers === undefined) return { title, detail: 'Checking whether it answers there…' };
  if (!a.answers)
    return {
      title,
      detail:
        'But it does not answer there. Security software may be in the way. Close Xrra Display and start it again.',
      wrong: true,
    };
  return {
    title,
    detail: `Xrra Display can open its own page there.${a.proven ? ' A device has come in that way before.' : ''}`,
  };
}

function firewall(os: string, network: NetworkInfo, a: Adapter): Fact {
  const cause = firewallCause(os, a.gate, network);
  if (cause) return { ...cause, wrong: !a.proven };
  if (network.guard)
    return {
      title: `${network.guard} is the firewall here`,
      detail: `It has to let Xrra Display through on TCP port ${network.port}.`,
    };
  return a.gate === 'open'
    ? {
        title: 'The firewall of this computer lets devices in',
        detail: 'One in the router or the office can still stop them.',
      }
    : {
        title: 'The firewall of this computer could not be checked',
        detail: `It has to let Xrra Display through on TCP port ${network.port}.`,
      };
}

function vpn(network: NetworkInfo, proven: boolean): Fact {
  const strict = vpnOf(network);
  if (strict)
    return {
      title: strict.product ? `A VPN is on: ${strict.product}` : 'A VPN is on',
      detail: VPN_ADVICE,
      wrong: !proven,
    };
  const mild = network.adapters.find((a) => a.kind === 'vpn');
  if (mild) return { title: `${mild.product} is on`, detail: 'It leaves the network around this computer alone.' };
  return {
    title: 'No VPN found',
    detail: 'Some hide themselves. If you use one, disconnect it for a moment and try again.',
  };
}

function networks(all: readonly Adapter[]): Fact[] {
  const real = all.filter((a) => !['vpn', 'virtual', 'cellular'].includes(a.kind));
  if (!real.length) return [];
  const inside = all.filter((a) => a.kind === 'virtual').length;
  return [
    {
      title: real.length === 1 ? 'One network' : `${real.length} networks`,
      detail: `${real.map(placed).join('. ')}.${
        inside ? ` ${inside} more inside this computer, which devices cannot reach.` : ''
      }`,
    },
  ];
}

function device(d: KnownDevice, s: DeviceSession | undefined): Fact {
  const path = d.path && (d.path === 'relay' ? 'compatible connection' : 'direct connection');
  const title = `${d.name}, ${d.browser} on ${d.os}`;
  if (!s || s.phase === 'away') return { title, detail: `Last here ${ago(d.seen)}${path ? `, ${path}` : ''}.` };
  if (s.note) return { title, detail: s.note, wrong: true };
  return { title, detail: `Connected now${path ? `, ${path}` : ''}.` };
}

function encoder(e: HostEngine): Fact {
  const s = [...e.sessions.values()].map((x) => x.sendStats).find((x) => x !== null);
  if (!s) return { title: 'Video encoder', detail: 'Known once a device shows a picture.' };
  return {
    title: 'Video encoder',
    detail: `${s.codec.replace('video/', '').toUpperCase()} from the ${s.hardware ? 'graphics chip' : 'processor'}.${
      s.limit === 'cpu' ? ' This computer is too busy for more; choose Balanced or 30.' : ''
    }`,
  };
}

/** What matters for getting a device to connect at this address, what is wrong first. */
export function factsOf(e: HostEngine, address: Address | undefined): Fact[] {
  const { os, network, addresses } = e.platform;
  if (!network) return [];
  // A cable or a web relay needs none of this. Then it is about the network a device would use otherwise.
  const at = adapterFor(network, address) ?? adapterFor(network, addresses[0]);
  const list = [
    reach(at, network.port),
    ...(at ? [firewall(os, network, at)] : []),
    vpn(network, at?.proven ?? false),
    ...networks(network.adapters),
    ...(network.usb
      ? [{ title: 'An Android device is on a USB cable', detail: 'It can connect without any network.' }]
      : []),
    ...e.data.devices.map((d) => device(d, e.sessions.get(d.id))),
    encoder(e),
  ];
  return [...list.filter((f) => f.wrong), ...list.filter((f) => !f.wrong)];
}
