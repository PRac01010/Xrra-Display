import { fitRect, normalizeCode, type Rect } from '@xrra/core';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Choice, Digits, Icon, ScreenSettings, tint, useStore } from '../shared/ui.tsx';
import { Awake } from './awake.ts';
import { DeviceClient, type EndReason } from './client.ts';
import {
  about,
  answers,
  hashFor,
  isAndroid,
  isIos,
  isStandalone,
  Memory,
  readHash,
  resumeAdding,
  screenWithout,
  writeHash,
} from './env.ts';
import { DeviceInput } from './input.ts';

const memory = new Memory();

export function DeviceApp() {
  const [attempt, setAttempt] = useState(0);
  const [target, setTarget] = useState(() => {
    const { room, token } = readHash();
    return { room, token };
  });
  // Scanning another code while the page is open only changes the part after the #.
  useEffect(() => {
    const onHash = (): void => {
      const next = readHash();
      if (!next.token && !next.room) return;
      setTarget(next);
      setAttempt((n) => n + 1);
    };
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);
  const go = (room: string): void => {
    setTarget({ room, token: null });
    setAttempt((n) => n + 1);
  };
  return <Screen key={attempt} room={target.room} token={target.token} go={go} />;
}

function Screen(p: { room: string; token: Uint8Array | null; go(room: string): void }) {
  const pictures = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const ring = useRef<HTMLDivElement>(null);
  const [client, setClient] = useState<DeviceClient | null>(null);
  const [input, setInput] = useState<DeviceInput | null>(null);
  const [mods, setMods] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    const stage = pictures.current;
    const top = surface.current;
    const text = field.current;
    if (!stage || !top || !text) return;
    const c = new DeviceClient({
      url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws`,
      room: p.room,
      token: p.token,
      memory,
      stage,
      screen: screenWithout(text, top),
    });
    const awake = new Awake();
    c.subscribe(() => awake.follow(c.state.stage));
    const stayAwake = (): void => {
      awake.ask();
    };
    const picture = (): Rect => {
      const box = stage.getBoundingClientRect();
      const view = c.picture;
      const r = fitRect(box.width, box.height, view?.width ?? 0, view?.height ?? 0);
      return { x: r.x + box.left, y: r.y + box.top, w: r.w, h: r.h };
    };
    const i = new DeviceInput({
      surface: top,
      field: text,
      picture,
      send: (events, fast) => c.input(events, fast),
      hold: (x, y) => {
        const el = ring.current;
        if (!el) return;
        el.style.transform = `translate(${x}px, ${y}px)`;
        el.classList.remove('show');
        void el.offsetWidth;
        el.classList.add('show');
      },
      menu: () => dispatchEvent(new Event('xrra-menu')),
      tapped: () => {
        c.tapped();
        stayAwake();
      },
      modifiers: setMods,
    });

    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const resized = (): void => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => c.resized(), 300);
    };
    const visible = (): void => {
      c.setVisible(!document.hidden);
      if (document.hidden) i.releaseAll();
      else stayAwake();
    };
    const wake = (): void => {
      c.wake();
    };
    const shown = (e: PageTransitionEvent): void => {
      // Every page load ends with this event too, and waking then would throw away the connection just begun.
      if (e.persisted) c.wake();
    };
    addEventListener('resize', resized);
    addEventListener('orientationchange', resized);
    addEventListener('pageshow', shown);
    addEventListener('online', wake);
    addEventListener('click', stayAwake);
    document.addEventListener('visibilitychange', visible);
    visible();
    c.start();
    setClient(c);
    setInput(i);
    if (/[#&]debug/.test(location.hash)) Object.assign(window, { xrra: c });
    return () => {
      clearTimeout(resizeTimer);
      removeEventListener('resize', resized);
      removeEventListener('orientationchange', resized);
      removeEventListener('pageshow', shown);
      removeEventListener('online', wake);
      removeEventListener('click', stayAwake);
      document.removeEventListener('visibilitychange', visible);
      i.dispose();
      c.leave();
      awake.stop();
    };
  }, []);

  return (
    <>
      <div class="stage" ref={pictures} />
      <div class="surface" ref={surface} />
      <textarea
        class="field"
        ref={field}
        aria-label="Type on the computer"
        autocapitalize="off"
        autocomplete="off"
        autocorrect="off"
        spellcheck={false}
        tabIndex={-1}
      />
      <div class="ring" ref={ring} />
      {client && input && <Overlay client={client} input={input} field={field} mods={mods} go={p.go} />}
    </>
  );
}

function Overlay(p: {
  client: DeviceClient;
  input: DeviceInput;
  field: { current: HTMLTextAreaElement | null };
  mods: ReadonlySet<string>;
  go(room: string): void;
}) {
  const { client, input } = p;
  useStore(client);
  const s = client.state;
  const [adding] = useState(resumeAdding);
  const [panel, setPanel] = useState(adding);
  const [bar, setBar] = useState(false);
  const { typing, lift, covered } = useKeyboard(p.field);
  const hasPicture = s.stage === 'live' || s.stage === 'reconnecting';

  useEffect(() => {
    input.configure({ ...s.prefs, caps: s.hostCaps, hostOs: s.hostOs });
  }, [input, s.prefs, s.hostCaps, s.hostOs]);
  useEffect(() => input.pause(panel || s.stage !== 'live'), [input, panel, s.stage]);
  useEffect(() => {
    const open = (): void => setPanel(true);
    addEventListener('xrra-menu', open);
    return () => removeEventListener('xrra-menu', open);
  }, []);
  useEffect(() => {
    // The one-time secret is spent now. Leaving it in the address would only mislead.
    if (s.hostName) writeHash(s.address);
  }, [s.hostName, s.address]);
  useEffect(() => {
    document.documentElement.style.setProperty('--lift', `${-lift}px`);
  }, [lift]);

  const shut = (): void => {
    // A tap on a button is what allows sound to start.
    client.tapped();
    setPanel(false);
  };
  const keyboard = (): void => {
    shut();
    setBar(true);
    // At once, or a slow device would lose the first letters.
    input.pause(s.stage !== 'live');
    // Must happen inside the tap itself, or the browser refuses to show the keyboard.
    p.field.current?.focus({ preventScroll: true });
  };

  return (
    <div class={tint(s.tint)}>
      {!hasPicture && <Waiting client={client} go={p.go} />}
      {s.stage === 'reconnecting' && (
        <p class="pill" role="status">
          {s.note || `Reconnecting to ${s.hostName || 'your computer'}`}
        </p>
      )}
      {s.stage === 'live' && s.blocked && <p class="pill">Tap the screen to start the picture</p>}
      {s.stage === 'live' && !s.blocked && s.note && <Notice text={s.note} />}
      {hasPicture && bar && (
        <KeyBar
          input={input}
          mods={p.mods}
          hostOs={s.hostOs}
          bottom={typing ? covered : 0}
          close={() => setBar(false)}
        />
      )}
      {hasPicture && !panel && <Handle open={() => setPanel(true)} />}
      {hasPicture && panel && (
        <Panel
          client={client}
          adding={adding}
          close={shut}
          keyboard={keyboard}
          keys={() => {
            setBar(true);
            shut();
          }}
        />
      )}
    </div>
  );
}

/** Whether the on-screen keyboard is up, and how far to move the picture so the touched spot stays visible. */
function useKeyboard(field: { current: HTMLTextAreaElement | null }): {
  typing: boolean;
  lift: number;
  covered: number;
} {
  const [state, set] = useState({ typing: false, lift: 0, covered: 0 });
  useEffect(() => {
    const vv = window.visualViewport;
    // Browsers move the page to reveal a field behind the keyboard, on top of what we do. At the top there is no need.
    // iOS 12 cannot tell us about its keyboard, so there the field stays at the bottom and Safari moves the page.
    if (vv && field.current) Object.assign(field.current.style, { top: '0', bottom: 'auto' });
    let spot = 0;
    let lift = 0;
    const onPicture = (e: Event): boolean => (e.target as Element | null)?.classList?.contains('surface') ?? false;
    const touch = (e: Event): void => {
      if (onPicture(e)) spot = ((e as PointerEvent).clientY ?? 0) + lift;
    };
    const release = (e: Event): void => {
      if (onPicture(e) && document.activeElement === field.current) update();
    };
    const update = (): void => {
      const typing = document.activeElement === field.current;
      const covered = vv ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;
      const free = window.innerHeight - covered;
      const wanted = typing && covered > 80 ? Math.min(covered, Math.max(0, spot - free * 0.55)) : 0;
      if (Math.abs(wanted - lift) >= 2 || !wanted) lift = wanted;
      set((s) => (s.typing === typing && s.lift === lift && s.covered === covered ? s : { typing, lift, covered }));
    };
    addEventListener('pointerdown', touch, true);
    addEventListener('pointerup', release, true);
    vv?.addEventListener('resize', update);
    vv?.addEventListener('scroll', update);
    document.addEventListener('focusin', update);
    const left = (): void => {
      update();
      // Safari can leave the page pushed up after its keyboard has gone.
      scrollTo(0, 0);
    };
    document.addEventListener('focusout', left);
    return () => {
      removeEventListener('pointerdown', touch, true);
      removeEventListener('pointerup', release, true);
      vv?.removeEventListener('resize', update);
      vv?.removeEventListener('scroll', update);
      document.removeEventListener('focusin', update);
      document.removeEventListener('focusout', left);
    };
  }, [field]);
  return state;
}

function Notice({ text }: { text: string }) {
  const [seen, setSeen] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setSeen(text), 8000);
    return () => clearTimeout(t);
  }, [text]);
  return seen === text ? null : (
    <p class="pill" role="status">
      {text}
    </p>
  );
}

function Handle({ open }: { open(): void }) {
  const [y, setY] = useState(() => {
    // Reading storage throws where the person has blocked it.
    try {
      return Number(localStorage.getItem('xrra-handle') ?? 50);
    } catch {
      return 50;
    }
  });
  const drag = useRef<{ from: number; at: number; moved: boolean } | null>(null);
  return (
    <button
      type="button"
      class="handle"
      aria-label="Screen controls"
      style={{ top: `${y}%` }}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { from: e.clientY, at: y, moved: false };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        const delta = e.clientY - d.from;
        if (Math.abs(delta) > 8) d.moved = true;
        if (d.moved) setY(Math.min(92, Math.max(8, d.at + (100 * delta) / window.innerHeight)));
      }}
      onPointerUp={() => {
        if (!drag.current?.moved) return;
        try {
          localStorage.setItem('xrra-handle', String(y));
        } catch {}
      }}
      onClick={() => {
        if (!drag.current?.moved) open();
        drag.current = null;
      }}
    />
  );
}

function Panel(p: { client: DeviceClient; adding: boolean; close(): void; keyboard(): void; keys(): void }) {
  const { client } = p;
  const s = client.state;
  const [help, setHelp] = useState(p.adding);
  const canFull = !isIos && !isStandalone && !!document.documentElement.requestFullscreen;
  const full = (): void => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
    p.close();
  };
  if (help) return <HomeScreen client={client} close={() => setHelp(false)} />;
  return (
    <>
      <button type="button" class="scrim" aria-label="Close controls" onClick={p.close} />
      <section class="panel" aria-label="Screen controls">
        <header>
          <h2>{s.hostName}</h2>
          <button type="button" class="tool small" aria-label="Close" onClick={p.close}>
            <Icon name="close" />
          </button>
        </header>
        <Health client={client} />
        <div class="tools">
          {s.hostCaps.input && (
            <>
              <button type="button" class="tool" onClick={p.keyboard}>
                <Icon name="keyboard" />
                Keyboard
              </button>
              <button type="button" class="tool" onClick={p.keys}>
                <Icon name="keys" />
                Special keys
              </button>
            </>
          )}
          {canFull && (
            <button type="button" class="tool" onClick={full}>
              <Icon name="full" />
              Full screen
            </button>
          )}
          {isIos && !isStandalone && (
            <button type="button" class="tool" onClick={() => setHelp(true)}>
              <Icon name="full" />
              Full screen
            </button>
          )}
          <button type="button" class="tool" onClick={() => client.leave()}>
            <Icon name="leave" />
            Disconnect
          </button>
        </div>
        <ScreenSettings
          prefs={s.prefs}
          caps={s.hostCaps}
          displays={s.displays}
          touch={navigator.maxTouchPoints > 0 || about.kind !== 'computer'}
          set={(patch) => {
            client.setPrefs(patch);
            client.tapped();
          }}
        />
        <Choice
          name="Connection"
          value={s.prefs.link}
          options={[
            ['auto', 'Automatic'],
            ['rtc', 'Direct'],
            ['relay', 'Compatible'],
          ]}
          pick={(link) => client.setPrefs({ link })}
        />
        {s.stable && !isStandalone && (
          <p class="aside">
            To come back later, open <strong>{s.stable}</strong>
          </p>
        )}
      </section>
    </>
  );
}

function Health({ client }: { client: DeviceClient }) {
  const { stats, stage } = client.state;
  if (stage === 'reconnecting') return <p class="aside">Reconnecting</p>;
  if (!stats) return <p class="aside">Connected</p>;
  const how = { direct: 'Direct connection', turn: 'Through a server', relay: 'Compatible connection', none: '' }[
    stats.path
  ];
  return (
    <p class="aside">
      {how}, {Math.round(stats.rtt)} ms away. {stats.w} × {stats.h} in {stats.codec || 'video'}, {stats.fps} frames and{' '}
      {(stats.kbps / 1000).toFixed(1)} Mbit per second.
      {stats.lost > 0.03 && ' The Wi-Fi is losing data; moving closer to the router should help.'}
      {stats.path === 'relay' &&
        !navigator.wakeLock &&
        ' This connection cannot keep the screen on. If it goes dark, set Auto-Lock or the screen timeout to Never in the settings of this device while you use it.'}
    </p>
  );
}

function HomeScreen({ client, close }: { client: DeviceClient; close(): void }) {
  const { ticket, room, address, stable } = client.state;
  const [ready, setReady] = useState(false);
  // Where Safari keeps the entry differs, and has moved from version to version.
  const phone = about.kind === 'phone';
  useEffect(() => {
    client.askForTicket();
  }, [client]);
  useEffect(() => {
    if (!ticket) return;
    let here = true;
    (async () => {
      const elsewhere = stable && location.protocol === 'http:' && location.host !== stable;
      const move = elsewhere && location.hostname !== 'localhost' && (await answers(stable, room));
      if (!here) return;
      // An icon made from a number stops working when the router hands out a new one. The name stays.
      if (move) return location.replace(`http://${stable}/${hashFor(address, ticket, true)}`);
      // The Home Screen copy has its own storage, so the address it is made from carries a one-time key.
      writeHash(address, ticket);
      setReady(true);
    })();
    return () => {
      here = false;
    };
  }, [ticket, room, address, stable]);
  return (
    <>
      <button type="button" class="scrim" aria-label="Close" onClick={close} />
      <section class="panel" aria-label="Full screen">
        <header>
          <h2>Use the whole screen</h2>
          <button type="button" class="tool small" aria-label="Close" onClick={close}>
            <Icon name="close" />
          </button>
        </header>
        <p>Safari only hides its bars for pages opened from the Home Screen.</p>
        <ol class="steps">
          <li>
            Tap the Share button in Safari.
            {phone && ' If you do not see it, open the menu next to the address first.'}
          </li>
          <li>
            {phone
              ? 'Scroll down and choose Add to Home Screen.'
              : 'Choose Add to Home Screen. If you do not see it, tap More or View More, or scroll down.'}
          </li>
          <li>If you see Open as Web App, make sure it is on. Then tap Add.</li>
          <li>Open Xrra from the Home Screen. It connects by itself.</li>
        </ol>
        {!ready && <p class="aside">Getting the page ready…</p>}
      </section>
    </>
  );
}

