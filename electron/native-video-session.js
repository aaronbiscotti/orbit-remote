// The native player owns decoding, presentation, input, and its independent window.
const fs = require('node:fs');
const net = require('node:net');
const { spawn, execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { SUNSHINE_BASE_PORT } = require('./ports');
const { HOME_CONNECT_MS } = require('./video-route');

const MOONLIGHT_PREFS = 'com.moonlight-stream.Moonlight';
const run = (cmd, args) => new Promise((resolve, reject) =>
  execFile(cmd, args, (error, stdout) => (error ? reject(error) : resolve(stdout))));

// Keep launch preferences separate from the paired PC and its addresses.
const QUALITY_KBPS = Object.freeze({ crisp: 25000, balanced: 12000, low: 6000 });
const macChoices = {
  windowMode: ['fullscreen', 'windowed', 'spaces'],
  systemKeys: ['fullscreen', 'never'],
  streamSize: ['original', '720p60', '1080p60', '1080p120', '1440p60', '1440p120'],
  crispRate: [String(QUALITY_KBPS.crisp), '40000']
};

function macPreferences(settings = {}) {
  return Object.fromEntries(Object.entries(macChoices).map(([name, choices]) =>
    [name, choices.includes(settings?.[name]) ? settings[name] : choices[0]]));
}

function macProfile(video, settings, quality) {
  const { windowMode, systemKeys, streamSize, crispRate } = macPreferences(settings);
  const [height, fps] = streamSize === 'original'
    ? [1080, Number(video.fps) || 120]
    : streamSize.split('p').map(Number);
  // 720p Low Data cuts the usual 6 Mbps by a third while retaining 60 fps.
  const bitrate = quality === 'low' && height === 720 ? 4000 : QUALITY_KBPS[quality];
  return {
    ...video, windowMode, systemKeys, width: height * 16 / 9, height, fps,
    bitrate: quality === 'crisp' ? Number(crispRate) : bitrate
  };
}

function streamArgs(profile) {
  const port = Math.round(Math.max(1, Math.min(65535, Number(profile.port) || SUNSHINE_BASE_PORT)));
  const host = String(profile.host || '');
  if (!/^[a-zA-Z0-9.:-]+$/.test(host) || host.startsWith('-')) throw new Error('Invalid streaming host.');
  return ['stream', `${host}:${port}`, 'Desktop',
    '--resolution', `${profile.width}x${profile.height}`,
    '--fps', String(profile.fps), '--bitrate', String(profile.bitrate),
    '--display-mode', profile.windowMode === 'windowed' ? 'windowed' : 'fullscreen',
    '--video-codec', 'HEVC', '--video-decoder', 'hardware',
    '--absolute-mouse', '--no-vsync', '--no-frame-pacing', '--no-game-optimization',
    '--no-quit-after', '--capture-system-keys', profile.systemKeys === 'never' ? 'never' : 'fullscreen',
    '--no-hdr', '--no-yuv444'];
}

// True if something answers on host:port quickly. The PC's home-network address only answers at home.
function reachable(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: HOME_CONNECT_MS });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

// Moonlight tries each PC's saved "local" address first, so store the route Orbit picked there.
// Also stop macOS 26 from handing Moonlight 6.2.0 the mouse only once per screen refresh (~150 updates/s).
// shortcut: remove the NSApplicationUpdateCycleEnabled write once a Moonlight release after 6.2.0 sets it itself.
async function prepareMoonlight(address, knownAddresses, exec) {
  const prefs = await exec('defaults', ['export', MOONLIGHT_PREFS, '-']);
  if (!/<key>NSApplicationUpdateCycleEnabled<\/key>\s*<false\/>/.test(prefs)) {
    await exec('defaults', ['write', MOONLIGHT_PREFS, 'NSApplicationUpdateCycleEnabled', '-bool', 'false']);
  }
  const saved = /<key>hosts\.(\d+)\.(local|manual|remote)address<\/key>\s*<string>([^<]*)<\/string>/g;
  const hosts = [...prefs.matchAll(saved)];
  const pc = hosts.find(m => knownAddresses.includes(m[3]));
  if (!pc || hosts.some(m => m[1] === pc[1] && m[2] === 'local' && m[3] === address)) return;
  await exec('defaults', ['write', MOONLIGHT_PREFS, `hosts.${pc[1]}.localaddress`, '-string', address]);
}

class NativeVideoSession extends EventEmitter {
  constructor({ executable, profile, spawnProcess = spawn, exec = run, probe = reachable }) {
    super(); this.executable = executable; this.profile = profile; this.spawnProcess = spawnProcess;
    this.exec = exec; this.probe = probe;
    this.closed = false;
  }
  async start() {
    if (!fs.existsSync(this.executable)) throw new Error('Install Moonlight in Applications to open the stream window.');
    // Keep the existing Moonlight CLI rate range without changing the paired Spaces rate.
    const p = { ...this.profile, fps: Math.round(Math.max(30, Math.min(120, this.profile.fps))) };
    // At home the PC's home-network address answers; away from home use the Tailscale fallback.
    const host = p.fallbackHost && !(await this.probe(p.host, Number(p.port) || SUNSHINE_BASE_PORT)) ? p.fallbackHost : p.host;
    const args = streamArgs({ ...p, host });
    await prepareMoonlight(host, [p.host, p.fallbackHost].filter(Boolean), this.exec)
      .catch((error) => console.log('ORBIT_MOONLIGHT_PREFS', error.message));
    await new Promise((resolve, reject) => {
      const child = this.child = this.spawnProcess(this.executable, args, { stdio: ['ignore','ignore','pipe'] });
      this.exited = new Promise(done => child.once('close', done));
      child.once('spawn', resolve);
      child.once('error', reject);
      child.stderr?.on('data', chunk => {
        // Moonlight writes a bounded private log. Keep only its log-file locator here.
        const log = String(chunk).match(/Redirecting log output to (.+)/)?.[1];
        if (log) console.log('ORBIT_NATIVE_LOG', log.trim());
      });
      child.once('close', (code) => {
        this.child = null;
        if (!this.closed) this.emit('status', { type:'closed', code,
          message: code ? `Stream window closed (${code}). Reopen it to try again.` : 'Stream window closed.' });
      });
    });
    this.launchInfo = {
      requested: {
        resolution: `${p.width}x${p.height}`, fps: p.fps, kbps: p.bitrate
      }
    };
    return this.launchInfo;
  }
  async stop() {
    this.closed = true;
    const child = this.child;
    if (!child) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 2500);
    await this.exited;
    clearTimeout(timer);
  }
}
module.exports = { QUALITY_KBPS, NativeVideoSession, streamArgs, macPreferences, macProfile };
