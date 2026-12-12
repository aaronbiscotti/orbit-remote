// CI only. Verify the signed helper against a disposable TCP listener on the
// Mac runner. No PC, stored identity or launch/resume request is involved.
const assert = require('node:assert/strict');
const { createServer } = require('node:net');
const { once } = require('node:events');
const { checkVideoRoute } = require('../electron/video-route');

async function smoke(helper) {
  const host = '127.0.0.1';
  const server = createServer(socket => socket.end());
  server.listen(0, host);
  await once(server, 'listening');
  const port = server.address().port;
  try {
    assert.deepEqual(await checkVideoRoute(helper, host, port - 21), { step: 'tcp', code: 0 });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  const blocked = await checkVideoRoute(helper, host, port - 21);
  assert.equal(blocked.step, 'tcp');
  assert.notEqual(blocked.code, 0);
  console.log('PASS: packaged video helper checks the UDP route and detects an unreachable RTSP listener.');
}
smoke(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });
