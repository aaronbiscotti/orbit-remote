const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { setImmediate: settle } = require('node:timers/promises');
const OrbitShortcuts = require('../electron/shortcut-keys');

// Exercise the actual manager against the IDs and session tabs shipped in index.html.
function element(hidden = false) {
  const classes = new Set(hidden ? ['hidden'] : []);
  return Object.assign(new EventTarget(), {
    classList: {
      add: name => classes.add(name), remove: name => classes.delete(name),
      contains: name => classes.has(name),
      toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name)
    },
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')); },
    appendChild() {}, append(text) { this.textContent = (this.textContent || '') + text; },
    focus() {}, togglePopover(open) { this.open = open; }, options: [{}]
  });
}

async function manager(t, isWindows, overrides) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const html = fs.readFileSync(require.resolve('../electron/index.html'), 'utf8');
  const nodes = Object.fromEntries([...html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)]
    .map(([tag, id]) => [id, element(/class="[^"]*\bhidden\b/.test(tag))]));
  const tabs = [...html.matchAll(/data-tab="([^"]+)"/g)]
    .map(([, tab]) => Object.assign(element(), { dataset: { tab } }));
  const created = [], window = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    documentElement: element(), hidden: false, hasFocus: () => !document.blurred,
    getElementById: id => nodes[id], querySelectorAll: selector => selector === '.session-tab' ? tabs : [],
    createElement() { const el = element(); created.push(el); return el; }
  });
  const orbit = {
    getAppInfo: async () => ({ isWindows, clientConfig: { macStream: {}, computers: [] } }),
    listPcs: async () => [{ address: 'pc.test', paired: true, online: true }],
    connectToPc: async () => ({ hostname: 'PC', videoAvailable: false }),
    onUpdateEvent() {}, onVideoStatus() {}, onEvent() {}, onPairComplete() {}, onDisconnected() {},
    setKeepAwake() {}, ensureControl() {}, ...overrides
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../electron/renderer.js'), 'utf8'), {
    window, document, orbit, OrbitShortcuts, navigator: { platform: isWindows ? 'Win32' : 'MacIntel' },
    localStorage: { getItem: () => 'false' }, setTimeout, clearTimeout
  });
  await settle();
  const click = async label => { created.findLast(el => el.textContent === label).click(); await settle(); };
  const tab = async name => {
    const button = tabs.find(el => el.dataset.tab === name);
    button.click();
    await settle();
    assert.ok(button.classList.contains('active'));
    assert.equal(button.ariaPressed, 'true');
  };
  return { window, document, nodes, click, tab, tabs };
}

test('Windows polls only the visible focused host view without overlapping requests', async t => {
  let calls = 0, resolveStatus;
  const { window, document, nodes, click } = await manager(t, true, {
    getHostStatus() {
      calls++;
      return new Promise(resolve => { resolveStatus = resolve; });
    }
  });
  const finish = () => { resolveStatus({ supported: true, running: true }); return settle(); };
  const tick = () => { t.mock.timers.tick(10000); return settle(); };
  await tick();
  assert.equal(calls, 1, 'still waiting for the initial request');
  await finish();
  assert.equal(nodes.hostStatusLabel.textContent, 'Online');
  await tick();
  assert.equal(calls, 2);
  await finish();
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  await tick();
  assert.equal(calls, 2);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(calls, 3);
  await finish();
  document.blurred = true;
  window.dispatchEvent(new Event('blur'));
  document.dispatchEvent(new Event('visibilitychange')); // Restored but still in the background.
  await tick();
  assert.equal(calls, 3);
  document.blurred = false;
  window.dispatchEvent(new Event('focus'));
  assert.equal(calls, 4);
  await finish();
  nodes.modeClientBtn.click();
  await tick();
  await click('Connect');
  window.dispatchEvent(new Event('focus'));
  await tick();
  assert.equal(calls, 4);
});

test('a Mac without a GPU profile can use controls before explicitly opening Moonlight', async t => {
  const launches = [], sent = [];
  let controlRequests = 0;
  const { nodes, click, tab } = await manager(t, false, {
    send: message => sent.push({ ...message }),
    ensureControl: () => controlRequests++,
    focusVideo: async () => ({ running: false }),
    async startVideo(options) {
      launches.push(options);
      return { requested: { resolution: '1920x1080', fps: 60, kbps: 12000 } };
    }
  });
  await click('Connect');
  assert.equal(nodes.sessionView.classList.contains('hidden'), false);
  assert.equal(nodes.controlOnlyPanel.classList.contains('hidden'), false);
  await tab('files');
  await tab('processes');
  await tab('terminal');
  nodes.termShellSelect.value = 'cmd';
  nodes.termInput.value = 'hostname';
  nodes.sendTermBtn.click();
  assert.match(nodes.termOutput.textContent, /CMD> hostname/);
  await tab('desktop');
  assert.equal(controlRequests, 3, 'returning to Desktop needs no control request');
  nodes.sasBtn.click();
  assert.deepEqual(sent, [
    { type: 'fs_list', path: '' }, { type: 'proc_list' },
    { type: 'exec_cmd', command: 'hostname', shell: 'cmd' }, { type: 'sas' }
  ]);
  assert.equal(launches.length, 0);
  nodes.openPairedMoonlight.click();
  await settle();
  assert.equal(nodes.externalStreamPanel.classList.contains('hidden'), false);
  nodes.openStreamWindowBtn.click();
  await settle();
  assert.deepEqual(launches.map(launch => launch.singleWindow), [true, true]);
});

