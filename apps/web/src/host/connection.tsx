import { useEffect, useState } from 'preact/hooks';
import { Icon } from '../shared/ui.tsx';
import type { HostEngine } from './engine.ts';
import { factsOf } from './facts.ts';
import { type Cause, causesFor, lineFor, PATIENCE, type Stage, seenHere, stageOf } from './help.ts';
import type { Address } from './platform.ts';

/** Runs something that can fail, and keeps what it said in plain words. */
export function useAttempt(action: () => Promise<unknown>): { busy: boolean; failed: string; run(): Promise<void> } {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const run = async (): Promise<void> => {
    setBusy(true);
    setFailed('');
    try {
      await action();
    } catch (e) {
      setFailed(
        e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, '') : '',
      );
    }
    setBusy(false);
  };
  return { busy, failed, run };
}

function Fix({ label, action }: { label: string; action: () => Promise<unknown> }) {
  const { busy, failed, run } = useAttempt(action);
  return (
    <>
      <button type="button" class="button quiet" disabled={busy} onClick={run}>
        {busy ? 'Working…' : label}
      </button>
      {failed && <p role="alert">{failed}</p>}
    </>
  );
}

/** Turns true once a stage has taken longer than it should. */
function useLate(stage: Stage): boolean {
  const [, repaint] = useState(0);
  const patience = PATIENCE[stage.is];
  const left = patience === undefined ? 0 : stage.since + patience - Date.now();
  useEffect(() => {
    if (left <= 0) return;
    const t = setTimeout(() => repaint((n) => n + 1), left + 50);
    return () => clearTimeout(t);
  }, [stage.is, stage.since]);
  return patience !== undefined && left <= 0;
}

/** Beside the code: what has happened so far, and what may be in the way when nothing does. */
export function Progress(p: {
  engine: HostEngine;
  address: Address | undefined;
  use(address: Address): void;
  check(): void;
}) {
  const { engine, address } = p;
  const { platform } = engine;
  const stage = stageOf(engine);
  const late = useLate(stage);
  const fix = async (c: Cause): Promise<void> => {
    const cable = platform.addresses.find((a) => a.url.startsWith('http://localhost'));
    if (c.fix?.id === 'usb') return cable && p.use(cable);
    if (c.fix?.id === 'auto') return stage.session && engine.setPrefs(stage.session.key, { link: 'auto' });
    await platform.fix(c.fix?.id ?? '');
  };
  return (
    <div class="progress">
      <p class="now" role="status">
        {lineFor(stage, late)}
      </p>
      <ol>
        {causesFor(engine, stage, late, address).map((c) => (
          <li key={c.title}>
            <h3>{c.title}</h3>
            <p>{c.detail}</p>
            {c.fix && <Fix label={c.fix.label} action={() => fix(c)} />}
          </li>
        ))}
      </ol>
      {platform.network && (
        <button type="button" class="link" onClick={p.check}>
          Check connection
        </button>
      )}
    </div>
  );
}

export function CopyReport({ engine }: { engine: HostEngine }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      class="button quiet"
      onClick={async () => {
        await navigator.clipboard.writeText((await engine.platform.report?.(seenHere(engine))) ?? '');
        setCopied(true);
      }}
    >
      {copied ? 'Copied' : 'Copy report'}
    </button>
  );
}

export function CheckConnection({ engine, done }: { engine: HostEngine; done(): void }) {
  const { platform } = engine;
  const { busy, run } = useAttempt(async () => platform.check?.());
  useEffect(() => {
    run();
  }, []);
  return (
    <section class="drawer check" aria-label="Check connection">
      <h2>Check connection</h2>
      <ul>
        {factsOf(engine).map((f) => (
          <li key={f.title} class={f.wrong ? 'wrong' : ''}>
            <h3>{f.title}</h3>
            <p>{f.detail}</p>
            {f.fix && <Fix label={f.fix.label} action={() => platform.fix(f.fix?.id ?? '')} />}
          </li>
        ))}
      </ul>
      <div class="actions">
        <button type="button" class="button" disabled={busy} onClick={run}>
          {busy ? 'Checking…' : 'Check again'}
        </button>
        <CopyReport engine={engine} />
      </div>
      <button type="button" class="shut" aria-label="Close" onClick={done}>
        <Icon name="close" />
      </button>
    </section>
  );
}
