import type { DisplayInfo, HostCaps } from '@xrra/core';
import { randomBytes, randomCode, toB64, toBase32 } from '@xrra/core';
import type { Address, HostData, HostPlatform, OpenScreen, Problem, RelayConfig } from './platform.ts';

const KEY = 'xrra-host';

/** An ordinary browser tab: it can show what is on this computer, but not add monitors or take input. */
export class BrowserPlatform implements HostPlatform {
  readonly os = 'browser';
  readonly name = 'the shared computer';
  readonly grace = 20;
  readonly shown = true;
  readonly relays: readonly RelayConfig[] = [
    {
      id: 'web',
      url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws`,
      code: randomCode(8),
      onDemand: false,
    },
  ];
  readonly addresses: readonly Address[] = [{ relay: 'web', url: `${location.origin}/`, label: location.host }];
  private stream: MediaStream | null = null;
  private rev = 0;
  private readonly listeners = new Set<() => void>();

  get caps(): HostCaps {
    const audio = (this.stream?.getAudioTracks().length ?? 0) > 0;
    return { extend: false, input: false, touch: false, pen: false, audio };
  }
  get displays(): DisplayInfo[] {
    const s = this.stream?.getVideoTracks()[0]?.getSettings();
    if (!s) return [];
    const { width: w = 1920, height: h = 1080 } = s;
    return [{ id: 'shared', name: 'Shared screen', x: 0, y: 0, w, h, primary: true }];
  }
  get problems(): Problem[] {
    if (!navigator.mediaDevices?.getDisplayMedia)
      return [
        {
          id: 'capture',
          level: 'blocking',
          title: 'This browser cannot share its screen',
          detail: 'Use Chrome, Edge, Firefox or Safari on a computer, or install the desktop app.',
        },
      ];
    return [];
  }

  async load(): Promise<HostData> {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as HostData | null;
      if (saved?.key) return saved;
    } catch {}
    const data: HostData = { key: toB64(randomBytes(32)), id: toBase32(randomBytes(10)), devices: [] };
    this.save(data);
    return data;
  }
  save(data: HostData): void {
    try {
      localStorage.setItem(KEY, JSON.stringify(data));
    } catch {}
  }
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private changed(): void {
    for (const l of this.listeners) l();
  }

  async pick(): Promise<void> {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 60, max: 60 } },
      audio: true,
    });
    for (const t of this.stream?.getTracks() ?? []) t.stop();
    this.stream = stream;
    this.rev++;
    stream.getVideoTracks()[0]?.addEventListener('ended', () => {
      if (this.stream !== stream) return;
      this.stream = null;
      this.rev++;
      this.changed();
    });
    this.changed();
  }

  open(): Promise<OpenScreen> {
    const d = this.displays[0];
    if (!d) return Promise.reject(new Error('Choose what to share on the computer first.'));
    return Promise.resolve({ displayId: d.id, mode: 'mirror', w: d.w, h: d.h, fps: 60, rev: this.rev });
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
  capture(_screen: OpenScreen, audio: boolean): Promise<MediaStream> {
    const tracks = (audio ? this.stream?.getAudioTracks() : this.stream?.getVideoTracks()) ?? [];
    if (!tracks.length) return Promise.reject(new Error('Choose what to share on the computer first.'));
    // Clones, because the engine stops what it was given while the person is still sharing.
    return Promise.resolve(new MediaStream(tracks.map((t) => t.clone())));
  }
  input(): void {}
  release(): void {}
  fix(): Promise<void> {
    return Promise.resolve();
  }
}