function KeyBar(p: { input: DeviceInput; mods: ReadonlySet<string>; hostOs: string; bottom: number; close(): void }) {
  const mac = p.hostOs === 'mac';
  const keys = useMemo(
    () =>
      [
        ['Escape', 'Esc'],
        ['Tab', 'Tab'],
        ['ControlLeft', 'Ctrl'],
        ['AltLeft', mac ? 'Option' : 'Alt'],
        ['MetaLeft', mac ? 'Cmd' : p.hostOs === 'windows' ? 'Win' : 'Super'],
        ['ShiftLeft', 'Shift'],
        ['ArrowLeft', '←'],
        ['ArrowUp', '↑'],
        ['ArrowDown', '↓'],
        ['ArrowRight', '→'],
        ['Delete', 'Del'],
        ['Home', 'Home'],
        ['End', 'End'],
        ['PageUp', 'PgUp'],
        ['PageDown', 'PgDn'],
        ...Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, `F${i + 1}`]),
      ] as Array<[string, string]>,
    [mac, p.hostOs],
  );
  return (
    <div class="keybar" style={{ bottom: `${p.bottom}px` }}>
      <div class="keys">
        {keys.map(([code, label]) => (
          <button
            key={code}
            type="button"
            aria-pressed={p.mods.has(code)}
            // Keeps focus, and with it the on-screen keyboard, where it is.
            onPointerDown={(e) => e.preventDefault()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => p.input.tap(code)}
          >
            {label}
          </button>
        ))}
      </div>
      <button type="button" class="shut" aria-label="Hide special keys" onClick={p.close}>
        <Icon name="close" />
      </button>
    </div>
  );
}

