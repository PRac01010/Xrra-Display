import makeMdns, { type MulticastDNS } from 'multicast-dns';

const TTL = 120;

/** The addresses to give someone asking from `from`: the one on their own network, if we can tell. */
export function answerFor(from: string, mine: readonly string[]): string[] {
  const net = (ip: string): string => ip.split('.').slice(0, 3).join('.');
  const same = mine.filter((ip) => net(ip) === net(from));
  return same.length ? same : [...mine];
}

/**
 * Answers for `xrra.local`, an address that outlives changes of IP address, so bookmarks and home-screen
 * icons keep working. A second computer on the same network becomes `xrra-2.local`.
 */
export class LocalName {
  name: string | null = null;
  private mdns: MulticastDNS | null = null;
  private stopped = false;

  constructor(
    private readonly addresses: () => string[],
    private readonly changed: () => void,
  ) {}

  async start(): Promise<void> {
    try {
      const mdns = makeMdns({ loopback: true });
      this.mdns = mdns;
      // No multicast on this network, or the port is taken for good. Plain addresses still work.
      mdns.on('error', () => this.stop());
      mdns.on('query', (q, from) => {
        const name = this.name;
        if (!name) return;
        const asked = q.questions.filter((x) => x.name.toLowerCase() === name && ['A', 'ANY'].includes(x.type));
        if (!asked.length) return;
        const answers = this.records(name, answerFor(from.address, this.addresses()));
        mdns.respond({ answers });
        // Queries from another port come from simple resolvers that expect the answer sent straight back.
        if (from.port !== 5353) mdns.respond({ answers }, from);
      });
      for (let i = 1; i < 10 && !this.stopped; i++) {
        const name = i === 1 ? 'xrra.local' : `xrra-${i}.local`;
        if (await this.taken(mdns, name)) continue;
        this.name = name;
        mdns.respond({ answers: this.records(name, this.addresses()) });
        this.changed();
        return;
      }
    } catch {
      this.stop();
    }
  }

  private records(name: string, ips: string[]) {
    return ips.map((data) => ({ name, type: 'A' as const, ttl: TTL, flush: true, data }));
  }

  private taken(mdns: MulticastDNS, name: string): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (taken: boolean): void => {
        clearInterval(ask);
        clearTimeout(end);
        mdns.off('response', heard);
        resolve(taken);
      };
      const heard = (r: { answers: Array<{ name: string; type: string; data?: unknown }> }): void => {
        const mine = this.addresses();
        if (r.answers.some((a) => a.type === 'A' && a.name.toLowerCase() === name && !mine.includes(String(a.data))))
          done(true);
      };
      mdns.on('response', heard);
      const query = (): void => mdns.query({ questions: [{ name, type: 'A' }] });
      query();
      const ask = setInterval(query, 250);
      const end = setTimeout(() => done(false), 800);
    });
  }

  stop(): void {
    this.stopped = true;
    const had = this.name;
    this.name = null;
    try {
      this.mdns?.destroy();
    } catch {}
    this.mdns = null;
    if (had) this.changed();
  }
}
