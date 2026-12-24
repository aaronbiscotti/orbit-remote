// One Sunshine session, two independent native macOS full-screen windows.
// Neither the Orbit manager nor an inactive Space owns a decoder or sends input.
const { EventEmitter } = require('node:events');
const path = require('node:path');

function spaceTargets(monitors, profile) {
  const displays = [...(monitors || [])].sort((a, b) => Number(!!b.Primary) - Number(!!a.Primary));
  if (displays.length < 2) throw new Error('Two Mac Spaces needs two PC displays. Choose Full screen or Mac window for one display.');
  // Old profiles without a map use the same Sunshine F1/F2 order as Moonlight.
  // Never guess replacements for a partially configured or stale mapping.
  const mapped = profile.monitorMap && Object.keys(profile.monitorMap).length > 0;
  const targets = displays.slice(0, 2).map(({ Index }, slot) =>
    ({ index: Index, output: mapped ? profile.monitorMap[Index] : slot }));
  if (targets.some(({ index, output }) => !Number.isInteger(index) || !Number.isInteger(output) || output < 0 || output > 11) ||
      targets[0].output === targets[1].output) {
    throw new Error('Orbit needs two mapped Sunshine displays. Choose Full screen or Mac window to keep using Moonlight.');
  }
  return targets;
}

// setFullScreen is asynchronous on macOS. Starting both transitions together can
// leave the second window on the local desktop or cancel the first transition.
function enterSpace(win) {
  return new Promise((resolve, reject) => {
    function finish(error) {
      clearTimeout(timer);
      win.removeListener('closed', cancelled);
      win.removeListener('enter-full-screen', entered);
      if (error) reject(error);
      else resolve();
    }
    const cancelled = () => finish(new Error('The monitor window closed.'));
    const entered = () => finish();
    const timer = setTimeout(() => finish(new Error('macOS could not open a full-screen Space. Try reopening the stream.')), 10000);
    win.once('closed', cancelled);
    win.once('enter-full-screen', entered);
    win.show();
    win.setFullScreen(true);
  });
}

class SpaceSession extends EventEmitter {
  constructor({ BrowserWindow, transport, monitors }) {
    super();
    this.BrowserWindow = BrowserWindow;
    this.transport = transport;
    this.targets = spaceTargets(monitors, transport.profile);
    transport.profile = { ...transport.profile, monitorMap: Object.fromEntries(this.targets.map(t => [t.index, t.output])) };
    this.external = true;
    this.windows = [];
    this.epoch = 0;
    this.last = 0;
    this.keys = new Set();
    this.buttons = new Set();
    transport.on('packet', (meta, data) => this.packet(meta, data));
    transport.on('status', status => {
      if (this.closed) return;
      if (status.type === 'connected') {
        clearTimeout(this.connectionTimer);
        this.connected = true;
        this.activateFocused();
      } else if (status.type === 'videoSetup') {
        // Moonlight can negotiate H.264 when the PC lacks an HEVC encoder.
        const codec = status.format === 256 ? 'hevc' : 'h264';
        for (const win of this.windows) this.send(win, 'space:codec', codec);
      } else if (status.type === 'network') {
        this.rtt = status.rtt;
        this.send(this.active, 'video:status', status);
      }
    });
    transport.on('failure', message => this.finish(message));
  }

