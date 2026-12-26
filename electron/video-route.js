// Run the route check under the video helper's own macOS network identity.
const { execFile } = require('node:child_process');
const { isIP } = require('node:net');
const { promisify } = require('node:util');
const { SUNSHINE_BASE_PORT } = require('./ports');
const exec = promisify(execFile);
// Only bound the home TCP attempt when there's a second saved address to try.
const HOME_CONNECT_MS = 300;

const stages = [
  'startup', 'platform setup', 'address and UDP setup', 'audio setup',
  'RTSP handshake', 'control setup', 'video setup', 'input setup',
  'control connection', 'video connection', 'audio connection', 'input connection'
];

function networkMessage(code, step) {
  const where = `Video failed during ${step} (${code}).`;
  if ([65, 51, 13, 'EHOSTUNREACH', 'ENETUNREACH', 'EACCES'].includes(code)) {
    return `${where} Check Orbit in System Settings → Privacy & Security → Local Network on your Mac. If you use Tailscale, make sure it’s connected on both computers.`;
  }
  if ([60, 61, 'ETIMEDOUT', 'ECONNREFUSED'].includes(code)) {
    return `${where} The PC’s streaming service didn’t answer. Check the connection or try Open Moonlight instead.`;
  }
  return `${where} Try Open Moonlight instead.`;
}

function failureMessage(message) {
  const step = message.type === 'terminated' ? 'streaming' : stages[message.stage] || 'startup';
  return networkMessage(message.code, step);
}

async function checkVideoRoute(helper, address, basePort) {
  // Sunshine assigns the RTSP listener 21 ports above its HTTP listener.
  const port = basePort + 21;
  if (!isIP(address) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('The paired video endpoint is invalid.');
  }
  const { stdout } = await exec(helper, ['--check-route', address, String(port)], { timeout: 3500, maxBuffer: 1024 });
  const result = JSON.parse(stdout);
  if (!Number.isInteger(result.code) || !['udp', 'tcp'].includes(result.step)) {
    throw new Error('The video helper could not check the route. Reinstall Orbit.');
  }
  return result;
}

async function chooseRoute({ profile, identity, helper, send, check, closed }) {
  const { host, fallbackHost, serverCertificate } = profile;
  const basePort = Number(profile.port) || SUNSHINE_BASE_PORT;
  const httpsPort = basePort - 5;
  const alternate = fallbackHost && fallbackHost !== host;
  const candidates = alternate ? [host, fallbackHost] : [host];
  let routeFailure;
  for (const candidate of candidates) {
    if (closed()) return;
    const hasNext = candidate !== candidates.at(-1);
    let address, info, checking;
    try {
      info = await send(candidate, httpsPort, identity, serverCertificate, 'serverinfo', {
        connectTimeout: hasNext ? HOME_CONNECT_MS : undefined,
        onPeer(peer) {
          if (closed()) return;
          // Start only after the pin matches. Check the same numeric peer while
          // Sunshine replies, even if a second DNS lookup would pick another IP.
          address = peer;
          checking = check(helper, peer, basePort).catch(error => ({ error }));
        }
      });
    } catch (error) {
      // A failed pin must always stop the connection, even on a working fallback.
      if (/certificate/i.test(error.message)) throw error;
      if (hasNext) continue;
      if (routeFailure) throw new Error(routeFailure + ' The alternate address also failed.');
      if (['EHOSTUNREACH','ENETUNREACH','EACCES'].includes(error.code)) {
        throw new Error(networkMessage(error.code, 'the PC connection'));
      }
      throw error;
    }
    if (closed()) return;
    const { code, step, error } = await checking;
    if (closed()) return;
    if (error) throw error;
    if (code) {
      const failed = networkMessage(code, step === 'udp' ? 'UDP route selection' : 'the RTSP connection');
      if (hasNext) { routeFailure = failed; continue; }
      throw new Error(routeFailure ? routeFailure + ` The alternate route also failed (${code}).` : failed);
    }
    return { address, info, httpsPort, alternate: candidate !== host };
  }
}

module.exports = { HOME_CONNECT_MS, checkVideoRoute, chooseRoute, failureMessage };
