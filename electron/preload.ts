/**
 * VOKALI — preload.
 *
 * Le seul point de contact entre le renderer (Svelte) et le main : une API
 * minimale exposée via contextBridge. Le renderer n'a ni Node ni accès disque
 * direct (contextIsolation + sandbox activés), tout passe par invoke/on.
 */

import { contextBridge, ipcRenderer } from 'electron';
import type { DownloadProgress, TrackMeta, VokaliApi, YtdlpStatus } from '../src/lib/ipc-types';

const api: VokaliApi = {
  platform: process.platform,
  downloadTrack: (url) => ipcRenderer.invoke('track:download', url) as Promise<TrackMeta>,
  readTrack: (id) => ipcRenderer.invoke('track:read', id) as Promise<Uint8Array>,
  listLibrary: () => ipcRenderer.invoke('lib:list') as Promise<TrackMeta[]>,
  deleteTrack: (id) => ipcRenderer.invoke('track:delete', id) as Promise<TrackMeta[]>,
  ytdlpStatus: () => ipcRenderer.invoke('ytdlp:status') as Promise<YtdlpStatus>,
  onDownloadProgress(cb) {
    const listener = (_e: Electron.IpcRendererEvent, p: DownloadProgress): void => cb(p);
    ipcRenderer.on('track:progress', listener);
    return () => ipcRenderer.removeListener('track:progress', listener);
  },
  onFocusInput(cb) {
    const listener = (): void => cb();
    ipcRenderer.on('ui:focus-input', listener);
    return () => ipcRenderer.removeListener('ui:focus-input', listener);
  }
};

contextBridge.exposeInMainWorld('vokali', api);