const ENDED: Record<EndReason, [title: string, detail: string, button: string]> = {
  stopped: ['Disconnected', 'Your computer has taken this screen off its desktop.', 'Connect again'],
  quit: ['Disconnected', 'Xrra Display was closed on your computer.', 'Connect again'],
  removed: ['This device was removed', 'To use it again, add it on your computer as a new screen.', 'Start over'],
  elsewhere: ['Open somewhere else', 'This device is showing the screen in another tab or app.', 'Use it here'],
  denied: ['Not allowed', 'Nobody pressed Allow on the computer for this device.', 'Ask again'],
  version: ['This page is out of date', 'Your computer runs a newer version of Xrra Display.', 'Reload the page'],
};

/** This page came over the internet. Otherwise the computer itself sent it, so the way there works. */
const HOSTED = location.protocol === 'https:';
const LOOK: Partial<Record<DeviceClient['state']['hostOs'], string>> = {
  mac: 'Look at your computer: it may be asking for permission to record the screen.',
  linux: 'Look at your computer: it may be asking which screen to share.',
};

/** What to do depends on how far this page got, and matches what the computer shows meanwhile. */
function Waiting({ client, go }: { client: DeviceClient; go(room: string): void }) {
  const s = client.state;
  const host = s.hostName || memory.rooms.find((r) => r.room === s.room)?.name || 'your computer';
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    const t = setTimeout(() => setSlow(true), 9000);
    return () => clearTimeout(t);
  }, [s.stage]);

  switch (s.stage) {
    case 'nowhere':
      return <EnterCode missing={s.room !== ''} go={go} />;
    case 'digits':
      return (
        <main class="waiting">
          <h1>Is this the number on {host}?</h1>
          <Digits value={s.digits} />
          <p>If it matches, press Allow there. If it does not, press Deny: someone else may be trying to connect.</p>
          {slow && <p>No number there? Open the window of Xrra Display on the computer.</p>}
        </main>
      );
    case 'locked':
      return (
        <main class="waiting">
          <h1>On your computer, press Add a screen</h1>
          <p>
            {s.usedInvite ? 'That code does not work any more. ' : 'This device has not been paired yet. '}
            Scan the new code, or stay on this page and it will continue by itself.
          </p>
        </main>
      );
    case 'offline':
      return (
        <main class="waiting">
          <h1>Waiting for {host}</h1>
          {HOSTED ? (
            <p>
              Open Xrra Display there and press Add a screen. This page connects by itself, so you can leave it open.
            </p>
          ) : (
            <p>Start Xrra Display there. This page connects by itself, so you can leave it open.</p>
          )}
          {slow && !HOSTED && (
            <ul class="tips">
              <li>Is the computer awake, and on the same Wi-Fi as this device?</li>
              <li>Its address may have changed. Press Add a screen there and scan the new code.</li>
            </ul>
          )}
          {slow && HOSTED && <p>If it does not, scan the code that the computer shows now.</p>}
        </main>
      );
    case 'other':
      return (
        <main class="waiting">
          <h1>Another computer answers instead of {host}</h1>
          <p>This page keeps looking for {host} and connects by itself when it is back.</p>
          <p>
            Did you install Xrra Display there again, or do you want to use the other computer? Then pair with it. If
            neither, do not: someone may be posing as your computer.
          </p>
          <button type="button" class="button" onClick={() => go(s.other)}>
            Pair with it
          </button>
        </main>
      );
    case 'preparing':
      return (
        <main class="waiting">
          <h1>{s.note ? 'Not quite yet' : `Setting up your screen on ${host}`}</h1>
          {s.note && <p role="alert">{s.note}</p>}
          {/* Only the app's own relay, which has no rooms to ask for, carries pictures. So Compatible fails elsewhere. */}
          {s.note && s.prefs.link === (s.address ? 'relay' : 'rtc') && (
            <>
              <p>
                This device is set to {s.address ? 'Compatible' : 'Direct'} only. Automatic also tries the other way.
              </p>
              <button type="button" class="button" onClick={() => client.setPrefs({ link: 'auto' })}>
                Use Automatic
              </button>
            </>
          )}
          {!s.note && slow && <p>This usually takes a second or two. {LOOK[s.hostOs] ?? 'Reload this page.'}</p>}
        </main>
      );
    case 'ended': {
      const [title, detail, button] = ENDED[s.ended ?? 'stopped'];
      return (
        <main class="waiting">
          <h1>{title}</h1>
          <p>{detail}</p>
          <button
            type="button"
            class="button"
            onClick={() => {
              if (s.ended === 'version') return location.reload();
              if (s.ended === 'removed') memory.forget(s.room);
              // The same computer, also when this device knows others.
              go(s.room);
            }}
          >
            {button}
          </button>
        </main>
      );
    }
    default:
      return (
        <main class="waiting">
          <h1>Connecting to {host}</h1>
          {slow && (
            <ul class="tips">
              <li>
                {HOSTED ? 'Is this device online?' : 'Is Xrra Display still running there, and the computer awake?'}
              </li>
              <li>Is a VPN or an ad blocker on here? Turn it off, then reload this page.</li>
              {isAndroid && !HOSTED && (
                <li>Is mobile data on? Some phones prefer it over Wi-Fi without internet. Turn it off for now.</li>
              )}
              <li>If nothing helps, press Add a screen on the computer and scan the new code.</li>
            </ul>
          )}
        </main>
      );
  }
}

