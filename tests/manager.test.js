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
    appendChild() {}, focus() {}, options: [{}], offsetWidth: 0
  });
}

async function manager(t, isWindows, overrides) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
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
    getAppInfo: async () => ({ isWindows, clientConfig: { macStream: {} } }),
    listPcs: async () => [{ address: 'pc.test', paired: true, online: true }],
    connectToPc: async () => ({ hostname: 'PC', videoAvailable: false }),
    onVideoStatus() {}, onEvent() {}, onPairComplete() {}, onDisconnected() {},
    setKeepAwake() {}, sessionTab() {}, ...overrides
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../electron/renderer.js'), 'utf8'), {
    window, document, orbit, OrbitShortcuts, navigator: { platform: isWindows ? 'Win32' : 'MacIntel' },
    localStorage: { getItem: () => 'false' }, requestAnimationFrame: fn => fn(),
    setTimeout, clearTimeout, setInterval, clearInterval
  });
  await settle();
  const connect = async () => { created.find(el => el.textContent === 'Connect').click(); await settle(); };
  const tab = async name => {
    const button = tabs.find(el => el.dataset.tab === name);
    button.click();
    await settle();
    assert.ok(button.classList.contains('active'));
  };
  return { window, document, nodes, connect, tab };
}

test('Windows polls only the visible focused host view without overlapping requests', async t => {
  let calls = 0, resolveStatus;
  const { window, document, nodes, connect } = await manager(t, true, {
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
  await tick();
  assert.equal(calls, 3);
  document.blurred = false;
  window.dispatchEvent(new Event('focus'));
  assert.equal(calls, 4);
  await finish();
  nodes.modeClientBtn.click();
  await tick();
  await connect();
  window.dispatchEvent(new Event('focus'));
  await tick();
  assert.equal(calls, 4);
});

test('a Mac without a GPU profile can use controls before explicitly opening Moonlight', async t => {
  const launches = [], sent = [];
  const { nodes, connect, tab } = await manager(t, false, {
    send: message => sent.push(message.type),
    focusVideo: async () => ({ running: false }),
    async startVideo(options) {
      launches.push(options);
      return { requested: { resolution: '1920x1080', fps: 60, kbps: 12000 } };
    }
  });
  await connect();
  assert.equal(nodes.sessionView.classList.contains('hidden'), false);
  assert.equal(nodes.controlOnlyPanel.classList.contains('hidden'), false);
  await tab('files');
  await tab('processes');
  await tab('terminal');
  nodes.termInput.value = 'hostname';
  nodes.sendTermBtn.click();
  await tab('desktop');
  nodes.sasBtn.click();
  assert.deepEqual(sent, ['fs_list', 'proc_list', 'exec_cmd', 'sas']);
  assert.equal(launches.length, 0);
  nodes.openPairedMoonlight.click();
  await settle();
  assert.equal(nodes.externalStreamPanel.classList.contains('hidden'), false);
  nodes.openStreamWindowBtn.click();
  await settle();
  assert.deepEqual(launches.map(launch => launch.singleWindow), [true, true]);
});
