import { expect, it } from 'vitest';
import type { HostBridge, HostState } from '../src/host/bridge.ts';
import { DesktopPlatform } from '../src/host/desktop-platform.ts';

it('offers to arrange monitors only where the system has a page for that', async () => {
  let opened = 0;
  const on = (os: HostState['os']) => {
    const bridge = { state: () => Promise.resolve({ os }), onState: () => {}, arrange: () => opened++ };
    return DesktopPlatform.create(bridge as unknown as HostBridge);
  };
  for (const os of ['windows', 'mac'] as const) (await on(os)).arrange?.();
  expect(opened).toBe(2);
  expect((await on('linux')).arrange).toBeUndefined();
});
