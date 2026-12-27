// Run with Electron on a Mac. No network, host credentials or real PC input.
// Two solid-color Annex B IDRs from ffmpeg's 128x96 color source (SEI stripped).
const { app, BrowserWindow, ipcMain, Menu } = require('electron');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { VideoSession } = require('../electron/video-session');
const { SpaceSession } = require('../electron/space-session');
const frames = {
  h264: [
    'AAAAAWdkAAqs2UINsBEAAAMAAQAAAwAyDxIllgAAAAFo6+PLIsAAAAFliIQAK//+2OfzLJOXerfoNNpEtqlw6svdwqUDRm6rUExVCP08CRGJfrUAAXECaxc=',
    'AAAAAWdkAAqs2UINsBEAAAMAAQAAAwAyDxIllgAAAAFo6+PLIsAAAAFliIQAK//+2OfzLKf02rvwrMSZiqXDqy93CpQNGbqtQTFUI/TwJEYl+tQABcQJrF0='
  ],
  hevc: [
    'AAAAAUABDAH//wFgAAADAJAAAAMAAAMAHpWYCQAAAAFCAQEBYAAAAwCQAAADAAADAB6gECBhZZWaSTK8BaAgAAADACAAAAMDIQAAAAFEAcFytCJAAAABKAGvHYD3z4D/8cwfyl4XM5WuvrNYvIr4',
    'AAAAAUABDAH//wFgAAADAJAAAAMAAAMAHpWYCQAAAAFCAQEBYAAAAwCQAAADAAADAB6gECBhZZWaSTK8BaAgAAADACAAAAMDIQAAAAFEAcFytCJAAAABKAGvHYD3z4D/+JD6O3eHlpa6+s1i8ivg'
  ]
};

