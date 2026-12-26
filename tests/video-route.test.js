const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chooseRoute, failureMessage } = require('../electron/video-route');
const { VideoSession } = require('../electron/video-session');

function recording(overrides = {}) {
  const calls = [];
  const options = {
    profile: { host: 'home.test', fallbackHost: 'away.test', serverCertificate: 'pin', windowMode: 'spaces' },
    identity: { uniqueid: 'test' }, helper: 'bridge',
    closed: () => false,
    send: async (host, port, identity, pin, endpoint, { onPeer }) => {
      assert.equal(identity.uniqueid, 'test');
      assert.equal(pin, 'pin');
      assert.equal(endpoint, 'serverinfo');
      calls.push([endpoint, host, port]);
      onPeer(host === 'home.test' ? '192.0.2.1' : '100.64.0.2');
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
    send: async (host, port, identity, pin, endpoint, { onPeer }) => {
      calls.push(endpoint);
      onPeer(host);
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

test('a silent primary falls back, a slow TLS connection stays primary and a pin mismatch stops before GET', async t => {
  const { EventEmitter } = require('node:events');
  const certificate = require('node:tls').rootCertificates[0];
  const fingerprint256 = new (require('node:crypto').X509Certificate)(certificate).fingerprint256;
  const attempts = [], requests = [], checks = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = () => t.mock.timers.tick(500);
  t.mock.method(require('node:https'), 'request', (options, respond) => {
    attempts.push(options.host);
    const socket = Object.assign(new EventEmitter(), {
      connecting: true, remoteAddress: options.host,
      getPeerCertificate: () => ({ fingerprint256: options.host === '192.0.2.4' ? 'changed' : fingerprint256 })
    });
    const req = Object.assign(new EventEmitter(), {
      destroy(error) { this.destroyed = true; socket.emit('close'); this.emit('error', error); },
      end() {
        requests.push(options.host);
        const res = Object.assign(new EventEmitter(), { statusCode: 200, setEncoding() {} });
        respond(res);
        res.emit('end');
      }
    });
    queueMicrotask(() => {
      req.emit('socket', socket);
      if (options.host === '192.0.2.1') { tick(); return; }
      if (options.host === '100.64.0.2') tick(); // The alternate gets the full connection budget.
      socket.emit('connect');
      tick(); // Slow TLS after a successful TCP connection must still work.
      socket.emit('secureConnect');
    });
    return req;
  });
  const prepare = host => new VideoSession({
    helper: process.execPath, identityPath: require.resolve('../package.json'),
    profile: { host, fallbackHost: '100.64.0.2', serverCertificate: certificate },
    check: async (_, peer) => { checks.push(peer); return { code: 0 }; }
  }).prepare();
  await prepare('192.0.2.1');
  await prepare('192.0.2.3');
  await assert.rejects(prepare('192.0.2.4'), /certificate changed/);
  assert.deepEqual(attempts, ['192.0.2.1', '100.64.0.2', '192.0.2.3', '192.0.2.4']);
  assert.deepEqual(requests, ['100.64.0.2', '192.0.2.3']);
  assert.deepEqual(checks, ['100.64.0.2', '192.0.2.3']);
});

test('the helper runs while serverinfo is in flight and its failure still blocks launch', async () => {
  const reply = Promise.withResolvers();
  let checked;
  const { options } = recording({
    send: async (host, port, identity, pin, endpoint, { onPeer }) => {
      onPeer('192.0.2.1');
      return reply.promise;
    },
    check: async (_, peer) => { checked = peer; throw new Error('helper unavailable'); }
  });
  const choosing = chooseRoute(options);
  await new Promise(setImmediate);
  assert.equal(checked, '192.0.2.1');
  reply.resolve('<currentgame>0</currentgame>');
  await assert.rejects(choosing, /helper unavailable/);
});
