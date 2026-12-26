import { render } from 'preact';
import '../shared/ui.css';
import './host.css';
import { HostApp } from './app.tsx';
import { BrowserPlatform } from './browser-platform.ts';
import { HostEngine } from './engine.ts';
import type { HostPlatform } from './platform.ts';

declare global {
  interface Window {
    /** Put there by the desktop app's preload script. */
    xrraPlatform?: () => Promise<HostPlatform>;
    xrraEngine?: HostEngine;
  }
}

async function main(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) return;
  const platform = window.xrraPlatform ? await window.xrraPlatform() : new BrowserPlatform();
  const engine = await new HostEngine(platform).start();
  window.xrraEngine = engine;
  // Say goodbye, so devices know right away instead of waiting for a timeout.
  addEventListener('pagehide', () => {
    engine.stop('quit');
  });
  render(<HostApp engine={engine} />, root);
}
main();
