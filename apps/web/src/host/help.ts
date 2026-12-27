import type { HostEngine } from './engine.ts';
import type { SendStats } from './link.ts';
import type { Adapter, Address, Gate, NetworkInfo } from './platform.ts';
import type { DeviceSession } from './session.ts';

/** How far the latest device has come since the code went up. */
export interface Stage {
  is:
    | 'waiting'
    /** It loaded the page, but the page has not called back. */
    | 'opened'
    | 'old'
    | 'connected'
    | 'removed'
    | 'version'
    | 'denied'
    | 'unanswered'
    /** Let in, without a picture so far. */
    | 'paired'
    | 'paused'
    | 'live'
    /** It called back, and is gone before it was let in. */
    | 'left'
    /** Someone was here and is done. */
    | 'next';
  since: number;
  session?: DeviceSession;
}

/** Something that may be in the way, with what to do about it. */
export interface Cause {
  title: string;
  detail: string;
  fix?: { id: string; label: string };
}

type Progress = Pick<HostEngine, 'pairingSince' | 'arrived' | 'refusal' | 'callers' | 'sessions'> & {
  platform: Pick<HostEngine['platform'], 'os' | 'network' | 'problems' | 'addresses'>;
};

const REFUSED = {
  'unknown-device': 'removed',
  version: 'version',
  denied: 'denied',
  unanswered: 'unanswered',
} as const;

export function stageOf(e: Progress): Stage {
  const start = e.pairingSince;
  const all: Stage[] = [{ is: 'waiting', since: start }];
  if (e.arrived >= start) all.push({ is: 'next', since: e.arrived });
  // Pages on the local network. Those that called back are among the callers for as long as they stay.
  for (const v of e.platform.network?.visits ?? [])
    if (v.at >= start) all.push({ is: v.old ? 'old' : v.calledBack ? 'left' : 'opened', since: v.at });
  for (const since of e.callers) if (since >= start) all.push({ is: 'connected', since });
  const why = e.refusal && REFUSED[e.refusal.why as keyof typeof REFUSED];
  if (e.refusal && why && e.refusal.at >= start) all.push({ is: why, since: e.refusal.at });
  for (const session of e.sessions.values()) {
    const { seen: since } = session.device;
    if (since < start || session.phase === 'away') continue;
    const { phase } = session;
    all.push({ is: phase === 'live' || phase === 'paused' ? phase : 'paired', since, session });
  }
  // The newest event counts, and of two at the same moment the one further along.
  return all.reduce((a, b) => (b.since >= a.since ? b : a));
}

/** How long each stage may take before something is probably wrong. Finding the camera takes a while. */
export const PATIENCE: Partial<Record<Stage['is'], number>> = {
  ...{ waiting: 30_000, opened: 8000, left: 8000, connected: 8000, paired: 10_000 },
};

export function lineFor(stage: Stage, late: boolean, address?: Address): string {
  const name = stage.session?.device.name ?? 'The device';
  const note = stage.session?.note;
  switch (stage.is) {
    case 'waiting':
      // Only the app's own server knows who opens the page.
      return address?.relay === 'web' ? 'No device has connected yet.' : 'No device has opened the page yet.';
    case 'opened':
      return late ? 'A device opened the page but did not connect.' : 'A device opened the page and is connecting.';
    case 'left':
      return late ? 'A device opened the page and closed it again.' : 'A device opened the page and is connecting.';
    case 'old':
      return 'A device opened the page, but its browser is too old.';
    case 'connected':
      return late ? 'A device connected but did not pair.' : 'A device connected and is pairing.';
    case 'removed':
      return 'A device you removed earlier wants to come back.';
    case 'version':
      return 'A device has a page from another version open.';
    case 'denied':
      return 'You turned a device away. The code is ready for another one.';
    case 'unanswered':
      return 'Nobody pressed Allow in time. Press Ask again on the device.';
    case 'paired':
      if (note) return `${name} is paired. ${note}`;
      return late ? `${name} is paired but shows no picture.` : `${name} is paired. Its picture is on the way.`;
    case 'paused':
      return `${name} is connected, but its page is in the background. Open it there to see the picture.`;
    case 'live':
      return `${name} shows a picture. The code is ready for the next device.`;
    case 'next':
      return 'The code is ready for the next device.';
  }
}

/** These connect devices to each other and leave the local network alone. */
const HARMLESS = /tailscale|zerotier/i;
const GUEST = /guest|visitor|g(ä|ae)ste|invit|hu[ée]sped/i;

export const adapterFor = (network: NetworkInfo | undefined, address: Address | undefined): Adapter | undefined =>
  network?.adapters.find((a) => address?.url.includes(`//${a.ip}:`));

