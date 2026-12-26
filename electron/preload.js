const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, data) => callback(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('orbit', {
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  setStreamSettings: (settings) => ipcRenderer.invoke('settings:stream', settings),
  checkForUpdates: () => ipcRenderer.invoke('app:check-updates'),
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  maximizeWindow: () => ipcRenderer.invoke('window:maximize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  copyText: (text) => ipcRenderer.invoke('app:copy-text', { text }),
  setupMonitorKeys: () => ipcRenderer.invoke('settings:monitor-keys'),
  setStreamShortcut: (action, accelerator) => ipcRenderer.invoke('settings:set-stream-shortcut', { action, accelerator }),

  // Windows Host Mode APIs
  getHostStatus: () => ipcRenderer.invoke('host:get-status'),
  enableSystemAccess: () => ipcRenderer.invoke('host:enable-system-access'),
  pairMac: (pairingId, pin, name) => ipcRenderer.invoke('host:pair-mac', { pairingId, pin, name }),
  revokeClient: (uuid) => ipcRenderer.invoke('host:revoke-client', { uuid }),
  setKeepAwake: (enabled) => ipcRenderer.invoke('host:keep-awake', { enabled }),

  // Mac / Remote Takeover Client APIs
  listPcs: () => ipcRenderer.invoke('client:list-pcs'),
  addPc: (address) => ipcRenderer.invoke('client:add-pc', { address }),
  removePc: (address) => ipcRenderer.invoke('client:remove-pc', { address }),
  startPairing: (address) => ipcRenderer.invoke('client:start-pair', { address }),
  cancelPairing: () => ipcRenderer.invoke('client:cancel-pair'),
  connectToPc: address => ipcRenderer.invoke('client:connect', { address }),
  disconnectSession: () => ipcRenderer.invoke('client:disconnect'),
  send: (payload) => ipcRenderer.send('client:send', payload),
  syncClipboardToPc: () => ipcRenderer.invoke('client:sync-clipboard-to-pc'),
  uploadFileDialog: (remoteDir) => ipcRenderer.invoke('client:upload-file-dialog', { remoteDir }),

  ensureControl: () => ipcRenderer.invoke('client:ensure-control'),
  focusVideo: index => ipcRenderer.invoke('video:focus', index),
  startVideo: (options) => ipcRenderer.invoke('video:start', options),
  onVideoStatus: callback => subscribe('video:status', callback),
  onEvent: callback => subscribe('client:event', callback),
  onPairComplete: callback => subscribe('client:pair-Complete', callback),
  onDisconnected: callback => subscribe('client:disconnected', callback),
  onUpdateEvent: callback => subscribe('app:update-event', callback)
});
