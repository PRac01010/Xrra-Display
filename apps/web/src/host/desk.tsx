import { useEffect, useRef, useState } from 'preact/hooks';
import { tint } from '../shared/ui.tsx';
import type { HostEngine } from './engine.ts';
import type { DeviceSession } from './session.ts';

interface Piece {
  key: string;
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  detail: string;
  session?: DeviceSession;
  add?: boolean;
}

export function describe(s: DeviceSession): string {
  switch (s.phase) {
    case 'preparing':
      return 'Setting up';
    case 'connecting':
      return 'Connecting';
    case 'live':
      return s.screen?.mode === 'mirror' ? 'Copying a display' : 'Showing';
    case 'paused':
      return 'Page in the background';
    case 'away':
      return 'Away, keeping its place';
    case 'error':
      return 'Needs attention';
  }
}

function layout(engine: HostEngine): Piece[] {
  const pieces: Piece[] = [];
  const own = new Map<string, DeviceSession>();
  for (const s of engine.sessions.values()) if (s.screen?.mode === 'extend') own.set(s.screen.displayId, s);
  for (const d of engine.platform.displays) {
    const session = own.get(d.id);
    pieces.push({
      key: d.id,
      x: d.x,
      y: d.y,
      w: d.w,
      h: d.h,
      title: session?.device.name ?? d.name,
      detail: session ? describe(session) : `${d.w} × ${d.h}`,
      ...(session && { session }),
    });
  }
  const left = Math.min(0, ...pieces.map((p) => p.x));
  const top = pieces.length ? Math.min(...pieces.map((p) => p.y)) : 0;
  let right = Math.max(left, ...pieces.map((p) => p.x + p.w));
  const tall = Math.max(1080, ...pieces.map((p) => p.y + p.h - top));
  const gap = tall * 0.07;
  // Devices without a monitor of their own are drawn beside the desktop, at a believable size.
  for (const s of engine.sessions.values()) {
    if (s.screen?.mode === 'extend' && engine.platform.displays.some((d) => d.id === s.screen?.displayId)) continue;
    const h = tall * (s.device.kind === 'phone' ? 0.55 : 0.72);
    const w = Math.min(tall * 1.6, (h * s.size.w) / s.size.h);
    pieces.push({ key: s.key, x: right + gap, y: top, w, h, title: s.device.name, detail: describe(s), session: s });
    right += gap + w;
  }
  const h = tall * 0.72;
  pieces.push({ key: 'add', x: right + gap, y: top, w: h * 0.75, h, title: 'Add a screen', detail: '', add: true });
  return pieces;
}

/** The desk, to scale: every monitor where the system thinks it is, and an empty one waiting. */
export function Desk(p: {
  engine: HostEngine;
  selected: string | null;
  select(key: string | null): void;
  add(): void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 900, h: 340 });
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const o = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    o.observe(el);
    return () => o.disconnect();
  }, []);

  const pieces = layout(p.engine);
  const x0 = Math.min(...pieces.map((q) => q.x));
  const y0 = Math.min(...pieces.map((q) => q.y));
  const w = Math.max(...pieces.map((q) => q.x + q.w)) - x0;
  const h = Math.max(...pieces.map((q) => q.y + q.h)) - y0;
  const k = Math.min(size.w / w, size.h / h, 0.22);
  const dx = (size.w - w * k) / 2;
  const dy = (size.h - h * k) / 2;

  return (
    <div class="desk" ref={box}>
      {pieces.map((q) => {
        const style = {
          left: `${dx + (q.x - x0) * k}px`,
          top: `${dy + (q.y - y0) * k}px`,
          width: `${q.w * k}px`,
          height: `${q.h * k}px`,
        };
        const label = (
          <>
            <strong>{q.title}</strong>
            {q.detail && <span>{q.detail}</span>}
          </>
        );
        if (q.add)
          return (
            <button
              key={q.key}
              type="button"
              class="screen empty"
              style={style}
              onClick={p.add}
              aria-pressed={p.engine.pairing}
            >
              {label}
            </button>
          );
        const { session } = q;
        if (!session)
          return (
            <div key={q.key} class="screen" style={style}>
              {label}
            </div>
          );
        return (
          <button
            key={q.key}
            type="button"
            class={`screen device ${tint(session.device.tint)} ${session.phase}`}
            style={style}
            aria-pressed={p.selected === session.key}
            onClick={() => p.select(p.selected === session.key ? null : session.key)}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}