export const vpnOf = (network: NetworkInfo | undefined): Adapter | undefined =>
  network?.adapters.find((a) => a.kind === 'vpn' && !HARMLESS.test(a.product ?? ''));

const FIREWALL = { id: 'firewall', label: 'Open firewall settings' };
/** Changes the firewall itself, so only for what a rule for this app can solve. */
const LET_IN = { id: 'let-in', label: 'Let devices in' };

export function firewallCause(os: string, gate: Gate | undefined, network: NetworkInfo): Cause | null {
  if (!gate || gate === 'open') return null;
  const { port, canOpen } = network;
  if (os === 'linux')
    return {
      title: 'The firewall of this computer may keep devices out',
      detail: `It is on. To let devices in, run: sudo ufw allow ${port}/tcp`,
    };
  if (os === 'mac')
    return {
      title: "This Mac's firewall keeps devices out",
      detail:
        gate === 'shut'
          ? 'Press Options there and turn off "Block all incoming connections".'
          : 'Press Options there and let Xrra Display accept incoming connections.',
      fix: FIREWALL,
    };
  if (gate === 'policy')
    return {
      title: "Your company's firewall keeps devices out",
      detail: `Changes made on this computer do not count. Ask the IT department to let Xrra Display accept connections on TCP port ${port}.`,
    };
  if (gate === 'shut')
    return {
      title: 'Windows refuses everything that comes in',
      detail: 'Open this network in the firewall settings and turn off "Blocks all incoming connections".',
      fix: FIREWALL,
    };
  const title = {
    closed: 'Windows does not let devices in yet',
    blocked: 'Windows keeps devices out',
    public: 'Windows does not let devices in on this network',
  }[gate];
  if (canOpen)
    return {
      title,
      detail: "Its firewall has to let Xrra Display through. Windows asks for an administrator's approval.",
      fix: LET_IN,
    };
  if (gate === 'public')
    return {
      title,
      detail: 'It treats the network as public. If you trust the network, set it to private.',
      fix: { id: 'network', label: 'Open network settings' },
    };
  return { title, detail: 'Choose "Allow an app through firewall" there and tick Xrra Display.', fix: FIREWALL };
}

function guardCause({ guard, port, canOpen }: NetworkInfo): Cause {
  if (guard)
    return {
      title: `${guard} may keep devices out`,
      detail: `It is the firewall here. It has to let Xrra Display accept connections on TCP port ${port}. Your IT department may have to do that.`,
    };
  return {
    title: 'The firewall may keep devices out',
    detail: 'Xrra Display could not check it. It has to be allowed there.',
    fix: canOpen ? LET_IN : FIREWALL,
  };
}

function whereCause(a: Adapter | undefined): Cause {
  const { kind = 'network', network = '' } = a ?? {};
  if (GUEST.test(network))
    return {
      title: `"${network}" looks like a guest network`,
      detail: 'Those keep devices apart. Use another Wi-Fi, or turn on the hotspot of a phone and connect both to it.',
    };
  if (kind === 'vpn')
    return {
      title: 'This address belongs to a VPN',
      detail: 'Only devices on the same VPN can open it. Connect this computer to Wi-Fi or a cable.',
    };
  if (kind === 'shared')
    return { title: 'Is the device on the hotspot of this computer?', detail: 'This address only works from there.' };
  if (kind === 'cable')
    return {
      title: 'This computer has no proper network yet',
      detail: 'Its cable leads to no router. Connect this computer to the Wi-Fi the device uses.',
    };
  if (kind === 'ethernet')
    return {
      title: 'Is the device on the same network?',
      detail:
        'This computer is on a cable. In many offices the Wi-Fi is kept apart from it. Then connect this computer to the Wi-Fi the device uses.',
    };
  if (kind === 'wifi')
    return {
      title: 'Is the device on the same Wi-Fi?',
      detail: network
        ? `This computer is on "${network}". A guest network or mobile data does not work.`
        : 'It has to use the Wi-Fi this computer is on. A guest network or mobile data does not work.',
    };
  return {
    title: 'Is the device on the same network?',
    detail: 'It has to use the network this computer is on. A guest network or mobile data does not work.',
  };
}

export const VPN_ADVICE =
  'Company VPNs often cut a computer off from the network around it. Disconnect it and scan again. If that helps, ask the IT department to allow local network access.';

const RELOAD = 'Reload the page on the device';
const MOST = 3;

