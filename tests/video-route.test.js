const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chooseRoute, failureMessage } = require('../electron/video-route');
const { VideoSession } = require('../electron/video-session');

function recording(overrides = {}) {
  const calls = [];
  const options = {
    profile: { host: 'home.test', fallbackHost: 'away.test', serverCertificate: 'pin', windowMode: 'spaces' },
    identity: { uniqueid: 'test' }, helper: 'bridge',
    probe: async () => true, closed: () => false,
    send: async (host, port, identity, pin, endpoint, params, peer) => {
      assert.equal(identity.uniqueid, 'test');
      assert.equal(pin, 'pin');
      assert.equal(endpoint, 'serverinfo');
      calls.push([endpoint, host, port]);
      peer(host === 'home.test' ? '192.0.2.1' : '100.64.0.2');
      return '<currentgame>1</currentgame>';
    },
    check: async (helper, peer, port) => {
      calls.push([helper, peer, port]);
      return { code: peer === '192.0.2.1' ? 65 : 0, step: 'udp' };
    },
    ...overrides
  };
  return { calls, options };
}

test('error 65 after successful LAN HTTPS selects a verified video route before launch', async () => {
  const { calls, options } = recording();
  const route = await chooseRoute(options);
  assert.equal(route.address, '100.64.0.2');
  assert.equal(route.alternate, true);
  assert.deepEqual(calls, [
    ['serverinfo', 'home.test', 48984], ['bridge', '192.0.2.1', 48989],
    ['serverinfo', 'away.test', 48984], ['bridge', '100.64.0.2', 48989]
  ]);
});

test('successful direct video keeps the pinned numeric peer and never contacts Tailscale', async () => {
  const { options, calls } = recording({ check: async () => ({ code: 0, step: 'tcp' }) });
  const route = await chooseRoute(options);
  assert.equal(route.address, '192.0.2.1');
  assert.equal(route.alternate, false);
  assert.equal(calls.length, 1);
});

test('TCP route refusal tries the alternate only once and reports both failures', async () => {
  const { options, calls } = recording({ check: async () => ({ code: 61, step: 'tcp' }) });
  await assert.rejects(chooseRoute(options), /RTSP connection \(61\).*alternate route also failed/);
  assert.equal(calls.length, 2);
});

test('a certificate mismatch stops before probing or contacting any other endpoint', async () => {
  const hosts = [];
  const { options } = recording({
    send: async host => { hosts.push(host); throw new Error('Video host certificate changed'); },
    check: () => assert.fail('untrusted peer was probed')
  });
  await assert.rejects(chooseRoute(options), /certificate changed/);
  assert.deepEqual(hosts, ['home.test']);
});

test('closing while the helper checks the LAN never starts a second connection', async () => {
  let closed = false;
  const { options, calls } = recording({
    closed: () => closed, check: async () => { closed = true; return { code: 65, step: 'udp' }; }
  });
  assert.equal(await chooseRoute(options), undefined);
  assert.equal(calls.length, 1);
});

test('no /resume, session keys or engine launch on a blocked route without a fallback', async () => {
  const calls = [];
  const transport = new VideoSession({
    helper: process.execPath, identityPath: require.resolve('../package.json'),
    profile: { windowMode: 'spaces', host: '192.0.2.1' },
    send: async (host, port, identity, pin, endpoint) => {
      calls.push(endpoint);
      return '<currentgame>1</currentgame>';
    },
    check: async () => ({ code: 65, step: 'udp' })
  });
  await assert.rejects(transport.start(), /UDP route selection \(65\).*Local Network/);
  assert.deepEqual(calls, ['serverinfo']);
  assert.equal(transport.child, undefined);
});

test('the initial and established stream errors tell the user where the connection failed', () => {
  assert.match(failureMessage({ type: 'error', stage: 2, code: 65 }), /address and UDP setup \(65\).*Local Network/);
  assert.match(failureMessage({ type: 'error', stage: 4, code: 65 }), /RTSP handshake \(65\)/);
  assert.match(failureMessage({ type: 'terminated', code: -100 }), /streaming \(-100\)/);
});
