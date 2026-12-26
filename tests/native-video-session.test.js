const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { NativeVideoSession, streamArgs, macPreferences, macProfile } = require('../electron/native-video-session');

const quiet = async () => ''; // never touch the real Moonlight preferences in tests

test('Mac window and video choices reach Moonlight while system shortcuts stay local in a window', () => {
  for (const [streamSize, resolution, rate, quality = 'crisp', kbps = '40000'] of [
    ['720p60', '1280x720', '60', 'low', '4000'],
    ['1080p60', '1920x1080', '60'], ['1080p120', '1920x1080', '120'],
    ['1440p60', '2560x1440', '60'], ['1440p120', '2560x1440', '120']
  ]) {
    const opts = { windowMode: 'windowed', streamSize, crispRate: '40000' };
    const args = streamArgs(macProfile({host: 'example.test'}, opts, quality));
    for (const [name, expected] of Object.entries({
      '--resolution': resolution, '--fps': rate, '--bitrate': kbps,
      '--display-mode': 'windowed', '--capture-system-keys': 'fullscreen'
    })) {
      assert.equal(args[args.indexOf(name) + 1], expected);
    }
    assert.ok(args.includes('--absolute-mouse'));
  }
});

test('Mac defaults preserve the paired rate, reject unknown choices and leave lower bitrates alone', () => {
  const video = Object.freeze({host: 'example.test', fps: 90});
  const invalid = {streamSize: '4k', windowMode: 'borderless', crispRate: '99999', host: 'other.test'};
  assert.deepEqual(macPreferences(invalid), macPreferences());
  assert.equal(macProfile({ fps: 144 }, { windowMode: 'spaces' }, 'low').fps, 144);
  const defaults = macProfile(video, invalid, 'crisp');
  assert.deepEqual(defaults, { ...video, width: 1920, height: 1080, windowMode: 'fullscreen', systemKeys: 'fullscreen', bitrate: 25000 });
  for (const [quality, bitrate] of [['balanced', 12000], ['low', 6000]]) {
    assert.equal(macProfile(video, {crispRate: '40000'}, quality).bitrate, bitrate);
  }
});

test('native player opens full screen with hardware decode and desktop mouse mapping', () => {
  const args = streamArgs(macProfile({ host: '192.168.1.64', port: 48989 }, {}, 'balanced'));
  assert.deepEqual(args.slice(0,3), ['stream','192.168.1.64:48989','Desktop']);
  for (const [flag, value] of [['--display-mode','fullscreen'],['--video-decoder','hardware'],['--fps','120']]) {
    assert.equal(args[args.indexOf(flag)+1], value);
  }
  assert.ok(args.includes('--absolute-mouse'));
  assert.ok(args.includes('--no-frame-pacing'));
  assert.ok(!args.includes('--quit-after'));
  assert.throws(() => streamArgs({host:'--untrusted'}));
});

test("uses the home address when it answers, else the Tailscale fallback, and makes it Moonlight's first choice", async () => {
  const prefs = '<key>hosts.1.localaddress</key>\n\t<string>100.108.42.59</string>\n\t<key>hosts.1.manualaddress</key>\n\t<string>192.168.1.64</string>';
  for (const [home, expected] of [[true, '192.168.1.64'], [false, '100.108.42.59']]) {
    const calls = [], spawned = [];
    const child = new EventEmitter(); child.stderr = new EventEmitter();
    const session = new NativeVideoSession({ executable: process.execPath,
      profile: macProfile({ host: '192.168.1.64', fallbackHost: '100.108.42.59', port: 48989 }, {}, 'low'),
      probe: async () => home,
      exec: async (_cmd, args) => { calls.push(args.join(' ')); return home ? prefs : prefs + '<key>NSApplicationUpdateCycleEnabled</key>\n<false/>'; },
      spawnProcess: (_exe, args) => { spawned.push(args[1]); queueMicrotask(() => child.emit('spawn')); return child; } });
    await session.start();
    assert.equal(spawned[0], `${expected}:48989`);
    assert.deepEqual(calls.filter(s => s.startsWith('write ')).sort(), home ? [
      'write com.moonlight-stream.Moonlight NSApplicationUpdateCycleEnabled -bool false',
      `write com.moonlight-stream.Moonlight hosts.1.localaddress -string ${expected}`
    ] : []);
  }
});

test('shutdown waits for process exit before allowing replacement', async () => {
  const child = new EventEmitter(); child.stderr = new EventEmitter();
  let signal;
  child.kill = value => { signal = value; };
  const session = new NativeVideoSession({ executable:process.execPath, profile:macProfile({host:'192.168.1.64'}, {}, 'balanced'), exec:quiet,
    spawnProcess:() => { queueMicrotask(() => child.emit('spawn')); return child; } });
  await session.start();
  let stopped = false;
  const stopping = session.stop().then(() => {stopped=true;});
  await Promise.resolve();
  assert.equal(signal,'SIGTERM'); assert.equal(stopped,false);
  child.emit('close',0); await stopping;
  assert.equal(stopped,true); assert.equal(session.child,null);
});

test('closing stream reports closure and permits reopening without a phantom session', async () => {
  const child = new EventEmitter(); child.stderr = new EventEmitter();
  const session = new NativeVideoSession({executable:process.execPath,profile:macProfile({host:'192.168.1.64'}, {}, 'balanced'),exec:quiet,
    spawnProcess:() => {queueMicrotask(() => child.emit('spawn'));return child;}});
  let status; session.on('status', value => {status=value;});
  await session.start(); child.emit('close',0);
  assert.equal(status.type,'closed'); assert.equal(session.child,null);
  await session.stop();
});
