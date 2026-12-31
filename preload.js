'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('bgmLogViewer', {
  getInitData: () => ipcRenderer.invoke('bgm-sync:get-logs'),
  triggerSync: () => ipcRenderer.invoke('bgm-sync:trigger-sync'),
  triggerFullSync: () => ipcRenderer.invoke('bgm-sync:trigger-full-sync'),
  clearLogs: () => ipcRenderer.invoke('bgm-sync:clear-logs'),
  revealLogFile: () => ipcRenderer.invoke('bgm-sync:reveal-log-file'),
  closeWindow: () => ipcRenderer.invoke('bgm-sync:close-log-window'),
  onLogAppend: (cb) => {
    const handler = (_evt, entry) => cb(entry)
    ipcRenderer.on('bgm-sync:log-append', handler)
    return () => ipcRenderer.removeListener('bgm-sync:log-append', handler)
  },
  onSyncState: (cb) => {
    const handler = (_evt, syncing) => cb(Boolean(syncing))
    ipcRenderer.on('bgm-sync:sync-state', handler)
    return () => ipcRenderer.removeListener('bgm-sync:sync-state', handler)
  }
})