  createWindow(index) {
    const win = new this.BrowserWindow({
      show: false, width: 1120, height: 700, minWidth: 420, minHeight: 280,
      title: `Orbit · Monitor ${index + 1}`, backgroundColor: '#101113',
      frame: true, fullscreenable: true, simpleFullscreen: false,
      webPreferences: {
        preload: path.join(__dirname, 'space-preload.js'),
        sandbox: true, contextIsolation: true, nodeIntegration: false,
        autoplayPolicy: 'no-user-gesture-required'
      }
    });
    this.windows.push(win);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.webContents.on('page-title-updated', event => event.preventDefault());
    win.webContents.on('render-process-gone', () => this.finish('A monitor stopped responding. Reopen the stream to reconnect.'));
    win.webContents.on('before-input-event', (event, input) => {
      // Keep reload from replacing the decoder. Leave Command-Tab, Mission
      // Control and the standard Mac window menu with the operating system.
      if (input.meta && input.code === 'KeyR') event.preventDefault();
      win.webContents.setIgnoreMenuShortcuts(input.meta && this.remoteEdits && /^Key[ACVXYZ]$/.test(input.code));
    });
    win.on('focus', () => this.activateFocused());
    win.on('blur', () => { if (win === this.active) this.deactivate(); });
    win.on('closed', () => this.finish('Monitor windows closed.'));
    return win;
  }

  async start() {
    const profile = this.transport.profile;
    // Check the helper before asking macOS to switch Spaces. No /launch or
    // /resume is sent until both the route and windows are ready.
    await this.transport.prepare();
    if (this.closed) throw new Error('Monitor windows closed.');
    this.remoteEdits = profile.systemKeys !== 'never';
    // Create both normal windows on the local desktop before moving either.
    const windows = this.targets.map((_, i) => this.createWindow(i));
    const supported = await Promise.all(windows.map(async (win, index) => {
      await win.loadFile(path.join(__dirname, 'space.html'), { query: { monitor: String(index + 1) } });
      return win.webContents.executeJavaScript('window.supportedVideoCodecs');
    }));
    if (supported.every(s => s?.hevc)) profile.codec = 'hevc';
    else if (supported.every(s => s?.h264)) profile.codec = 'h264';
    else throw new Error('Video decoding is unavailable. Choose Full screen in Settings to use Moonlight.');
    for (const win of windows) {
      if (this.closed) throw new Error('Monitor windows closed.');
      this.send(win, 'space:init', { codec: profile.codec, remoteEdits: this.remoteEdits });
      await enterSpace(win);
    }
    this.focus(0);
    const info = await this.transport.start();
    if (this.closed || !info) throw new Error('Monitor windows closed.');
    if (!this.connected) this.connectionTimer = setTimeout(() => this.finish('The PC did not start streaming. Reopen the stream to try again.'), 20000);
    this.launchInfo = {
      external: true, spaces: true,
      // An address choice cannot tell us whether Tailscale is using a relay.
      requested: { resolution: `${info.width}x${info.height}`, fps: info.fps, kbps: info.bitrate, codec: info.codec, route: info.alternate ? 'Fallback address' : 'Primary address' }
    };
    return this.launchInfo;
  }

  focus(index = this.last) {
    if (index !== 0 && index !== 1) return false;
    const win = this.windows[index];
    if (!win || win.isDestroyed() || this.closed) return false;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return true;
  }