function EnterCode({ missing, go }: { missing: boolean; go(room: string): void }) {
  const [code, setCode] = useState('');
  const clean = normalizeCode(code);
  return (
    <main class="waiting">
      <h1>{missing ? 'No computer is using that code' : 'Use this device as a screen'}</h1>
      <p>
        {missing
          ? 'Codes change every time. Check the one your computer shows now.'
          : 'Type the code your computer shows under Add a screen, or scan it with the camera.'}
      </p>
      <form
        class="code"
        onSubmit={(e) => {
          e.preventDefault();
          if (clean.length >= 6) go(clean);
        }}
      >
        <input
          aria-label="Code from your computer"
          value={code}
          onInput={(e) => setCode(e.currentTarget.value)}
          autocapitalize="characters"
          autocomplete="off"
          spellcheck={false}
          maxLength={14}
        />
        <button type="submit" class="button" disabled={clean.length < 6}>
          Connect
        </button>
      </form>
      {memory.rooms.length > 0 && (
        <ul class="known">
          {memory.rooms.map((r) => (
            <li key={r.room}>
              <button type="button" class="link" onClick={() => go(r.room)}>
                {r.name || 'Computer'}
              </button>
            </li>
          ))}
        </ul>
      )}
      {about.kind === 'computer' && (
        <p class="aside">
          Want to show this computer's screen on another device? <a href="/host">Share this screen</a>
        </p>
      )}
    </main>
  );
}
