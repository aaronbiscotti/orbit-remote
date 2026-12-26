const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const childProcess = require('node:child_process');
const { PassThrough } = require('node:stream');
const { macProfile } = require('../electron/native-video-session');
const { VideoSession } = require('../electron/video-session');
const { SpaceSession, spaceTargets, enterSpace } = require('../electron/space-session');

const monitors = [{ Index: 0 }, { Index: 1, Primary: true }];
const profile = { monitorMap: { 0: 1, 1: 0 } };

test('primary PC display comes first and uses its paired DXGI output', () => {
  assert.deepEqual(spaceTargets(monitors, profile), [0, 1]);
  assert.throws(() => spaceTargets([monitors[0]], profile), /two PC displays/);
  assert.throws(() => spaceTargets([monitors[0], monitors[0]], {}), /mapped/);
  assert.deepEqual(spaceTargets(monitors, { monitorMap: { 0: 2, 1: 11 } }), [11, 2]);
  assert.deepEqual(spaceTargets(monitors, {}), [0, 1]);
  for (const map of [{0: 0}, {0: 1, 1: 1}, {0: 12, 1: 0}, {0: -1, 1: 0}]) {
    assert.throws(() => spaceTargets(monitors, { monitorMap: map }), /mapped/);
  }
});

test('macOS transition waits on the native event and cancels if the user closes the window', async () => {
  const calls = [];
  const win = Object.assign(new EventEmitter(), {
    show() { calls.push('show'); },
    setFullScreen(flag) { calls.push(flag); }
  });
  const transition = enterSpace(win).then(() => calls.push('ready'));
  await Promise.resolve();
  assert.deepEqual(calls, ['show', true]);
  win.emit('enter-full-screen');
  await transition;
  assert.equal(calls[2], 'ready');
  const cancelled = enterSpace(win);
  win.emit('closed');
  await assert.rejects(cancelled, /closed/);
  assert.equal(win.listenerCount('enter-full-screen'), 0);
});

function createSession(t, transport) {
  const session = new SpaceSession({ transport, monitors });
  let front;
  class Window extends EventEmitter {
    constructor() {
      super();
      this.sent = [];
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler() {},
        send: (...args) => this.sent.push(args),
        isDestroyed: () => this.destroyed
      });
    }
    isFocused() { return front === this; }
    isDestroyed() { return !!this.destroyed; }
    isMinimized() { return false; }
    show() {}
    focus() {
      if (front === this) return;
      const old = front;
      front = this;
      old?.emit('blur');
      this.emit('focus');
    }
    blur() { front = undefined; this.emit('blur'); }
    destroy() { this.destroyed = true; this.emit('closed'); }
    handle(action, data, epoch = session.epoch) { session.handle(this.webContents, action, epoch, data); }
    packets() { return this.sent.filter(([name]) => name === 'video:packet').map(([, meta]) => meta.id); }
  }
  session.BrowserWindow = Window;
  t.after(() => session.stop());
  return session;
}

test('Spaces prepares hidden windows during route selection, then launches 720p60 Low Data', async t => {
  const route = Promise.withResolvers();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
  });
  child.stdin.on('finish', () => child.emit('close'));
  t.mock.method(childProcess, 'spawn', () => child);
  const transport = new VideoSession({
    helper: process.execPath, identityPath: require.resolve('../package.json'),
    profile: macProfile({ host: '192.0.2.1', fps: 120, appId: 1 }, { windowMode: 'spaces', streamSize: '720p60' }, 'low'),
    check: () => route.promise,
    send: async (host, port, identity, pin, endpoint, { params, onPeer }) => {
      if (endpoint === 'serverinfo') {
        onPeer(host);
        return '<currentgame>0</currentgame>';
      }
      assert.equal(endpoint, 'launch');
      assert.equal(params.mode, '1280x720x60');
      return '<sessionUrl0>rtsp://192.0.2.1</sessionUrl0>';
    }
  });
  const session = createSession(t, transport);
  let loaded = 0, shown = 0;
  Object.assign(session.BrowserWindow.prototype, {
    loadFile() { loaded++; this.webContents.executeJavaScript = () => ({ hevc: true }); },
    setFullScreen() { shown++; this.focus(); }
  });
  const launch = session.start();
  await new Promise(setImmediate);
  assert.equal(loaded, 2);
  assert.equal(shown, 0);
  route.resolve({ code: 0 });
  await new Promise(setImmediate);
  assert.equal(shown, 1, 'only one macOS transition at a time');
  assert.match(child.stdin.read().toString(), /\n1280 720 60 4000 1 256\n$/);
  transport.emit('status', { type: 'connected' });
  assert.equal(session.active, undefined, 'an early connection cannot activate a transient Space');
  const [first, second] = session.windows;
  assert.ok(second.isFocused());
  second.emit('enter-full-screen');
  await new Promise(setImmediate);
  assert.equal(shown, 2);
  assert.equal(session.active, undefined);
  assert.ok(first.isFocused(), 'finish on the primary without another Space change');
  first.emit('enter-full-screen');
  const { requested } = await launch;
  assert.equal(requested.kbps, 4000);
  assert.equal(session.active, first);
});

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const clock = t.mock.timers;
  const transport = new VideoSession({ profile });
  const commands = [];
  transport.command = cmd => commands.push(cmd);
  const session = createSession(t, transport);
  const first = session.createWindow(0), second = session.createWindow(1);
  first.focus();
  transport.emit('status', { type: 'connected' });
  function frame(id, key = true) {
    transport.pending.add(id);
    transport.emit('packet', { kind: 1, key, id }, Buffer.from([id]));
  }
  function settle() { clock.tick(60); clock.tick(180); }
  return { first, second, transport, commands, session, clock, frame, settle };
}