test('a saved Two Mac Spaces profile can launch before control discovery finishes', async t => {
  const pc = { address: 'gpu.test', paired: true, online: null, canTryVideo: true };
  const macStream = { windowMode: 'spaces', streamSize: '720p60' };
  let discoveries = 0, finish, status;
  const focused = [];
  const launch = Promise.withResolvers();
  const streamShortcuts = { release: 'Control+Alt+X', close: 'Shift+Command+Q' };
  const { nodes, click } = await manager(t, false, {
    getAppInfo: async () => ({ isWindows: false, clientConfig: { macStream, streamShortcuts, computers: [pc], qualityMode: 'low' } }),
    listPcs() {
      discoveries++;
      return new Promise(resolve => { finish = resolve; });
    },
    connectToPc: async address => ({ videoAvailable: address === pc.address }),
    onVideoStatus(fn) { status = fn; },
    focusVideo: async index => { focused.push(index); return { running: true, focused: true }; },
    startVideo: () => launch.promise,
    disconnectSession: async () => {}
  });
  assert.equal(nodes.streamSize.value, '720p60');
  assert.equal(nodes.sessionQualitySelect.value, 'low');
  nodes.refreshPcsBtn.click();
  await click('Try video');
  assert.equal(nodes.connectingPanel.textContent, 'Opening Two Mac Spaces…');
  assert.ok(nodes.externalStreamPanel.classList.contains('hidden'));
  launch.resolve({ spaces: true, requested: { resolution: '1280x720', fps: 60, kbps: 4000 } });
  await settle();
  assert.equal(nodes.streamHeading.textContent, 'Two Mac Spaces');
  assert.match(nodes.currentStreamProfile.textContent, /1280x720 · 60 fps · 4 Mbps/);
  assert.equal(nodes.streamDetailsBtn.classList.contains('hidden'), false);
  assert.equal(nodes.releaseKeys.textContent, '⌃⌥X');
  assert.equal(nodes.closeKeys.textContent, '⇧⌘Q');
  nodes.openStreamWindowBtn.click();
  nodes.openSecondSpace.click();
  assert.deepEqual(focused, [0, 1]);
  nodes.streamDetails.togglePopover(true);
  status({ type: 'closed', message: 'Stream ended' });
  assert.equal(nodes.streamDetails.open, false);
  assert.equal(nodes.currentStreamProfile.textContent, '');
  assert.ok(nodes.openSecondSpace.classList.contains('hidden'));
  assert.equal(nodes.useSingleWindow.classList.contains('hidden'), false);
  assert.equal(nodes.externalStreamStatus.textContent, 'Stream ended');
  finish([{ ...pc, online: true, canTryVideo: false }]);
  await settle();
  nodes.disconnectBtn.click();
  await settle();
  assert.equal(nodes.sessionView.classList.contains('hidden'), true);
  assert.equal(discoveries, 1);
});

test('a late Files connection cannot interrupt a newer tab or issue a stale file request', async t => {
  const sent = [];
  let finish;
  const { click, tabs, tab, nodes } = await manager(t, false, {
    send: message => sent.push(message.type),
    ensureControl: () => finish ? undefined : new Promise(resolve => { finish = resolve; })
  });
  await click('Connect');
  tabs.find(button => button.dataset.tab === 'files').click();
  await tab('terminal');
  finish();
  await settle();
  assert.equal(nodes.tabTerminal.classList.contains('hidden'), false);
  assert.equal(nodes.tabFiles.classList.contains('hidden'), true);
  assert.deepEqual(sent, []);
});

test('process and power actions use host results, including failures', async t => {
  let receive;
  const sent = [];
  const { nodes, click, tab } = await manager(t, false, {
    onEvent: callback => { receive = callback; },
    send: ({ type, pid, action }) => sent.push([type, pid ?? action])
  });
  await click('Connect');
  await tab('processes');
  receive({ type: 'proc_list_result', processes: [{ pid: 73, name: 'Studio' }] });
  await click('End Task');
  t.mock.timers.tick(1000);
  assert.deepEqual(sent, [['proc_list', undefined], ['proc_kill', 73]]);
  receive({ type: 'proc_kill_result', ok: true, pid: 73 });
  assert.equal(sent[2][0], 'proc_list');
  nodes.powerRestartBtn.click();
  assert.deepEqual(sent[3], ['sys_power', 'restart']);
  assert.ok(nodes.bannerBar.classList.contains('hidden'));
  receive({ type: 'sys_power_result', ok: false, action: 'restart' });
  assert.match(nodes.bannerText.textContent, /could not restart/);
});
