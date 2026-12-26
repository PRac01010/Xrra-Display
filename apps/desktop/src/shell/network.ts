/** What the system says about its networks and its firewall. Only reads, and never needs administrator rights. */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Gate } from '../../../web/src/host/platform.ts';
import type { Descriptions } from './addresses.ts';

type Category = 'public' | 'private' | 'domain';

export interface NetworkFacts {
  about: Descriptions;
  /** Name of the network each adapter is on, where the system tells. */
  names: Readonly<Record<string, string>>;
  /** A firewall that has taken the place of the one in Windows. */
  guard?: string;
  /** What the firewall does with devices that call at this adapter. Unknown when it does not say. */
  gate(adapter: string): Gate | undefined;
}
export const NOTHING: NetworkFacts = { about: {}, names: {}, gate: () => undefined };

/** What a program prints, also when it fails halfway. */
const run = (file: string, args: string[], timeout: number): Promise<string> =>
  new Promise((resolve) => {
    // Set when started from PowerShell 7, whose modules Windows PowerShell cannot load.
    const { PSModulePath: _, ...env } = process.env;
    execFile(file, args, { env, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (_e, out) => resolve(out));
  });

// Windows

interface Store {
  /** Lines like `v2.31|Action=Allow|Active=TRUE|Dir=In|Protocol=6|Profile=Private|App=C:\…|Name=…|`. */
  rules: string[];
  profiles: Partial<Record<Category, Record<string, number>>>;
}
export interface WindowsNetwork {
  adapters: Array<{ name: string; about: string }>;
  networks: Array<{ adapter: string; name: string; category: string }>;
  /** Firewalls from other makers. Bit 12 of the state is set while one is on. */
  guards?: Array<{ name: string; state: number }>;
  /** Set by the owner of the computer, and by the company or its device management. */
  local: Store;
  company: Store;
}

const LOCAL = 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy';
const COMPANY = ['HKLM:\\SOFTWARE\\Policies\\Microsoft\\WindowsFirewall', `${LOCAL}\\Mdm`];
/** Windows itself calls private networks "standard". Policies use both names, and the newer one, read last, counts. */
const PROFILES: Record<Category, string[]> = {
  domain: ['DomainProfile'],
  private: ['StandardProfile', 'PrivateProfile'],
  public: ['PublicProfile'],
};

/**
 * Only cmdlets, which also work where a company restricts PowerShell. No double quotes, which would have to survive
 * the command line. The registry is read directly, because asking for firewall rules by program takes many seconds.
 */
export function windowsScript(program: string): string {
  const name = program.replace(/'/g, "''").replace(/[[\]*?`]/g, '?');
  const text = (v: string): string => `('' + ${v})`;
  const profiles = (roots: string[]): string =>
    Object.entries(PROFILES)
      .map(([category, keys]) => {
        const all = roots.flatMap((r) => keys.map((k) => `'${r}\\${k}'`));
        return `${category} = (Settings @(${all.join(', ')}))`;
      })
      .join('; ');
  const store = (roots: string[]): string =>
    `@{ rules = @(${roots.map((r) => `Rules '${r}\\FirewallRules'`).join('; ')}); profiles = @{ ${profiles(roots)} } }`;
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    `function Rules($key) { (Get-ItemProperty -LiteralPath $key).PSObject.Properties | Where-Object { ${[
      "$_.Value -like '*|Dir=In|*'",
      `($_.Value -like '*\\${name}|*' -or $_.Value -notlike '*|App=*')`,
    ].join(' -and ')} } | ForEach-Object { ${text('$_.Value')} } }`,
    `function Settings($keys) { $all = @{}; foreach ($key in $keys) { $p = Get-ItemProperty -LiteralPath $key; foreach ($n in 'EnableFirewall', 'DoNotAllowExceptions', 'DefaultInboundAction', 'AllowLocalPolicyMerge') { if ($p.$n -is [int]) { $all[$n] = $p.$n } } }; $all }`,
    `ConvertTo-Json -Compress -Depth 5 @{ ${[
      `adapters = @(Get-NetAdapter | ForEach-Object { @{ name = ${text('$_.Name')}; about = ${text('$_.InterfaceDescription')} } })`,
      `networks = @(Get-NetConnectionProfile | ForEach-Object { @{ adapter = ${text('$_.InterfaceAlias')}; name = ${text('$_.Name')}; category = ${text('$_.NetworkCategory')} } })`,
      `guards = @(Get-CimInstance -Namespace root/SecurityCenter2 -ClassName FirewallProduct | ForEach-Object { @{ name = ${text('$_.displayName')}; state = $_.productState } })`,
      `local = ${store([LOCAL])}`,
      `company = ${store(COMPANY)}`,
    ].join('; ')} }`,
  ].join('; ');
}

const categoryOf = (text: string): Category =>
  /domain/i.test(text) ? 'domain' : /private/i.test(text) ? 'private' : 'public';

/** Which networks an active rule for incoming calls covers, if it is about this program and this port at all. */
function reads(line: string, exe: string, port: number): { action: string; on: Set<Category> } | null {
  const fields = line.split('|').map((f) => f.split('='));
  const all = (key: string): string[] => fields.filter(([k]) => k === key).map(([, ...v]) => v.join('='));
  const one = (key: string): string | undefined => all(key)[0];
  if (one('Active') !== 'TRUE' || one('Dir') !== 'In') return null;
  // 6 is TCP. Pictures can also go over it, so it decides.
  if (!['6', undefined].includes(one('Protocol'))) return null;
  const app = one('App')?.replace(/%([^%]+)%/g, (whole, v: string) => process.env[v] ?? whole);
  if (app && app.toLowerCase() !== exe.toLowerCase()) return null;
  // Belongs to a service or a store app rather than to every program.
  if (!app && ['Svc', 'PFN', 'AppPkgId', 'LUOwn', 'RPort'].some((k) => one(k) !== undefined)) return null;
  if (!['LocalSubnet', undefined].includes(one('RA4'))) return null;
  const ports = [...all('LPort'), ...all('LPort2_10')];
  const covers = (p: string): boolean => {
    const [from, to = from] = p.split('-').map(Number);
    return port >= Number(from) && port <= Number(to);
  };
  if (ports.length && !ports.some(covers)) return null;
  const on = all('Profile').map(categoryOf);
  return { action: one('Action') ?? '', on: new Set(on.length ? on : ['public', 'private', 'domain']) };
}

/** What Windows Firewall does with a device that calls on a network of this category. */
export function windowsGate(w: WindowsNetwork, category: Category, exe: string, port: number): Gate {
  const theirs = w.company.profiles[category] ?? {};
  const setting = (name: string): number | undefined => theirs[name] ?? w.local.profiles[category]?.[name];
  if (setting('EnableFirewall') === 0) return 'open';
  if (setting('DoNotAllowExceptions') === 1) return theirs.DoNotAllowExceptions === 1 ? 'policy' : 'shut';
  const parse = (lines: string[]) => lines.map((l) => reads(l, exe, port)).filter((r) => r !== null);
  const company = parse(w.company.rules);
  // A company can have Windows ignore every rule that was made on the computer itself.
  const alone = theirs.AllowLocalPolicyMerge === 0;
  const rules = [...company, ...(alone ? [] : parse(w.local.rules))];
  const here = rules.filter((r) => r.on.has(category));
  const block = here.find((r) => r.action === 'Block');
  // Nobody at this computer can take back what the company forbids.
  if (block) return company.includes(block) ? 'policy' : 'blocked';
  if (here.some((r) => r.action === 'Allow') || setting('DefaultInboundAction') === 0) return 'open';
  if (alone) return 'policy';
  return category === 'public' && rules.some((r) => r.action === 'Allow') ? 'public' : 'closed';
}

export function windowsFacts(json: string, exe: string, port: number): NetworkFacts {
  let w: WindowsNetwork;
  try {
    w = JSON.parse(json) as WindowsNetwork;
  } catch {
    return NOTHING;
  }
  const on = (adapter: string) => w.networks.find((n) => n.adapter === adapter);
  // Without its own settings the registry could not be read, and then silence means nothing.
  const readable = Object.keys(w.local.profiles.public ?? {}).length > 0;
  const guard = w.guards?.find((g) => g.state & 0x1000)?.name;
  return {
    ...(guard && { guard }),
    about: Object.fromEntries(w.adapters.map((a) => [a.name, a.about])),
    names: Object.fromEntries(w.networks.map((n) => [n.adapter, n.name])),
    gate: (adapter) => {
      const network = on(adapter);
      return readable && !guard && network ? windowsGate(w, categoryOf(network.category), exe, port) : undefined;
    },
  };
}

// macOS

const FIREWALL = '/usr/libexec/ApplicationFirewall/socketfilterfw';

/** `Hardware Port: Wi-Fi` and `Device: en0`, a pair for every adapter. */
export const macPorts = (out: string): Descriptions =>
  Object.fromEntries([...out.matchAll(/Hardware Port: (.+)\nDevice: (\S+)/g)].map((m) => [m[2], m[1]]));

export function macGate(on: string, all: string, app: string): Gate | undefined {
  if (/disabled|State = 0/i.test(on)) return 'open';
  if (/State = 2/.test(on) || (/block/i.test(all) && !/disabled/i.test(all) && /enabled|set to block/i.test(all)))
    return 'shut';
  return /\bblock/i.test(app) ? 'blocked' : /permitted|allowed/i.test(app) ? 'open' : undefined;
}

// All of them

/** Where the system lets people change these things themselves. Empty when there is no such place. */
export function settingsPage(os: 'mac' | 'windows' | 'linux', id: 'firewall' | 'network'): string {
  if (os === 'windows') return id === 'firewall' ? 'windowsdefender://network/' : 'ms-settings:network-status';
  if (os === 'mac')
    return `x-apple.systempreferences:com.apple.Network-Settings.extension${id === 'firewall' ? '?Firewall' : ''}`;
  return '';
}

export async function readNetwork(exe: string, port: number): Promise<NetworkFacts> {
  if (process.platform === 'win32') {
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    const args = ['-NoProfile', '-NonInteractive', '-Command', windowsScript(basename(exe))];
    return windowsFacts(await run(shell, args, 20_000), exe, port);
  }
  if (process.platform === 'darwin') {
    const [ports, on, all, app] = await Promise.all([
      run('/usr/sbin/networksetup', ['-listallhardwareports'], 5000),
      run(FIREWALL, ['--getglobalstate'], 5000),
      run(FIREWALL, ['--getblockall'], 5000),
      // Rules name the bundle, not the program inside it.
      run(FIREWALL, ['--getappblocked', exe.replace(/\.app\/.*/, '.app')], 5000),
    ]);
    const gate = macGate(on, all, app);
    return { about: macPorts(ports), names: {}, gate: () => gate };
  }
  const ufw = await readFile('/etc/ufw/ufw.conf', 'utf8').catch(() => '');
  // Its rules can only be read by an administrator, so this says no more than that it is on.
  return { ...NOTHING, gate: () => (/^ENABLED=yes/m.test(ufw) ? 'closed' : undefined) };
}