test('discard old output and deltas, wait for a drawn keyframe, accept input only from the live window', t => {
  const { first, second, transport, commands, session, frame, clock } = setup(t);
  const down = { type: 'key', action: 'down', vk: 65 };
  first.handle('input', down);
  frame(1);
  clock.tick(60);
  assert.ok(commands.includes('K 112 1 7'));
  frame(2);
  clock.tick(180);
  frame(3, false);
  assert.equal(transport.pending.size, 0);
  assert.deepEqual(first.packets(), []);
  frame(4);
  first.handle('input', down);
  assert.ok(!commands.includes('K 65 1 0'));
  first.handle('drawn');
  second.handle('input', down);
  session.handle({}, 'input', session.epoch, down);
  first.handle('input', down);
  assert.equal(commands.filter(c => c === 'K 65 1 0').length, 1);
  assert.deepEqual(first.packets(), [4]);
  assert.deepEqual(second.packets(), []);
  first.handle('ack', 4);
  assert.equal(transport.pending.size, 0);
});

test('hand-off releases drag and keyboard state, rejects stale callbacks and frees suspended credits', t => {
  const { first, second, transport, commands, session, frame, settle } = setup(t);
  settle();
  frame(1);
  const old = session.epoch;
  first.handle('drawn');
  first.handle('input', { type: 'key', action: 'down', vk: 17, modifiers: 2 });
  first.handle('input', { type: 'mouse', action: 'down', button: 'left', x: 0.5, y: 0.5 });
  first.handle('monitor', 1);
  assert.deepEqual(commands.slice(-2), ['K 17 0 0', 'B 0 1']);
  assert.equal(transport.pending.size, 0);
  frame(2);
  settle();
  assert.ok(commands.includes('K 113 1 7'));
  frame(3);
  first.handle('drawn', null, old);
  second.handle('drawn', null, old);
  assert.equal(session.live, false);
  second.handle('drawn');
  assert.equal(session.live, true);
  assert.deepEqual(first.packets(), [1]);
  assert.deepEqual(second.packets(), [3]);
  second.blur();
  frame(4);
  assert.equal(session.active, null);
  assert.equal(transport.pending.size, 0);
  assert.deepEqual(second.packets(), [3]);
});

test('rapid swipes coalesce, macOS visibility changes suspend input, and close is idempotent', t => {
  const { first, second, commands, session, frame, clock, settle, transport } = setup(t);
  clock.tick(35);
  second.focus();
  clock.tick(25);
  first.focus();
  settle();
  assert.equal(commands.filter(c => c === 'K 112 1 7').length, 1);
  assert.equal(commands.filter(c => c === 'K 113 1 7').length, 0);
  first.handle('hidden');
  frame(10);
  assert.deepEqual(first.packets(), []);
  first.handle('visible');
  assert.equal(session.active, first);
  const messages = [];
  session.on('status', event => messages.push(event.type));
  second.destroy();
  assert.ok(first.destroyed);
  assert.ok(transport.closed);
  clock.tick(20000);
  assert.deepEqual(messages, ['closed']);
});

test('timeout with no decodable output closes both windows without sending clicks', t => {
  const { commands, session, settle, first, second, clock } = setup(t);
  const messages = [];
  session.on('status', s => messages.push(s.message));
  settle();
  first.handle('input', { type: 'mouse', action: 'down', button: 'left', x: 1, y: 1 });
  clock.tick(12000);
  assert.ok(first.destroyed && second.destroyed);
  assert.ok(!commands.includes('B 1 1'));
  assert.match(messages[0], /No new video/);
});

