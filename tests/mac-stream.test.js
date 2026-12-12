const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');

const source = path.resolve(__dirname, '../electron');
const local = createRequire(path.join(source, 'main.js'));
const read = name => fs.readFileSync(path.join(source, name), 'utf8');

// Exercise the actual preload, IPC handlers and player with in-memory storage and no real sockets.
function client(config = {}, confirmation = 1) {
  const handlers = new Map(), calls = [], probes = [];
  let store = JSON.stringify(config), api;
  const files = new Map();
  const electron = {
    dialog: { showMessageBox: async () => ({ response: confirmation }) },
    app: { requestSingleInstanceLock: () => true, on() {}, whenReady: () => ({ then() {} }), getPath: () => 'test' },
    globalShortcut: { register: () => true, unregister() {} },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} },
    ipcRenderer: { invoke: async (name, data) => handlers.get(name)({}, data) },
    contextBridge: { exposeInMainWorld: (_, value) => { api = value; } },
  };
  const disk = {
    existsSync: () => true,
    readFileSync: name => name.endsWith('orbit-client.json') ? store : read(path.basename(name)),
    mkdirSync() {},
    writeFileSync(name, value, options) {
      if (name.endsWith('orbit-client.json')) { store = value; return; }
      if (files.has(name) && options?.flag === 'wx') throw Object.assign(new Error('File exists'), {code:'EEXIST'});
      files.set(name, value);
    }
  };
  const mocks = {
    electron, fs: disk, 'node:fs': disk,
    os: { homedir: () => 'mock', networkInterfaces: () => ({}), hostname: () => 'mock' },
    tls: { connect() {
      const sock = Object.assign(new EventEmitter(), { destroy() {} });
      probes.push(sock);
      return sock;
    } },
    'node:child_process': {
      execFile: (_cmd, _args, done) => done(null, ''),
      spawn(exe, args) {
        const child = new EventEmitter();
        child.kill = () => assert.fail('An active player was stopped');
        calls.push({ exe, args, child });
        queueMicrotask(() => child.emit('spawn'));
        return child;
      }
    }
  };
  function load(name, suffix = '') {
    const module = { exports: {} };
    vm.runInNewContext(read(name) + suffix, {
      module, require: id => mocks[id] || local(id), __dirname: source,
      process: { platform: 'darwin', argv: [] }, Buffer, console, setTimeout: () => {}, clearTimeout
    }, { filename: name });
    return module.exports;
  }
  mocks['./native-video-session'] = load('native-video-session.js');
  load('main.js', '\nregisterIpcHandlers();');
  load('preload.js');
  return { api, calls, files, probes, saved: () => JSON.parse(store) };
}

const pc = { address: 'example.test', monitors: [{ Index: 0 }], video: { host: 'example.test', fps: 120 } };

test('Mac launch settings survive reopening, and lower quality cannot inherit the Crisp bitrate', async () => {
  const session = client({ qualityMode: 'smooth', computers: [pc] });
  const { api } = session;
  assert.equal((await api.getAppInfo()).clientConfig.qualityMode, 'low');
  await api.setStreamSettings({ macStream: { windowMode: 'windowed', systemKeys: 'never' } });
  await api.setStreamSettings({ qualityMode: 'balanced', macStream: { streamSize: '1440p60', crispRate: '40000' } });
  await assert.rejects(api.setStreamSettings({qualityMode: 'unknown'}), /Unknown quality/);
  const reopened = client(session.saved());
  await reopened.api.connectToPc(pc.address, 'balanced', 0);
  const { requested } = await reopened.api.startVideo({quality: 'balanced'});
  assert.equal(requested.resolution, '2560x1440');
  assert.equal(requested.fps, 60);
  assert.equal(requested.kbps, 12000);
  const { args } = reopened.calls[0];
  assert.equal(args[args.indexOf('--display-mode')+1], 'windowed');
  assert.equal(args[args.indexOf('--capture-system-keys')+1], 'never');
});

test('monitor key setup is optional, scoped to Moonlight and leaves an existing file intact', async () => {
  const cancelled = client();
  await cancelled.api.setupMonitorKeys();
  assert.equal(cancelled.files.size, 0);
  const confirmed = client({}, 0);
  await confirmed.api.setupMonitorKeys();
  const [[file, data]] = confirmed.files;
  assert.equal(path.basename(file), 'orbit-moonlight-keys.json');
  const rules = JSON.parse(data).rules;
  for (const mapping of rules.flatMap(r => r.manipulators)) {
    const match = mapping.conditions.find(condition => condition.type === 'frontmost_application_if');
    const pattern = new RegExp(match.bundle_identifiers[0]);
    assert.ok(pattern.test('com.moonlight-stream.Moonlight'));
    assert.ok(!pattern.test('com.apple.finder'));
  }
  confirmed.files.set(file, 'custom mapping');
  await confirmed.api.setupMonitorKeys();
  assert.equal(confirmed.files.get(file), 'custom mapping');
});

test('slow PC discovery cannot replace changed preferences or restore a removed PC', async () => {
  const { api, probes, saved } = client({computers: [pc]});
  const pending = api.listPcs();
  await api.setStreamSettings({qualityMode: 'low', macStream: {streamSize: '1440p120'}});
  await api.removePc(pc.address);
  probes[0].emit('timeout');
  await pending;
  assert.equal(saved().qualityMode, 'low');
  assert.equal(saved().macStream.streamSize, '1440p120');
  assert.equal(saved().computers.length, 0);
});

test('double Open and preference edits preserve the current stream until the player exits', async () => {
  const { api, calls } = client({ computers: [pc] });
  await api.connectToPc(pc.address, 'crisp', 0);
  const [first, second] = await Promise.all([api.startVideo({}), api.startVideo({})]);
  assert.equal(calls.length, 1);
  assert.equal(second.requested.resolution, first.requested.resolution);
  await api.setStreamSettings({ macStream: { streamSize: '1440p120', crispRate: '40000' } });
  const live = await api.startVideo({});
  assert.equal(live.requested.resolution, '1920x1080');
  assert.equal(live.requested.kbps, 25000);
  assert.equal(calls.length, 1);
  calls[0].child.emit('close', 0);
  const reopened = await api.startVideo({});
  assert.equal(calls.length, 2);
  assert.equal(reopened.requested.resolution, '2560x1440');
  assert.equal(reopened.requested.kbps, 40000);
});

test('Two Mac Spaces persists, validates saved pairing and offers a single-player fallback without overwriting settings', async () => {
  const { api, calls, saved } = client({ computers: [pc] });
  await api.setStreamSettings({ macStream: { windowMode: 'spaces' } });
  assert.equal(saved().macStream.windowMode, 'spaces');
  await api.connectToPc(pc.address, 'crisp', 0);
  await assert.rejects(api.startVideo({}), /saved GPU pairing/);
  assert.equal(calls.length, 0);
  await api.startVideo({ singleWindow: true });
  assert.equal(calls.length, 1);
  assert.equal(saved().macStream.windowMode, 'spaces');
  await api.startVideo({});
  assert.equal(calls.length, 1);
});
