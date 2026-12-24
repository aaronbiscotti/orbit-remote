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
function client(config = {}, confirmation = 1, platform = 'darwin', hostApi) {
  const handlers = new Map(), calls = [], probes = [];
  let store = JSON.stringify(config), api;
  const files = new Map();
  const electron = {
    dialog: { showMessageBox: async () => ({ response: confirmation }) },
    app: { requestSingleInstanceLock: () => true, setAppUserModelId() {}, on() {}, whenReady: () => ({ then() {} }), getPath: () => 'test' },
    globalShortcut: { register: () => true, unregister() {} },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => handlers.set(name, fn) },
    ipcRenderer: { invoke: async (name, data) => handlers.get(name)({}, data), send: (name, data) => handlers.get(name)({}, data) },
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
      module, hostApi, require: id => mocks[id] || local(id), __dirname: source,
      process: { platform, argv: [] }, Buffer, console, setTimeout: () => {}, clearTimeout
    }, { filename: name });
    return module.exports;
  }
  mocks['./native-video-session'] = load('native-video-session.js');
  load('main.js', `
    if (hostApi) {
      hostAdminCredentials = {};
      cachedHostPaths = {};
      adminApiRequest = hostApi;
    }
    registerIpcHandlers();
  `);
  load('preload.js');
  return { api, calls, files, probes, saved: () => JSON.parse(store) };
}

const pc = { address: 'example.test', monitors: [{ Index: 0 }], video: { host: 'example.test', fps: 120 } };

test('offline control permits a video attempt only for paired GPU Macs with cached displays', async () => {
  const paired = { ...pc, paired: true, online: true };
  for (const [platform, entry, allowed] of [
    ['darwin', paired, true],
    ['darwin', { ...paired, video: null }, false],
    ['darwin', { ...paired, paired: false }, false],
    ['darwin', { ...paired, monitors: [] }, false],
    ['win32', paired, false]
  ]) {
    const { api, probes, saved } = client({ computers: [entry] }, 1, platform);
    const listing = api.listPcs();
    probes[0].emit('timeout');
    const [result] = await listing;
    assert.equal(result.online, false);
    assert.equal(result.canTryVideo, allowed);
    assert.equal(saved().computers[0].canTryVideo, undefined);
    if (allowed) {
      const session = await api.connectToPc(result.address);
      assert.equal(session.videoAvailable, true);
      assert.equal(probes.length, 1, 'no second control connection');
    }
  }
});

test('one host status request includes the device lists, with fallback for older Windows services', async () => {
  for (const modern of [true, false]) {
    const requests = [], pairings = [{ id: 'pending' }], named_certs = [{ uuid: 'saved' }];
    const { api } = client({}, 1, 'win32', async (method, route) => {
      assert.equal(method, 'GET');
      requests.push(route);
      if (route === 'api/config') return { data: { status: true, ...(modern && { pairings, named_certs }) } };
      return { data: route === 'api/pin' ? { pairings } : { named_certs } };
    });
    const status = await api.getHostStatus();
    assert.deepEqual(status.pendingPairs, pairings);
    assert.deepEqual(status.pairedClients, named_certs);
    assert.deepEqual(requests, modern ? ['api/config'] : ['api/config', 'api/pin', 'api/clients/list']);
  }
});

test('control sessions never request desktop images or send desktop input', async () => {
  const { writeProtocolFrame } = local('./protocol');
  for (const [platform, video] of [['darwin', pc.video], ['darwin', null], ['win32', pc.video]]) {
    const entry = { ...pc, address: 'example.test:49000', paired: true, video, monitors: [] };
    const { api, probes, saved, calls } = client({ computers: [entry] }, 1, platform);
    const pending = api.connectToPc(entry.address);
    await new Promise(setImmediate);
    const socket = probes[0], sent = [];
    socket.getPeerCertificate = () => ({ fingerprint256: 'AA:BB' });
    socket.write = frame => sent.push(JSON.parse(frame.subarray(8).toString()));
    socket.end = () => socket.emit('close');
    const receive = msg => writeProtocolFrame({ write: chunk => socket.emit('data', chunk) }, msg);
    receive({ type: 'hello', nonce: 'test' });
    assert.equal(sent[0].type, 'auth');
    assert.equal(sent[0].stream, false);
    assert.equal(sent[0].quality, undefined);
    assert.equal(sent[0].monitor, undefined);
    receive({ type: 'auth_ok', monitors: pc.monitors });
    const { videoAvailable } = await pending;
    assert.equal(videoAvailable, platform === 'darwin' && Boolean(video));
    assert.deepEqual(saved().computers[0].monitors, pc.monitors);
    assert.deepEqual(sent.map(p => p.type), ['auth']);
    if (videoAvailable) continue;

    for (const type of ['mouse', 'key', 'text', 'display_config', 'frame_ack', 'proc_list', 'sas']) {
      await api.send({ type });
    }
    assert.deepEqual(sent.map(p => p.type), ['auth', 'proc_list', 'sas']);
    assert.equal(calls.length, 0);
    if (platform === 'darwin') {
      await assert.rejects(api.startVideo({}), /Moonlight/);
      await api.startVideo({ singleWindow: true });
      assert.equal(calls[0].args[1], 'example.test:48989');
      assert.equal(saved().computers[0].video, null);
    } else {
      await assert.rejects(api.startVideo({ singleWindow: true }), /separately/);
    }
  }
});

test('Mac launch settings survive reopening, and lower quality cannot inherit the Crisp bitrate', async () => {
  const session = client({ qualityMode: 'smooth', computers: [pc] });
  const { api } = session;
  assert.equal((await api.getAppInfo()).clientConfig.qualityMode, 'low');
  await api.setStreamSettings({ macStream: { windowMode: 'windowed', systemKeys: 'never' } });
  await api.setStreamSettings({ qualityMode: 'balanced', macStream: { streamSize: '1440p60', crispRate: '40000' } });
  await assert.rejects(api.setStreamSettings({qualityMode: 'unknown'}), /Unknown quality/);
  const reopened = client(session.saved());
  await reopened.api.connectToPc(pc.address);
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
  await api.connectToPc(pc.address);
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
  await api.connectToPc(pc.address);
  await assert.rejects(api.startVideo({}), /saved GPU pairing/);
  assert.equal(calls.length, 0);
  await api.startVideo({ singleWindow: true });
  assert.equal(calls.length, 1);
  assert.equal(saved().macStream.windowMode, 'spaces');
  await api.startVideo({});
  assert.equal(calls.length, 1);
});
