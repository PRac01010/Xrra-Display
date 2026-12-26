import { contextBridge, ipcRenderer } from 'electron';
import type { HostBridge, HostState } from '../../../web/src/host/bridge.ts';

const bridge: HostBridge = {
  state: () => ipcRenderer.invoke('state'),
  onState: (listener) => {
    ipcRenderer.on('state', (_e, s: HostState) => listener(s));
  },
  load: () => ipcRenderer.invoke('load'),
  save: (data) => ipcRenderer.send('save', data),
  open: (request) => ipcRenderer.invoke('open', request),
  close: (key) => ipcRenderer.invoke('close', key),
  aim: (displayId) => ipcRenderer.invoke('aim', displayId),
  input: (key, events) => ipcRenderer.send('input', key, events),
  release: (key) => ipcRenderer.send('release', key),
  fix: (id) => ipcRenderer.invoke('fix', id),
  setSettings: (patch) => ipcRenderer.send('settings', patch),
  worked: () => ipcRenderer.invoke('worked'),
  arrange: () => ipcRenderer.send('arrange'),
  report: (seen) => ipcRenderer.invoke('report', seen),
  check: () => ipcRenderer.invoke('check'),
  newcomer: (peer) => ipcRenderer.send('newcomer', peer),
  settle: () => ipcRenderer.send('settle'),
  onQuit: (listener) => {
    ipcRenderer.on('quit', () => {
      listener().finally(() => ipcRenderer.send('quit-ready'));
    });
  },
};
contextBridge.exposeInMainWorld('xrraBridge', bridge);
