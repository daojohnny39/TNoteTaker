'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tnt', {
  getStatus: () => ipcRenderer.invoke('whisper:status'),
  onStatus: (callback) => ipcRenderer.on('whisper:status', (_event, status) => callback(status)),
  transcribe: (pcm, prompt, final) => ipcRenderer.invoke('whisper:transcribe', { pcm, prompt, final }),
  getStartupFile: () => ipcRenderer.invoke('app:startup-file'),
});
