import type { InputEvent } from '@xrra/core';
import type { HostBridge, HostState } from './bridge.ts';
import type { HostData, HostPlatform, HostSettings, OpenScreen, ScreenRequest } from './platform.ts';

/** The desktop app, seen from its own window. */
export class DesktopPlatform implements HostPlatform {
  private readonly listeners = new Set<() => void>();

  private constructor(
    private readonly bridge: HostBridge,
    private now: HostState,
  ) {
    bridge.onState((s) => {
      this.now = s;
      for (const l of this.listeners) l();
    });
  }
  static async create(bridge: HostBridge): Promise<DesktopPlatform> {
    return new DesktopPlatform(bridge, await bridge.state());
  }

  get os() {
    return this.now.os;
  }
  get name() {
    return this.now.name;
  }
  get caps() {
    return this.now.caps;
  }
  get relays() {
    return this.now.relays;
  }
  get addresses() {
    return this.now.addresses;
  }
  get displays() {
    return this.now.displays;
  }
  get problems() {
    return this.now.problems;
  }
  get stable() {
    return this.now.stable;
  }
  get grace() {
    return this.now.grace;
  }
  get shown() {
    return this.now.shown;
  }
  get settings() {
    return this.now.settings;
  }
  get network() {
    return this.now.network;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  load(): Promise<HostData> {
    return this.bridge.load();
  }
  save(data: HostData): void {
    this.bridge.save(data);
  }
  open(request: ScreenRequest): Promise<OpenScreen> {
    return this.bridge.open(request);
  }
  close(key: string): Promise<void> {
    return this.bridge.close(key);
  }

  async capture(screen: OpenScreen, audio: boolean): Promise<MediaStream> {
    await this.bridge.aim(screen.displayId);
    // Sound can only be had together with a picture.
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: audio
        ? { frameRate: 1, width: { max: 320 } }
        : { width: { max: screen.w }, height: { max: screen.h }, frameRate: { ideal: screen.fps, max: screen.fps } },
      audio: audio && { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    if (!audio) return stream;
    for (const t of stream.getVideoTracks()) t.stop();
    return new MediaStream(stream.getAudioTracks());
  }

  input(key: string, events: readonly InputEvent[]): void {
    this.bridge.input(key, events);
  }
  release(key: string): void {
    this.bridge.release(key);
  }
  fix(id: string): Promise<void> {
    return this.bridge.fix(id);
  }
  setSettings(patch: Partial<HostSettings>): void {
    this.bridge.setSettings(patch);
  }
  worked(): Promise<number | undefined> {
    return this.bridge.worked();
  }
  /** Every Linux desktop has settings of its own, and the app knows none of them. */
  get arrange() {
    return this.os === 'linux' ? undefined : () => this.bridge.arrange();
  }
  report(seen: Record<string, unknown>): Promise<string> {
    return this.bridge.report(seen);
  }
  check(): Promise<void> {
    return this.bridge.check();
  }
  newcomer(peer: string): void {
    this.bridge.newcomer(peer);
  }
  settle(): void {
    this.bridge.settle();
  }
}