// Feed renderer events through the real session filter and transport commands.
function liveRenderer(t) {
  const { first, frame, settle, commands, clock } = setup(t);
  const target = () => Object.assign(new EventEmitter(), { addEventListener: EventEmitter.prototype.on });
  const canvas = Object.assign(target(), { width: 800, height: 600, setPointerCapture() {} });
  const window = target(), document = target(), handlers = {};
  const elements = { message: {}, number: {}, stats: { hidden: true } };
  document.querySelector = () => canvas;
  document.getElementById = id => elements[id];
  document.body = { classList: { add() {}, remove() {} } };
  document.hasFocus = () => first.isFocused();
  function lock(element) {
    document.pointerLockElement = element;
    document.emit('pointerlockchange');
  }
  canvas.requestPointerLock = () => lock(canvas);
  document.exitPointerLock = () => lock(null);
  const orbit = { input: event => first.handle('input', event) };
  for (const name of ['Init', 'State', 'Live', 'Codec']) orbit['on' + name] = fn => { handlers[name] = fn; };
  const context = vm.createContext({
    orbit, window, document, innerWidth: 800, innerHeight: 600,
    location: { search: '?monitor=1' }, URLSearchParams, setTimeout, clearTimeout,
    performance: { now: () => 100 }, VideoDecoder: { isConfigSupported: async () => ({ supported: true }) },
    OrbitVideo: class { setVisible() {} }
  });
  for (const script of ['windows-input', 'space']) {
    vm.runInContext(fs.readFileSync(require.resolve('../electron/' + script), 'utf8'), context);
  }
  handlers.Init({});
  handlers.State(true);
  settle();
  frame(1);
  first.handle('drawn');
  handlers.Live();
  commands.length = 0;
  const toggle = () => window.emit('keydown', {
    type: 'keydown', code: 'KeyM', ctrlKey: true, altKey: true, shiftKey: true, preventDefault() {}
  });
  return { canvas, window, document, commands, clock, toggle, handlers, elements };
}

test('game mouse sends deltas and independent buttons without an absolute jump or a stale desktop move', t => {
  const { canvas, window, commands, clock, toggle } = liveRenderer(t);
  const center = { clientX: 400, clientY: 300 };
  canvas.emit('pointermove', center);
  canvas.emit('pointermove', { clientX: 200, clientY: 300 }); // trailing update
  toggle();
  clock.tick(10);
  canvas.emit('pointermove', center);
  canvas.emit('mousemove', { movementX: -12, movementY: 7 });
  const click = (type, button) => canvas.emit(type, { type, button, preventDefault() {} });
  click('mousedown', 2);
  click('mousedown', 0);
  click('mouseup', 0);
  window.emit('keydown', { type: 'keydown', code: 'Escape', preventDefault() {} });
  canvas.emit('mousemove', { movementX: 1, movementY: 1 });
  canvas.emit('pointerdown', { ...center, button: 0, preventDefault() {} });
  assert.deepEqual(commands, [
    'M 16383 16383 32767 32767', 'R -12 7', 'B 1 3', 'B 1 1', 'B 0 1', 'B 0 3',
    'M 16383 16383 32767 32767', 'B 1 1'
  ]);
});

test('capture is opt-in, releases on blur and cannot survive a monitor switch', t => {
  const { window, canvas, document, toggle, commands, handlers, elements } = liveRenderer(t);
  document.emit('pointerlockerror');
  assert.match(elements.message.textContent, /capture failed/);
  toggle();
  assert.equal(document.pointerLockElement, canvas);
  window.emit('blur');
  assert.equal(document.pointerLockElement, null);
  toggle();
  handlers.State(false);
  assert.equal(document.pointerLockElement, null);
  toggle();
  canvas.emit('mousemove', { movementX: 2, movementY: 0 });
  assert.equal(document.pointerLockElement, null);
  assert.deepEqual(commands, []);
});

test('small audio packets cross IPC without carrying the adjacent video frame', t => {
  const { first, settle, transport } = setup(t);
  settle();
  const chunk = Buffer.alloc(1024, 9);
  chunk.set([7, 8, 9]);
  transport.emit('packet', { kind: 1, key: true }, chunk.subarray(3));
  transport.emit('packet', { kind: 2 }, chunk.subarray(0, 3));
  const [picture, sound] = first.sent.filter(([name]) => name === 'video:packet').map(([, , data]) => data);
  assert.equal(picture.buffer, chunk.buffer, 'the large frame still uses the original view');
  assert.deepEqual(picture, chunk.subarray(3));
  assert.deepEqual([...sound], [7, 8, 9]);
  assert.equal(sound.buffer.byteLength, 3);
});
