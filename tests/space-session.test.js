const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { VideoSession } = require('../electron/video-session');
const { SpaceSession, spaceTargets, enterSpace } = require('../electron/space-session');

const monitors = [{ Index: 0 }, { Index: 1, Primary: true }];
const profile = { monitorMap: { 0: 1, 1: 0 } };

test('primary PC display comes first and uses its paired DXGI output', () => {
  assert.deepEqual(spaceTargets(monitors, profile), [{ index: 1, output: 0 }, { index: 0, output: 1 }]);
  assert.throws(() => spaceTargets([monitors[0]], profile), /two PC displays/);
  assert.deepEqual(spaceTargets(monitors, {}), [{ index: 1, output: 0 }, { index: 0, output: 1 }]);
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

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const clock = t.mock.timers;
  const transport = new VideoSession({ profile });
  const commands = [];
  transport.command = cmd => commands.push(cmd);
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
  const first = session.createWindow(0), second = session.createWindow(1);
  first.focus();
  transport.emit('status', { type: 'connected' });
  function frame(id, key = true) {
    transport.pending.add(id);
    transport.emit('packet', { kind: 1, key, id }, Buffer.from([id]));
  }
  function settle() { clock.tick(60); clock.tick(180); }
  t.after(() => session.stop());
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
  session.input(down);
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
