import { render } from 'preact';
import '../shared/ui.css';
import './host.css';
import { HostApp } from './app.tsx';
import type { HostBridge } from './bridge.ts';
import { BrowserPlatform } from './browser-platform.ts';
import { DesktopPlatform } from './desktop-platform.ts';
import { HostEngine } from './engine.ts';

declare global {
  interface Window {
    xrraBridge?: HostBridge;
    /** For tests and the browser's console. */
    xrraEngine?: HostEngine;
  }
}

async function main(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) return;
  const bridge = window.xrraBridge;
  const engine = await new HostEngine(bridge ? await DesktopPlatform.create(bridge) : new BrowserPlatform()).start();
  window.xrraEngine = engine;
  // Say goodbye, so devices know right away instead of waiting for a timeout.
  if (bridge) bridge.onQuit(() => engine.stop('quit'));
  else addEventListener('pagehide', () => engine.stop('quit'));
  render(<HostApp engine={engine} />, root);
}
main();