async function until(check, message) {
  for (let tries = 0; tries < 180; tries++) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(message);
}
app.on('browser-window-created', (_, win) => {
  for (const event of ['focus', 'blur', 'enter-full-screen', 'leave-full-screen', 'closed']) {
    win.on(event, () => console.log('window', win.id, event));
  }
  win.webContents.on('console-message', (_event, level, message) => console.log('renderer', level, message));
  win.webContents.on('preload-error', (_event, _file, error) => console.error(error));
});
async function run() {
  const transport = new VideoSession({ profile: { monitorMap: { 0: 1, 1: 0 } } });
  let starts = 0, selected, sequence = 0, timer;
  transport.prepare = async () => {};
  transport.start = async () => {
    starts++;
    transport.emit('status', { type: 'connected' });
    return { width: 128, height: 96, fps: 30, bitrate: 6000, codec: transport.profile.codec };
  };
  transport.command = command => {
    if (command === 'K 112 1 7') selected = 0;
    if (command === 'K 113 1 7') selected = 1;
  };
  const session = new SpaceSession({ BrowserWindow, transport, monitors: [{ Index: 0, Primary: true }, { Index: 1 }] });
  ipcMain.on('space:command', (event, ...args) => session.handle(event.sender, ...args));
  session.on('status', status => console.log('session', status));
  try {
    const originalMenu = Menu.getApplicationMenu();
    const start = performance.now();
    const info = await session.start();
    session.installMenu(Menu, () => {}, () => session.stop());
    const menu = Menu.getApplicationMenu().items.find(item => item.label === 'Monitors').submenu;
    console.log('requested', info.requested);
    assert.equal(session.windows.length, 2);
    const [first, second] = session.windows;
    for (const win of session.windows) {
      assert.equal(win.isFullScreen(), true);
      assert.equal(win.isSimpleFullScreen(), false);
    }
    timer = setInterval(() => {
      if (selected === undefined) return;
      const id = ++sequence;
      transport.pending.add(id);
      transport.emit('packet', { kind: 1, key: true, timestamp: id * 33333, id },
        Buffer.from(frames[transport.profile.codec][selected], 'base64'));
    }, 33);
    const pixel = win => win.webContents.executeJavaScript(
      'Array.from(document.querySelector("canvas").getContext("2d").getImageData(32,32,1,1).data)');
    const active = win => session.active === win && win.isFocused() && session.live;
    await until(() => active(first), 'First monitor did not present video');
    console.log('First live synthetic frame after', Math.round(performance.now() - start), 'ms including Space transitions');
    const blue = await pixel(first); // Primary PC monitor maps to Sunshine F2.
    assert.ok(blue[2] > 200 && blue[0] < 50, String(blue));
    const inputs = [];
    transport.input = event => inputs.push(event);
    // Exercise real Chromium pointer lock and the sandboxed input path without a PC.
    const captured = await first.webContents.executeJavaScript(`
      new Promise(resolve => {
        document.addEventListener('pointerlockerror', () => resolve(false), { once: true });
        document.addEventListener('pointerlockchange', () => {
          const canvas = document.querySelector('canvas');
          canvas.dispatchEvent(new MouseEvent('mousemove', { movementX: -9, movementY: 4 }));
          resolve(document.pointerLockElement === canvas);
        }, { once: true });
        window.dispatchEvent(new KeyboardEvent('keydown', {
          code: 'KeyM', ctrlKey: true, altKey: true, shiftKey: true
        }));
      })`, true);
    assert.equal(captured, true, 'Game mouse failed to capture the pointer');
    await until(() => inputs.some(p => p.action === 'relative' && p.dx === -9 && p.dy === 4), 'Relative mouse event missing');
    await first.webContents.executeJavaScript('window.dispatchEvent(new KeyboardEvent("keydown", {code:"Escape"}))');
    await until(() => first.webContents.executeJavaScript('!document.pointerLockElement'), 'Game mouse failed to release');
    await first.webContents.executeJavaScript(
      'window.dispatchEvent(new KeyboardEvent("keydown", {code:"KeyA"}))');
    await until(() => inputs.some(p => p.vk === 65 && p.action === 'down'), 'Focused keyboard event missing');
    // Exercise the built-in keyboard route through the sandboxed preload.
    await first.webContents.executeJavaScript(
      'window.dispatchEvent(new KeyboardEvent("keydown", {code:"Digit2", altKey:true}))');
    await until(() => active(second), 'Second monitor did not present video');
    assert.ok(inputs.some(p => p.vk === 65 && p.action === 'up'), 'Blur failed to release the key');
    const red = await pixel(second);
    assert.ok(red[0] > 200 && red[2] < 50, String(red));
    assert.deepEqual(await pixel(first), blue);
    menu.items[0].click();
    await until(() => active(first), 'Returning to the first Space failed');
    assert.deepEqual(await pixel(second), red);
    assert.equal(starts, 1);
    clearInterval(timer);
    second.close();
    await until(() => first.isDestroyed() && second.isDestroyed(), 'Closing one Space must close both');
    assert.equal(transport.closed, true);
    assert.equal(Menu.getApplicationMenu(), originalMenu);
    console.log('PASS: two macOS full-screen windows, one stream, decoded distinct frames and preserved inactive canvases.');
  } finally {
    clearInterval(timer);
    await session.stop();
  }
}
// Use the real manager and preload with a sample PC. No saved profiles or network.
async function checkDesktop() {
  const pc = { address: 'studio.test', name: 'Studio PC', paired: true, online: true };
  const streamShortcuts = { release: 'Control+Alt+Shift+Z', close: 'Control+Alt+Shift+Q' };
  ipcMain.handle('app:info', () => ({ clientConfig: {
    computers: [pc], qualityMode: 'balanced', macStream: { windowMode: 'spaces' }, streamShortcuts
  } }));
  ipcMain.handle('client:list-pcs', () => [pc]);
  ipcMain.handle('client:connect', () => ({ videoAvailable: true }));
  ipcMain.handle('video:start', () => ({ spaces: true, requested: {
    resolution: '2560x1440', fps: 120, kbps: 12000, codec: 'HEVC', route: 'Fallback address'
  } }));
  const win = new BrowserWindow({
    width: 680, height: 640, frame: false, titleBarStyle: 'hidden',
    webPreferences: { preload: require.resolve('../electron/preload.js') }
  });
  const evaluate = script => win.webContents.executeJavaScript(script);
  try {
    await win.loadFile(require.resolve('../electron/index.html'));
    await until(() => evaluate('!!document.querySelector("#pcCardsGrid .accent-pill-btn")'), 'Missing Connect');
    await evaluate('document.querySelector("#pcCardsGrid .accent-pill-btn").click()');
    await until(() => evaluate('document.querySelector("#openSecondSpace").checkVisibility()'), 'Missing Monitor 2');
    for (const [width, height] of [[680, 640], [500, 480]]) {
      win.setContentSize(width, height);
      await until(() => evaluate(`innerWidth === ${width} && innerHeight === ${height}`), 'Window resize failed');
      const screens = await evaluate(`(() => {
        const buttons = ['#openStreamWindowBtn', '#openSecondSpace', '#streamDetailsBtn', '#sessionQualitySelect', '#sasBtn']
          .map(selector => document.querySelector(selector));
        if (buttons.some(button => !button.checkVisibility() || button.disabled)) return false;
        const [a, b] = buttons.map(button => button.getBoundingClientRect());
        const panel = document.querySelector('#externalStreamPanel');
        if (a.top !== b.top || a.right > b.left || panel.scrollHeight > panel.clientHeight) return false;
        for (const el of [panel, document.querySelector('.session-header'), document.querySelector('.session-footer')]) {
          if (el.scrollWidth > el.clientWidth) return false;
        }
        return [a, b].map(rect => ({
          x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 3), width: 1, height: 1
        }));
      })()`);
      assert.ok(screens, 'Monitor controls clipped at ' + width);
      // Layout can finish before the compositor replaces the loading screen.
      let image;
      await until(async () => {
        image = await win.webContents.capturePage();
        const [left, right] = screens.map(rect => image.crop(rect).toBitmap());
        return !left.equals(right);
      }, 'Waiting for two distinct monitor illustrations');
      if (width === 680) {
        const fs = require('node:fs');
        fs.mkdirSync('dist', { recursive: true });
        fs.writeFileSync('dist/orbit-desktop.png', image.toPNG());
      }
      assert.equal(await evaluate(`(() => {
        const details = document.querySelector('#streamDetails');
        document.querySelector('#streamDetailsBtn').click();
        const visible = details.matches(':popover-open') && details.innerText.includes('Fallback address') &&
          details.innerText.includes('Release mouse') && !details.innerText.includes('Minimize');
        details.querySelector('button').click();
        return visible && !details.matches(':popover-open');
      })()`), true);
    }
    console.log('PASS: Desktop controls and stream details at 680x640 and 500x480.');
  } finally {
    win.destroy();
  }
}

app.on('window-all-closed', () => {});
setTimeout(() => { console.error('Mac Spaces smoke timed out'); app.exit(1); }, 55000);
app.whenReady().then(run).then(checkDesktop).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
