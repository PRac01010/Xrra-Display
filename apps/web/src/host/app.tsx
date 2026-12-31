import { useEffect, useMemo, useState } from 'preact/hooks';
import qrcode from 'qrcode-generator';
import { Choice, Digits, Icon, Row, ScreenSettings, Switch, tint, useStore } from '../shared/ui.tsx';
import { CheckConnection, CopyReport, Progress, useAttempt } from './connection.tsx';
import { Desk, describe } from './desk.tsx';
import type { Approval, HostEngine } from './engine.ts';
import { ago, madeBy } from './help.ts';
import type { Address, HostSettings, KnownDevice, Problem } from './platform.ts';
import type { DeviceSession } from './session.ts';

type View =
  | { at: 'none' }
  | { at: 'device'; id: string }
  | { at: 'settings' }
  /** `since` says when the code went up that comes back afterwards. */
  | { at: 'check'; since?: number };

export function HostApp({ engine }: { engine: HostEngine }) {
  useStore(engine);
  const [view, setView] = useState<View>({ at: 'none' });
  const [picked, pick] = useState('');
  const { platform, data, sessions, pairing, approval } = engine;
  const browser = platform.os === 'browser';
  const sharing = !browser || platform.displays.length > 0;

  // Addresses come and go. A choice counts for as long as it exists, and then the best one again.
  const address = platform.addresses.find((a) => a.url === picked) ?? platform.addresses[0];

  // With nothing paired yet there is only one thing to do here.
  useEffect(() => {
    if (!platform.shown) {
      engine.closePairing();
      // Whoever comes back later may be holding another device.
      setView((v) => (v.at === 'check' ? { at: 'check' } : v));
    } else if (sharing && data.devices.length === 0 && view.at !== 'check') engine.openPairing();
  }, [engine, platform.shown, sharing, data.devices.length]);
  useEffect(() => {
    if (!pairing && view.at !== 'check') pick('');
  }, [pairing, view.at]);

  const add = (): void => {
    if (pairing) return engine.closePairing();
    setView({ at: 'none' });
    engine.openPairing();
  };
  const select = (id: string | null): void => {
    engine.closePairing();
    setView(id ? { at: 'device', id } : { at: 'none' });
  };
  const check = (): void => {
    setView({ at: 'check', ...(pairing && { since: engine.pairingSince }) });
    engine.closePairing();
  };
  const device = view.at === 'device' ? data.devices.find((d) => d.id === view.id) : undefined;
  const resting = data.devices.filter((d) => !sessions.has(d.id));

  return (
    <div class="host">
      <header class="bar">
        <h1>Xrra Display</h1>
        {browser && sharing && (
          <button type="button" class="button quiet" onClick={() => platform.pick?.().catch(() => {})}>
            Share something else
          </button>
        )}
        {platform.settings && (
          <button
            type="button"
            class="button quiet"
            aria-pressed={view.at === 'settings'}
            onClick={() => {
              engine.closePairing();
              setView(view.at === 'settings' ? { at: 'none' } : { at: 'settings' });
            }}
          >
            Settings
          </button>
        )}
      </header>
      {platform.problems.map((q) => (
        <ProblemStrip key={q.id} problem={q} engine={engine} />
      ))}
      {sharing ? (
        <Desk engine={engine} selected={device?.id ?? null} select={select} add={add} />
      ) : (
        <section class="desk start">
          <h2>Show this computer's screen on your other devices</h2>
          <p>
            Pick a screen or a window, then scan a code with each device. The picture goes straight from here to there
            and is never stored.
          </p>
          <button
            type="button"
            class="button"
            disabled={platform.problems.some((q) => q.level === 'blocking')}
            onClick={() => platform.pick?.().catch(() => {})}
          >
            Choose what to share
          </button>
          <p class="aside">To add real extra monitor space instead of a copy, use the desktop app.</p>
        </section>
      )}
      {resting.length > 0 && sharing && (
        <p class="resting">
          Not connected:{' '}
          {resting.map((d) => (
            <button key={d.id} type="button" class={`chip ${tint(d.tint)}`} onClick={() => select(d.id)}>
              {d.name}
            </button>
          ))}
        </p>
      )}
      {approval ? (
        <Approve approval={approval} control={platform.caps.input} />
      ) : view.at === 'settings' && platform.settings && platform.setSettings ? (
        <Settings engine={engine} settings={platform.settings} set={(q) => platform.setSettings?.(q)} check={check} />
      ) : view.at === 'check' ? (
        <CheckConnection
          engine={engine}
          address={address}
          done={() => {
            setView({ at: 'none' });
            if (view.since || (sharing && data.devices.length === 0)) engine.openPairing(view.since);
          }}
        />
      ) : pairing && sharing ? (
        <Pairing engine={engine} address={address} use={(a) => pick(a.url)} check={check} />
      ) : device ? (
        <Device
          key={device.id}
          engine={engine}
          device={device}
          session={sessions.get(device.id)}
          done={() => select(null)}
        />
      ) : null}
    </div>
  );
}