  send(win, name, ...args) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(name, ...args);
  }

  activateFocused() {
    if (this.closed || !this.connected) return;
    const win = this.windows.find(w => !w.isDestroyed() && w.isFocused());
    if (!win || this.active === win) return;
    this.deactivate();
    this.active = win;
    this.last = this.windows.indexOf(win);
    this.send(win, 'space:state', { epoch: this.epoch, active: true });
    // Debounce transient focus while swiping across multiple Spaces. Sunshine
    // has no display-change acknowledgement. Discard in-flight frames, allow
    // a round trip for the switch, then wait for a freshly decoded keyframe.
    this.switchTimer = setTimeout(() => {
      if (win !== this.active || !win.isFocused()) return;
      this.transport.selectMonitor(this.targets[this.last].index);
      this.switchTimer = setTimeout(() => {
        this.acceptVideo = true;
        this.transport.requestKey();
        this.retry = setInterval(() => this.transport.requestKey(), 600);
      }, 180 + Math.min(750, 2 * (this.rtt || 0)));
    }, 60);
    this.frameTimer = setTimeout(() => this.finish('No new video arrived. Reopen the stream or choose Full screen in Settings.'), 12000);
  }

  deactivate() {
    clearTimeout(this.switchTimer);
    clearTimeout(this.frameTimer);
    clearInterval(this.retry);
    this.epoch++;
    this.acceptVideo = this.receivedKey = this.live = false;
    for (const vk of this.keys) this.transport.input({ type: 'key', action: 'up', vk, modifiers: 0 });
    for (const button of this.buttons) this.transport.input({ type: 'mouse', action: 'release', button });
    this.keys.clear();
    this.buttons.clear();
    // The old renderer may already be suspended by macOS. Never wait for
    // credits from it or let late acknowledgements affect the next decoder.
    this.transport.discardPending();
    this.send(this.active, 'space:state', { epoch: this.epoch, active: false });
    this.active = null;
  }

  packet(meta, data) {
    if (!this.active || !this.acceptVideo || (!this.receivedKey && !(meta.kind === 1 && meta.key))) {
      if (meta.kind === 1) this.transport.ack(meta.id);
      return;
    }
    this.receivedKey = true;
    this.send(this.active, 'video:packet', meta, data);
  }

  handle(sender, action, epoch, data) {
    const win = this.windows.find(w => !w.isDestroyed() && w.webContents === sender);
    if (this.closed || !win) return;
    if (action === 'hidden' && this.active === win) this.deactivate();
    if (action === 'visible' && win.isFocused()) this.activateFocused();
    if (win !== this.active || epoch !== this.epoch) return;
    if (action === 'ack') return this.transport.ack(data);
    if (action === 'keyframe' && this.acceptVideo) return this.transport.requestKey();
    if (!win.isFocused()) return;
    if (action === 'monitor' && (data === 0 || data === 1)) return this.focus(data);
    if (action === 'drawn' && this.receivedKey && !this.live) {
      clearInterval(this.retry);
      clearTimeout(this.frameTimer);
      this.live = true;
      this.send(win, 'space:live');
    }
    if (action !== 'input' || !this.live || !data) return;
    if (data.type === 'key' && Number.isInteger(data.vk) && data.vk > 0 && data.vk <= 255) {
      if (data.action === 'down') this.keys.add(data.vk);
      else if (data.action !== 'up' || !this.keys.delete(data.vk)) return;
    } else if (data.type === 'mouse') {
      if (data.action === 'down') this.buttons.add(data.button);
      if (['up', 'release'].includes(data.action) && !this.buttons.delete(data.button)) return;
    } else return;
    this.transport.input(data);
  }

  // Use the real Mac menu bar so the user can always return without remembering
  // a shortcut. Restore the application's original menus on every exit path.
  installMenu(Menu, release, close) {
    const original = Menu.getApplicationMenu();
    const menu = Menu.buildFromTemplate([
      { role: 'appMenu' }, { role: 'fileMenu' }, { role: 'editMenu' },
      { label: 'Monitors', submenu: [
        { label: 'Monitor 1', accelerator: 'Alt+1', click: () => this.focus(0) },
        { label: 'Monitor 2', accelerator: 'Alt+2', click: () => this.focus(1) },
        { type: 'separator' },
        { label: 'Return to Orbit', click: release },
        { role: 'togglefullscreen' },
        { label: 'Close Both Monitors', click: close }
      ] },
      { role: 'windowMenu' }
    ]);
    Menu.setApplicationMenu(menu);
    this.once('stopped', () => Menu.setApplicationMenu(original));
  }

  // The manager's hidden desktop canvas must never inject input.
  input() {}

  finish(message) {
    if (this.closed) return;
    this.stop();
    this.emit('status', { type: 'closed', message });
  }

  stop() {
    if (this.closed) return this.stopping;
    this.closed = true;
    clearTimeout(this.connectionTimer);
    this.deactivate();
    this.stopping = this.transport.stop();
    for (const win of this.windows) if (!win.isDestroyed()) win.destroy();
    this.windows.length = 0;
    this.emit('stopped');
    return this.stopping;
  }
}

module.exports = { SpaceSession, spaceTargets, enterSpace };
