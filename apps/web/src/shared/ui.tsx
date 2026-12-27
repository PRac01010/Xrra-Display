import type { DevicePrefs, DisplayInfo, HostCaps } from '@xrra/core';
import type { ComponentChildren } from 'preact';
import { useEffect, useId, useState } from 'preact/hooks';

/** Repaints whenever the store says something changed. */
export function useStore(store: { subscribe(l: () => void): () => void }): void {
  const [, bump] = useState(0);
  useEffect(() => {
    const repaint = (): void => bump((n) => n + 1);
    const off = store.subscribe(repaint);
    // Something may have changed between the first paint and now.
    repaint();
    return off;
  }, [store]);
}

export const tint = (n: number): string => `tint-${n % 6}`;

export function Digits({ value }: { value: string }) {
  return (
    <div class="digits" role="img" aria-label={value.split('').join(' ')}>
      {value.split('').map((d, i) => (
        <span key={i}>{d}</span>
      ))}
    </div>
  );
}

export function Row(p: { name: string; hint?: string | undefined; children: ComponentChildren }) {
  return (
    <div class="row">
      <div class="name">
        {p.name}
        {p.hint && <span class="hint">{p.hint}</span>}
      </div>
      {p.children}
    </div>
  );
}

export function Choice<T extends string>(p: {
  name: string;
  hint?: string;
  value: T;
  options: ReadonlyArray<readonly [value: T, label: string, disabled?: boolean]>;
  pick(v: T): void;
}) {
  const id = useId();
  return (
    <Row name={p.name} hint={p.hint}>
      <div class="choice" role="radiogroup" aria-label={p.name}>
        {p.options.map(([value, label, disabled]) => (
          <label key={value}>
            <input
              type="radio"
              name={id}
              checked={p.value === value}
              disabled={disabled}
              onChange={() => p.pick(value)}
            />
            <span>{label}</span>
          </label>
        ))}
      </div>
    </Row>
  );
}

export function Switch(p: { name: string; hint?: string; on: boolean; disabled?: boolean; set(on: boolean): void }) {
  return (
    <Row name={p.name} hint={p.hint}>
      <label class="switch">
        <input
          type="checkbox"
          aria-label={p.name}
          checked={p.on}
          disabled={p.disabled}
          onChange={(e) => p.set(e.currentTarget.checked)}
        />
        <span />
      </label>
    </Row>
  );
}

/** Settings of one screen. The same controls on the computer and on the device. */
export function ScreenSettings(p: {
  prefs: DevicePrefs;
  caps: HostCaps;
  displays: readonly DisplayInfo[];
  /** Hides choices that make no sense without a touchscreen. */
  touch: boolean;
  set(patch: Partial<DevicePrefs>): void;
}) {
  const { prefs, caps, set } = p;
  const extend = caps.extend && prefs.mode === 'extend';
  return (
    <>
      <Choice
        name="This screen"
        value={extend ? 'extend' : 'mirror'}
        options={[
          ['extend', 'Adds space', !caps.extend],
          ['mirror', 'Copies a display'],
        ]}
        pick={(mode) => set({ mode })}
      />
      {!extend && p.displays.length > 1 && (
        <Row name="Display to copy">
          <select class="select" value={prefs.source} onChange={(e) => set({ source: e.currentTarget.value })}>
            <option value="">Main display</option>
            {p.displays.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name} ({d.w} × {d.h})
              </option>
            ))}
          </select>
        </Row>
      )}
      {extend && (
        <Choice
          name="Text and windows"
          value={prefs.size}
          options={[
            ['larger', 'Larger'],
            ['normal', 'Normal'],
            ['more-space', 'Smaller'],
          ]}
          pick={(size) => set({ size })}
        />
      )}
      <Choice
        name="Picture"
        value={prefs.quality}
        options={[
          ['sharp', 'Sharpest'],
          ['balanced', 'Balanced'],
          ['data-saver', 'Light'],
        ]}
        pick={(quality) => set({ quality })}
      />
      <Choice
        name="Smoothness"
        value={prefs.fps > 60 ? '120' : prefs.fps > 30 ? '60' : '30'}
        options={[
          ['30', '30'],
          ['60', '60'],
          ['120', '120'],
        ]}
        pick={(fps) => set({ fps: Number(fps) })}
      />
      {caps.input && p.touch && (
        <Choice
          name="Touch"
          value={prefs.touch}
          options={[
            ['direct', 'Direct'],
            ['trackpad', 'Trackpad'],
            ['off', 'Off'],
          ]}
          pick={(touch) => set({ touch })}
        />
      )}
      {caps.input && p.touch && prefs.touch === 'direct' && (
        <Choice
          name="One finger"
          value={prefs.drag}
          options={[
            ['scroll', 'Scrolls'],
            ['drag', 'Drags'],
          ]}
          pick={(drag) => set({ drag })}
        />
      )}
      {caps.audio && <Switch name="Computer sound" on={prefs.audio} set={(audio) => set({ audio })} />}
    </>
  );
}

const PATHS = {
  keyboard: 'M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M7 14h10',
  keys: 'M4 5h7v6H4zM13 5h7v6h-7zM4 13h7v6H4zM13 13h7v6h-7z',
  full: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  leave: 'M14 4h5v16h-5M4 12h10M10 8l4 4-4 4',
  close: 'M6 6l12 12M18 6L6 18',
  settings: 'M4 7h10M18 7h2M4 17h2M10 17h10M14 5v4M6 15v4',
} as const;

export function Icon({ name }: { name: keyof typeof PATHS }) {
  return (
    <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" class="icon">
      <path
        d={PATHS[name]}
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}