function ProblemStrip({ problem, engine }: { problem: Problem; engine: HostEngine }) {
  const { busy, failed, run } = useAttempt(() => engine.platform.fix(problem.id));
  return (
    <section class={`problem ${problem.level}`}>
      <div>
        <h2>{problem.title}</h2>
        <p>{problem.detail}</p>
        {failed && <p role="alert">{failed}</p>}
      </div>
      {problem.action && (
        <button type="button" class="button" disabled={busy} onClick={run}>
          {busy ? 'Working…' : problem.action}
        </button>
      )}
    </section>
  );
}

function Approve({ approval, control }: { approval: Approval; control: boolean }) {
  return (
    <section class="drawer approve" role="alertdialog" aria-label="Allow a new screen">
      <div>
        <h2>Does {approval.name} show this number?</h2>
        <p>
          Allow it only if the digits match and the device is yours. It will be able to{' '}
          {control ? 'see and control' : 'see'} this screen.
        </p>
      </div>
      <Digits value={approval.digits} />
      <div class="actions">
        <button type="button" class="button" onClick={approval.allow}>
          Allow
        </button>
        <button type="button" class="button bad" onClick={approval.deny}>
          Deny
        </button>
      </div>
    </section>
  );
}

function Pairing(p: { engine: HostEngine; address: Address | undefined; use(address: Address): void; check(): void }) {
  const { engine, address, use, check } = p;
  const { platform, relays } = engine;
  const relay = relays.find((r) => r.config.id === address?.relay);
  const token = engine.inviteToken;
  const ready = relay?.state === 'ready';
  const link = address && ready ? `${address.url}#${address.relay === 'web' ? `r=${relay.room}&` : ''}k=${token}` : '';
  const code = address?.relay === 'web' && ready ? relay.config.code : undefined;
  return (
    <section class="drawer pairing" aria-label="Add a screen">
      <div class="qr">
        {link ? <Qr text={link} /> : <p>{relay?.state === 'error' ? 'Not reachable' : 'One moment…'}</p>}
      </div>
      <div>
        <h2>Point the device's camera at this code</h2>
        <p>
          Open the link that appears. Nothing gets installed. The code works once, and a new one appears for the next
          device.
        </p>
        {address && ready && (
          <>
            <h3>No camera?</h3>
            <p>Open this address in the device's browser{code ? ' and type the code' : ''}:</p>
            <p class="address">{address.url.replace(/^https?:\/\//, '').replace(/\/$/, '')}</p>
            {code && <p class="address">{code.replace(/(.{4})(?=.)/, '$1-')}</p>}
          </>
        )}
        {!address && <p>This computer is not connected to a network. Connect it to Wi-Fi or a cable first.</p>}
        {platform.addresses.length > 1 && (
          <Row name="Connect through">
            <select
              class="select"
              aria-label="Connect through"
              value={address?.url}
              onChange={(e) => {
                const chosen = platform.addresses.find((a) => a.url === e.currentTarget.value);
                if (chosen) use(chosen);
              }}
            >
              {platform.addresses.map((a) => (
                <option key={a.url} value={a.url}>
                  {a.label}
                </option>
              ))}
            </select>
          </Row>
        )}
        {relay?.state === 'error' && (
          <p role="alert">
            The web relay refused this computer{relay.error === 'code-taken' ? ' because the code is in use' : ''}.
            Check its address in Settings.
          </p>
        )}
      </div>
      <Progress engine={engine} address={address} use={use} check={check} />
      <button type="button" class="shut" aria-label="Stop adding screens" onClick={() => engine.closePairing()}>
        <Icon name="close" />
      </button>
    </section>
  );
}

function Qr({ text }: { text: string }) {
  const { path, size } = useMemo(() => {
    const q = qrcode(0, 'M');
    q.addData(text);
    q.make();
    const size = q.getModuleCount();
    let path = '';
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) if (q.isDark(y, x)) path += `M${x + 4} ${y + 4}h1v1h-1z`;
    return { path, size: size + 8 };
  }, [text]);
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label="Pairing code"
      shape-rendering="crispEdges"
      data-link={text}
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

function Device(p: { engine: HostEngine; device: KnownDevice; session: DeviceSession | undefined; done(): void }) {
  const { engine, device, session } = p;
  const [sure, setSure] = useState(false);
  const [name, setName] = useState(device.name);
  return (
    <section class={`drawer device ${tint(device.tint)}`} aria-label={device.name}>
      <div class="who">
        <input
          class="title"
          aria-label="Name"
          value={name}
          onInput={(e) => setName(e.currentTarget.value)}
          onBlur={() => engine.rename(device.id, name)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
        />
        <Status session={session} device={device} />
        <div class="actions">
          {session && (
            <button type="button" class="button" onClick={() => engine.disconnect(device.id)}>
              Disconnect
            </button>
          )}
          {session?.screen?.mode === 'extend' && engine.platform.arrange && (
            <button type="button" class="button quiet" onClick={() => engine.platform.arrange?.()}>
              Move it on the desktop
            </button>
          )}
          <button
            type="button"
            class="button bad"
            onClick={() => {
              if (!sure) return setSure(true);
              engine.remove(device.id);
              p.done();
            }}
          >
            {sure ? 'Yes, remove it' : 'Remove'}
          </button>
        </div>
      </div>
      <div class="settings">
        <ScreenSettings
          prefs={device.prefs}
          caps={engine.platform.caps}
          displays={engine.platform.displays.filter(
            (d) => d.id !== session?.screen?.displayId || session.screen.mode === 'mirror',
          )}
          touch={device.kind !== 'computer'}
          set={(patch) => engine.setPrefs(device.id, patch)}
        />
      </div>
    </section>
  );
}

function Status({ session, device }: { session: DeviceSession | undefined; device: KnownDevice }) {
  if (!session)
    return (
      <p class="aside">
        {device.os}, {device.browser}. Last here {ago(device.seen)}. Open its page again to reconnect.
      </p>
    );
  const s = session.deviceStats;
  const e = session.sendStats;
  return (
    <>
      <p>{session.note || `${describe(session)}.`}</p>
      {s && session.phase === 'live' && (
        <p class="aside">
          {s.w} × {s.h}, {s.fps} frames and {(s.kbps / 1000).toFixed(1)} Mbit per second, {Math.round(s.rtt)} ms away,{' '}
          {s.path === 'relay' ? 'compatible' : 'direct'} connection. {e && `${s.codec}${madeBy(e)}.`}
        </p>
      )}
    </>
  );
}

function Settings({
  engine,
  settings,
  set,
  check,
}: {
  engine: HostEngine;
  settings: HostSettings;
  set(p: Partial<HostSettings>): void;
  check(): void;
}) {
  const [relay, setRelay] = useState(settings.relay);
  const web = engine.relays.find((r) => r.config.id === 'web');
  return (
    <section class="drawer settings-page" aria-label="Settings">
      <h2>Settings</h2>
      {engine.platform.os !== 'linux' && (
        <Switch name="Start when I sign in" on={settings.openAtLogin} set={(openAtLogin) => set({ openAtLogin })} />
      )}
      <Choice
        name="When a device disappears"
        hint="How long its monitor and windows stay in place"
        value={String(settings.grace)}
        options={[
          ['10', '10 s'],
          ['30', '30 s'],
          ['120', '2 min'],
          ['900', '15 min'],
        ]}
        pick={(v) => set({ grace: Number(v) })}
      />
      <Row name="Your own web relay" hint="Optional. Helps when a firewall blocks devices from finding this computer.">
        <input
          class="select"
          type="url"
          placeholder="https://display.example.com"
          aria-label="Web relay address"
          value={relay}
          onInput={(e) => setRelay(e.currentTarget.value)}
          onBlur={() => set({ relay })}
        />
      </Row>
      {settings.relay && (
        <Switch
          name="Always stay reachable through it"
          hint={
            web
              ? `Now: ${{ off: 'not connected', connecting: 'connecting', ready: 'connected', error: 'refused' }[web.state]}`
              : ''
          }
          on={settings.relayAlways}
          set={(relayAlways) => set({ relayAlways })}
        />
      )}
      <Row name="Something wrong?" hint="The report contains no passwords or pictures.">
        <div class="actions">
          <button type="button" class="button quiet" onClick={check}>
            Check connection
          </button>
          <CopyReport engine={engine} />
        </div>
      </Row>
      <Licences />
    </section>
  );
}

function Licences() {
  const [text, setText] = useState('');
  const show = async () => setText(text ? '' : await (await fetch('/licenses.txt')).text());
  return (
    <>
      <Row name="Licences" hint="Xrra Display is free, and so is the software of others that it contains.">
        <button type="button" class="button quiet" aria-expanded={!!text} onClick={() => void show()}>
          {text ? 'Hide' : 'Show'}
        </button>
      </Row>
      {text && (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a long text has to scroll with the keyboard too
        <pre class="licences" tabIndex={0}>
          {text}
        </pre>
      )}
    </>
  );
}
