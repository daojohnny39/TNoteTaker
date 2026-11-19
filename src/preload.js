'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tnt', {
  getStatus: () => ipcRenderer.invoke('whisper:status'),
  onStatus: (callback) => ipcRenderer.on('whisper:status', (_event, status) => callback(status)),
  transcribe: (pcm, prompt, final) => ipcRenderer.invoke('whisper:transcribe', { pcm, prompt, final }),
  voicePrint: (pcm) => ipcRenderer.invoke('voice:print', pcm),
  getStartupFile: () => ipcRenderer.invoke('app:startup-file'),
  getUpdateStatus: () => ipcRenderer.invoke('update:status'),
  onUpdateStatus: (callback) => ipcRenderer.on('update:status', (_event, update) => callback(update)),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  getBranches: () => ipcRenderer.invoke('update:branches'),
  switchBranch: (branch) => ipcRenderer.invoke('update:switch', branch),
  getPrefs: () => ipcRenderer.invoke('prefs:get'),
  setPrefs: (patch) => ipcRenderer.invoke('prefs:set', patch),
  saveTranscript: (text, name) => ipcRenderer.invoke('transcript:save', { text, name }),
  // Saving the recording, a block at a time (see main.js).
  beginRecordingSave: (name, samples) => ipcRenderer.invoke('recording:begin-save', { name, samples }),
  writeRecording: (id, pcm) => ipcRenderer.invoke('recording:write', { id, pcm }),
  finishRecordingSave: (id) => ipcRenderer.invoke('recording:finish-save', id),
  abortRecordingSave: (id) => ipcRenderer.invoke('recording:abort-save', id),
  getAiStatus: () => ipcRenderer.invoke('ai:status'),
  onAiStatus: (callback) => ipcRenderer.on('ai:status', (_event, accounts) => callback(accounts)),
  refreshAi: () => ipcRenderer.invoke('ai:refresh'),
  signIn: (id, method) => ipcRenderer.invoke('ai:sign-in', id, method),
  cancelSignIn: (id) => ipcRenderer.invoke('ai:cancel-sign-in', id),
  openSignInPage: (id) => ipcRenderer.invoke('ai:open-sign-in-page', id),
  submitSignInCode: (id, code) => ipcRenderer.invoke('ai:submit-code', id, code),
  signOut: (id) => ipcRenderer.invoke('ai:sign-out', id),
  testAi: (id) => ipcRenderer.invoke('ai:test', id),
});