/** The most likely causes first, taken from what is known about this computer. Empty while all is well. */
export function causesFor(e: Progress, stage: Stage, late: boolean, address: Address | undefined): Cause[] {
  const { os, network, problems, addresses } = e.platform;
  switch (stage.is) {
    case 'old':
      return [{ title: 'Use a newer browser there', detail: 'It takes iOS 12, or a Chrome from 2018, or later.' }];
    case 'removed':
      return [{ title: 'Press Start over on the device', detail: 'Then scan the code again.' }];
    case 'version':
      return [{ title: RELOAD, detail: 'That brings it up to date.' }];
    case 'opened':
      if (!late) return [];
      return [
        { title: RELOAD, detail: 'It got through once, so the network works.' },
        {
          title: 'Is a VPN or an ad blocker on there?',
          detail: 'Some let the page through and block the connection behind it. Turn it off and reload.',
        },
      ];
    case 'left':
      return late ? [{ title: 'Scan the code again', detail: 'Then keep the page open.' }] : [];
    case 'connected':
      return late ? [{ title: RELOAD, detail: 'If that does not help, scan the code again.' }] : [];
    case 'paired': {
      const blocking = problems.find((p) => p.level === 'blocking');
      if (blocking) return [{ title: blocking.title, detail: 'The top of this window says what to do.' }];
      if (!late) return [];
      // Its note is part of the line above, and says what to do.
      if (stage.session?.note) return [];
      return [{ title: RELOAD, detail: 'Keep it open in front. Pictures stop while it is in the background.' }];
    }
    case 'waiting': {
      if (address?.relay === 'web')
        return late ? [{ title: 'Is the device online?', detail: 'It opens this page over the internet.' }] : [];
      if (!network || !address) return [];
      if (address.url.startsWith('http://localhost'))
        return late
          ? [
              {
                title: 'Is it the device on the cable?',
                detail: 'No other can open this address. For others, pick a network under "Connect through".',
              },
            ]
          : [];
      const at = adapterFor(network, address);
      const list: Array<Cause | null> = [];
      if (at?.answers === false)
        list.push({
          title: 'Xrra Display cannot open its own page',
          detail: 'Security software on this computer may be in the way. Close Xrra Display and start it again.',
        });
      const firewall = at ? firewallCause(os, at.gate, network) : null;
      if (at?.proven) list.push(whereCause(at), firewall);
      else list.push(firewall);
      // These are facts, and scanning would be in vain. Everything else can wait until it looks like trouble.
      if (!late) return at?.proven || os === 'linux' ? [] : list.filter((c) => c !== null);
      if (network.usb)
        list.push({
          title: 'An Android device is on a USB cable',
          detail: 'The cable works without any Wi-Fi.',
          fix: { id: 'usb', label: 'Use the cable' },
        });
      const vpn = vpnOf(network);
      if (vpn && vpn !== at)
        list.push({ title: vpn.product ? `A VPN is on: ${vpn.product}` : 'A VPN is on', detail: VPN_ADVICE });
      if (!at?.proven) list.push(whereCause(at));
      if (os === 'windows' && at && !at.gate) list.push(guardCause(network));
      if (addresses.filter((a) => a.relay === 'lan').length > 1)
        list.push({
          title: 'This computer is on more than one network',
          detail: 'Try another one under "Connect through".',
        });
      list.push({
        title: 'Still nothing?',
        detail:
          'Some offices and hotels keep all devices apart. Turn on the hotspot of a phone, connect this computer and the device to it, and scan again.',
      });
      return list.filter((c) => c !== null).slice(0, MOST);
    }
    default:
      return [];
  }
}

export function ago(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 2) return 'just now';
  const f = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  if (minutes < 60) return f.format(-minutes, 'minute');
  if (minutes < 60 * 24) return f.format(-Math.round(minutes / 60), 'hour');
  return f.format(-Math.round(minutes / 60 / 24), 'day');
}

/** The end of a sentence about the encoder. Empty when the browser does not say. */
export const madeBy = ({ hardware }: SendStats): string =>
  hardware === undefined ? '' : ` from the ${hardware ? 'graphics chip' : 'processor'}`;

/** What only this window knows, for the report. Without names, which people may have chosen. */
export function seenHere(e: HostEngine): Record<string, unknown> {
  return {
    ...(e.pairing && { pairing: stageOf(e).is }),
    devices: e.data.devices.map((d) => {
      const s = e.sessions.get(d.id);
      const { kind, os, browser, path } = d;
      return {
        ...{ kind, os, browser, path, seen: ago(d.seen), link: d.prefs.link },
        ...(s && { phase: s.phase, note: s.note, now: s.path, got: s.deviceStats, sent: s.sendStats }),
        ...(s?.screen && { display: s.screen.displayId, mode: s.screen.mode }),
      };
    }),
  };
}
