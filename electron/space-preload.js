const { contextBridge, ipcRenderer } = require('electron');

// These windows have no access to PC profiles, files, pairing or host controls.
let epoch = 0;
const send = (action, data) => ipcRenderer.send('space:command', action, epoch, data);
function subscribe(name, callback) {
  const listener = (_event, ...args) => callback(...args);
  ipcRenderer.on(name, listener);
  return () => ipcRenderer.removeListener(name, listener);
}
contextBridge.exposeInMainWorld('orbit', {
  onInit: callback => subscribe('space:init', callback),
  onState: callback => subscribe('space:state', state => { epoch = state.epoch; callback(state.active); }),
  onCodec: callback => subscribe('space:codec', callback),
  onLive: callback => subscribe('space:live', callback),
  onVideoPacket: callback => subscribe('video:packet', callback),
  onVideoStatus: callback => subscribe('video:status', callback),
  ackVideo: id => send('ack', id),
  requestVideoKeyframe: () => send('keyframe'),
  videoMetrics: () => {},
  drawn: () => send('drawn'),
  monitor: index => send('monitor', index),
  visibility: visible => send(visible ? 'visible' : 'hidden'),
  input: event => send('input', event)
});
