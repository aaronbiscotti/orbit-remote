const { app, BrowserWindow, Menu, ipcMain, clipboard, dialog, globalShortcut, powerSaveBlocker } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const tls = require('tls');
const https = require('https');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { promisify } = require('node:util');
const { VideoSession } = require('./video-session');
const { SpaceSession } = require('./space-session');
const { NativeVideoSession, macPreferences, macProfile, QUALITY_KBPS } = require('./native-video-session');
const { ENGINE_ADMIN_PORT, ENGINE_TAKEOVER_PORT } = require('./ports');
const { isValidAccelerator } = require('./shortcut-keys');

// Mac stream shortcuts. The defaults are the keys Moonlight itself uses for the same two actions.
const DEFAULT_STREAM_SHORTCUTS = { release: 'Control+Alt+Shift+Z', close: 'Control+Alt+Shift+Q' };

const isSmokeTest = process.argv.includes('--smoke-test');
const isWindows = process.platform === 'win32';
if (isWindows) app.setAppUserModelId('local.orbit.remote');

let mainWindow = null;
if(!app.requestSingleInstanceLock())app.exit(0);
app.on('second-instance',()=>{if(mainWindow&&!mainWindow.isDestroyed()){if(mainWindow.isMinimized())mainWindow.restore();mainWindow.show();mainWindow.focus();}});
let powerBlockerId = null;

// ============================================================================
// Paths & Persistent Client Configuration
// ============================================================================
function getRepoOrResourceRoot() {
  if (app.isPackaged) {
    return process.resourcesPath;
  }
  return path.resolve(__dirname, '..');
}

function getWindowsWorkRoot() {
  const devRoot = path.resolve(__dirname, '..');
  if (!app.isPackaged && fs.existsSync(path.join(devRoot, 'scripts'))) {
    return devRoot;
  }
  const userRoot = path.join(app.getPath('userData'), 'host-workspace');
  fs.mkdirSync(userRoot, { recursive: true });
  return userRoot;
}

let cachedHostPaths = null;

// Stops Orbit's own engine running from this folder. Matching by folder, never by name: the real Sunshine,
// which Moonlight needs, is also called sunshine.exe, as were older Orbit copies.
function stopOrbitEngine(folder) {
  const prefix = folder.replace(/'/g, "''");
  const command = `Get-Process -Name 'Orbit.Host','sunshine' -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '${prefix}\\*' } | Stop-Process -Force`;
  return promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
    { windowsHide: true, timeout: 20000 }).catch(error => console.warn('Host stop failed:', error.message));
}

// This computer's own SSH public key, if it has one (public keys are safe to share).
function readSshPublicKey() {
  for (const name of ['id_ed25519.pub', 'id_ecdsa.pub', 'id_rsa.pub']) {
    try {
      return fs.readFileSync(path.join(os.homedir(), '.ssh', name), 'utf8').trim();
    } catch {}
  }
  return '';
}

// Startup and host status can overlap. Only one caller may refresh the installed files.
let preparingHost;
async function ensureWindowsHostPrepared(force = false) {
  if (!isWindows) return null;
  if (preparingHost) return preparingHost;
  if (!force && cachedHostPaths && hostAdminCredentials) return cachedHostPaths;
  preparingHost = prepareWindowsHost().finally(() => { preparingHost = null; });
  return preparingHost;
}

async function prepareWindowsHost() {
  const workRoot = getWindowsWorkRoot();
  const runtimeDir = path.join(workRoot, 'runtime', 'sunshine', 'Sunshine');
  const configDir = path.join(runtimeDir, 'config');
  const credDir = path.join(configDir, 'credentials');
  const scriptsDest = path.join(workRoot, 'scripts');

  fs.mkdirSync(credDir, { recursive: true });
  fs.mkdirSync(scriptsDest, { recursive: true });

  // Copy packaged scripts if running from installer
  const resourceRoot = getRepoOrResourceRoot();
  const srcScripts = path.join(resourceRoot, 'scripts');
  if (fs.existsSync(srcScripts) && path.resolve(srcScripts) !== path.resolve(scriptsDest)) {
    for (const file of fs.readdirSync(srcScripts)) {
      if (file.endsWith('.ps1')) {
        await fs.promises.copyFile(path.join(srcScripts, file), path.join(scriptsDest, file));
      }
    }
  }

  // Refresh the bundled Windows control service, preserving its configuration.
  const srcEngine = fs.existsSync(path.join(resourceRoot, 'engine', 'Orbit.Host.exe'))
    ? path.join(resourceRoot, 'engine')
    : path.join(resourceRoot, 'dist', 'Orbit-Host');

  // This is the only place that copies the engine. It runs from this folder, not from the installed app,
  // so installing an update never has to overwrite files a running engine is using.
  const agentExe = path.join(runtimeDir, 'Orbit.Host.exe');
  const engineFingerprint = (dir) => ['Orbit.Core.dll', 'Orbit.Host.dll'].map((name) => {
    try {
      return crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex');
    } catch {
      return '';
    }
  }).join(':');
  const staleEngine = !fs.existsSync(agentExe) || engineFingerprint(runtimeDir) !== engineFingerprint(srcEngine);
  if (fs.existsSync(path.join(srcEngine, 'Orbit.Host.exe')) && staleEngine) {
    // Stop the copy first: Windows won't overwrite running files, and a half-copied engine drops every connection.
    if (fs.existsSync(agentExe) || fs.existsSync(path.join(runtimeDir, 'sunshine.exe'))) {
      await stopOrbitEngine(runtimeDir);
    }
    try {
      for (const entry of await fs.promises.readdir(srcEngine, { withFileTypes: true })) {
        if (entry.isFile()) await fs.promises.copyFile(path.join(srcEngine, entry.name), path.join(runtimeDir, entry.name));
      }
    } catch (error) {
      // Mark an interrupted refresh stale for the next attempt.
      await fs.promises.rm(path.join(runtimeDir, 'Orbit.Core.dll'), { force: true });
      throw error;
    }
    // Older versions also ran a renamed copy called sunshine.exe, the same name as the real Sunshine.
    for (const old of ['sunshine.exe', 'sunshine.runtimeconfig.json', 'sunshine.deps.json']) {
      try { fs.rmSync(path.join(runtimeDir, old), { force: true }); } catch {}
    }
  }

  const configFile = path.join(configDir, 'sunshine.conf');
  if (!fs.existsSync(configFile)) {
    fs.writeFileSync(
      configFile,
      [
        `sunshine_name = ${os.hostname()}`,
        'engine = orbit-takeover'
      ].join('\n'),
      'utf8'
    );
  }

  const stateFile = path.join(configDir, 'sunshine_state.json');
  const localKeyFile = path.join(configDir, 'local_admin_key.json');

  // Preserve the host's pairing records when provisioning the local login.
  let localCreds = null;
  if (fs.existsSync(localKeyFile)) {
    localCreds = JSON.parse(fs.readFileSync(localKeyFile, 'utf8'));
  }
  if (!localCreds || !localCreds.username || !localCreds.password) {
    localCreds = {
      username: 'orbit',
      password: crypto.randomBytes(24).toString('hex')
    };
    replaceJson(localKeyFile, localCreds);
  }

  const stateObj = fs.existsSync(stateFile)
    ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { clients: [] };
  if (!Array.isArray(stateObj.clients)) throw new Error('Cannot read the existing Orbit pairing list.');

  const saltBuf =
    stateObj.passwordSaltHex && stateObj.passwordSaltHex.length === 32
      ? Buffer.from(stateObj.passwordSaltHex, 'hex')
      : crypto.randomBytes(16);
  const expectedHashHex = (await promisify(crypto.pbkdf2)(localCreds.password, saltBuf, 100000, 32, 'sha256'))
    .toString('hex').toUpperCase();

  if (
    stateObj.username !== localCreds.username ||
    stateObj.passwordHashHex?.toUpperCase() !== expectedHashHex
  ) {
    stateObj.username = localCreds.username;
    stateObj.passwordSaltHex = saltBuf.toString('hex').toUpperCase();
    stateObj.passwordHashHex = expectedHashHex;
    replaceJson(stateFile, stateObj);
  }

  hostAdminCredentials = localCreds;

  cachedHostPaths = {
    runtimeDir,
    configFile,
    agentExe,
    scriptsDir: scriptsDest
  };
  return cachedHostPaths;
}

function getClientConfigPath() {
  return path.join(app.getPath('userData'), 'orbit-client.json');
}

function loadClientConfig() {
  const cfgPath = getClientConfigPath();
  let cfg = {};
  if (fs.existsSync(cfgPath)) {
    // Never regenerate keys over a corrupt or temporarily unreadable pairing file.
    cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  }
  let changed = false;
  if (!cfg.clientId) {
    cfg.clientId = crypto.randomUUID().replace(/-/g, '');
    changed = true;
  }
  if (!cfg.secretHex || cfg.secretHex.length !== 64) {
    cfg.secretHex = crypto.randomBytes(32).toString('hex');
    changed = true;
  }
  if (!Array.isArray(cfg.computers)) {
    cfg.computers = [];
    changed = true;
  }
  cfg.macStream = macPreferences(cfg.macStream);
  if (typeof cfg.qualityMode !== 'string' || !Object.hasOwn(QUALITY_KBPS, cfg.qualityMode)) {
    cfg.qualityMode = cfg.qualityMode === 'smooth' ? 'low' : 'crisp';
    changed = true;
  }
  cfg.streamShortcuts = Object.fromEntries(Object.entries(DEFAULT_STREAM_SHORTCUTS).map(([action, fallback]) =>
    [action, isValidAccelerator(cfg.streamShortcuts?.[action]) ? cfg.streamShortcuts[action] : fallback]));
  cfg.tokenHashHex = crypto
    .createHash('sha256')
    .update(Buffer.from(cfg.secretHex, 'hex'))
    .digest('hex')
    .toLowerCase();

  if (changed) saveClientConfig(cfg);
  return cfg;
}

function saveClientConfig(cfg) {
  const copy = {
    clientId: cfg.clientId,
    secretHex: cfg.secretHex,
    qualityMode: cfg.qualityMode,
    macStream: cfg.macStream,
    streamShortcuts: cfg.streamShortcuts,
    computers: cfg.computers
  };
  replaceJson(getClientConfigPath(), copy);
}

// Serialize small edits between IPC calls and leave the old file intact on write failure.
function replaceJson(file, data) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

// ============================================================================
// Network & Crypto Helpers
// ============================================================================
function primaryAddress() {
  let lanIp;
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal || addr.address.startsWith('169.254.')) continue;
      const [first, second] = addr.address.split('.').map(Number);
      // Prefer a Tailscale address the Mac can also use away from home (100.64.0.0/10).
      if (name.toLowerCase().includes('tailscale') || (first === 100 && second >= 64 && second <= 127)) return addr.address;
      lanIp ??= addr.address;
    }
  }
  return lanIp;
}

function computePairingCommitment(pin, certSha256Hex, clientId, tokenHashHex) {
  const key = crypto
    .createHash('sha256')
    .update(`${pin.trim()}:${certSha256Hex.toLowerCase()}`, 'utf8')
    .digest();
  return crypto
    .createHmac('sha256', key)
    .update(`${clientId}:${tokenHashHex.toLowerCase()}`, 'utf8')
    .digest('hex')
    .toLowerCase();
}

function peerFingerprint(socket) {
  return String(socket.getPeerCertificate()?.fingerprint256 || '').replace(/:/g, '').toLowerCase();
}

function computeAuthProof(tokenHashHex, serverNonce, certSha256Hex) {
  const key = Buffer.from(tokenHashHex, 'hex');
  return crypto
    .createHmac('sha256', key)
    .update(`${serverNonce}:${certSha256Hex.toLowerCase()}`, 'utf8')
    .digest('hex')
    .toLowerCase();
}

const { writeProtocolFrame, receiveFrames, MAX_BINARY_BYTES } = require('./protocol');

// ============================================================================
// Windows Host Engine & Admin Loopback API Client
// ============================================================================
let hostAdminCredentials = null; // { username, password }
const loopbackHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 6,
  rejectUnauthorized: false
});

async function adminApiRequest(method, apiPath, bodyObj = null) {
  if (!await ensureWindowsHostPrepared()) throw new Error('Host unavailable.');
  return new Promise((resolve, reject) => {
    const creds = hostAdminCredentials;
    const headers = { 'Content-Type': 'application/json' };
    if (creds && creds.username) {
      headers['Authorization'] =
        'Basic ' + Buffer.from(`${creds.username}:${creds.password}`).toString('base64');
    }
    const payload = bodyObj ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    if (payload) headers['Content-Length'] = payload.length;

    const req = https.request(
      {
        hostname: '127.0.0.1',
        port: ENGINE_ADMIN_PORT,
        path: '/' + apiPath.replace(/^\/+/, ''),
        method,
        headers,
        agent: loopbackHttpsAgent,
        rejectUnauthorized: false,
        timeout: 2500
      },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode === 401) {
            return reject(new Error('Unauthorized'));
          }
          try {
            const json = JSON.parse(text || '{}');
            resolve({ statusCode: res.statusCode, data: json });
          } catch {
            reject(new Error('Invalid response from local host engine.'));
          }
        });
      }
    );

    req.on('error', (err) => reject(err));
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Local host engine request timed out.'));
    });

    if (payload) req.write(payload);
    req.end();
  });
}

function isEngineProcessRunning() {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: ENGINE_ADMIN_PORT, timeout: 600 });
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

let startingHost;
async function startLocalWindowsEngineIfNeeded() {
  if (!isWindows) return false;
  const paths = await ensureWindowsHostPrepared(); // also replaces an engine copy left over from an older version
  const running = await isEngineProcessRunning();
  if (running) return true;

  if (!paths || !fs.existsSync(paths.agentExe)) return false;

  try {
    const child = spawn(paths.agentExe, [paths.configFile], {
      cwd: paths.runtimeDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();
    await new Promise((r) => setTimeout(r, 1000));
    return await isEngineProcessRunning();
  } catch {
    return false;
  }
}

// ============================================================================
// Active Client Takeover Session State
// ============================================================================
let pairSocket = null;
let sessionSocket = null;
let videoSession = null;
let sessionAddress = null;
let connectControlSession;
let controlConnecting;
let videoOperation = Promise.resolve();
function queueVideoOperation(fn) {
  const next = videoOperation.catch(() => {}).then(fn);
  videoOperation = next;
  return next;
}

// In the stream, Moonlight takes the keyboard and keeps the pointer inside the picture, so these are the way out.
// Orbit registers them with macOS only while a stream is open; the keys stay free for other apps otherwise.
let streamShortcutsOn = [];
function releaseStream() {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  app.focus({ steal: true }); // Moonlight lets go of the keyboard and pointer once it is no longer the front app.
}
function closeStream() {
  const session = videoSession;
  if (!session) return;
  releaseStream();
  queueVideoOperation(async () => {
    await session.stop(); // Asks Moonlight to quit, and force-quits it if it hasn't after 2.5 seconds.
    if (videoSession === session && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('video:status', { type: 'closed', message: 'Stream window closed.' });
    }
  }).catch((error) => console.log('ORBIT_STREAM_CLOSE', error.message));
}
function setStreamShortcuts(on) {
  for (const accelerator of streamShortcutsOn) globalShortcut.unregister(accelerator);
  streamShortcutsOn = [];
  if (!on) return;
  const { release, close } = loadClientConfig().streamShortcuts;
  for (const [accelerator, run] of [[release, releaseStream], [close, closeStream]]) {
    if (globalShortcut.register(accelerator, run)) streamShortcutsOn.push(accelerator);
    else console.log('ORBIT_SHORTCUT_REFUSED', accelerator);
  }
}
// True if macOS will register the shortcut. It can refuse one, for example a key it reserves.
function macAcceptsShortcut(accelerator) {
  if (globalShortcut.isRegistered(accelerator)) return true;
  const accepted = globalShortcut.register(accelerator, () => {});
  if (accepted) globalShortcut.unregister(accelerator);
  return accepted;
}

async function ensureControlSession() {
  if (!sessionAddress) throw new Error('No active PC session.');
  if (controlConnecting) return controlConnecting;
  if (sessionSocket && !sessionSocket.destroyed) return;
  controlConnecting = connectControlSession(sessionAddress).finally(() => { controlConnecting = null; });
  return controlConnecting;
}

async function closeRemoteSession() {
  if (videoSession) { const old = videoSession; videoSession = null; await old.stop(); }
  sessionAddress = null;
  return closeControlSession();
}

function closeControlSession() {
  const sock = sessionSocket;
  sessionSocket = null;
  if (!sock || sock.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => { sock.destroy(); resolve(); }, 800);
    sock.once('close', () => { clearTimeout(timer); resolve(); });
    sock.end();
  });
}

function parseHostPort(addressInput) {
  const trimmed = String(addressInput || '').trim();
  const idx = trimmed.lastIndexOf(':');
  if (idx > 0 && !trimmed.includes(']')) {
    const port = parseInt(trimmed.slice(idx + 1), 10);
    if (port > 0 && port < 65536) {
      return { host: trimmed.slice(0, idx), port };
    }
  }
  return { host: trimmed, port: ENGINE_TAKEOVER_PORT };
}

// Reachability only describes this run. Keep credentials and video profiles in the main process.
const reachability = new Map();
function computerCards(computers) {
  return computers.map(pc => {
    const online = reachability.get(pc.address) ?? null;
    const paired = Boolean(pc.paired);
    return { address: pc.address, name: pc.name, paired, online,
      canTryVideo: !online && paired && hasCachedMacVideo(pc) };
  });
}

// Read after discovery so a removal, pairing or settings edit wins over a late probe.
function applyProbes(results, adding = false) {
  const cfg = loadClientConfig();
  const byAddress = new Map(cfg.computers.map(pc => [pc.address, pc]));
  let changed = false;
  for (const result of results) {
    let pc = byAddress.get(result.address);
    if (!pc) {
      if (!adding) continue;
      pc = { address: result.address, name: result.name, paired: false };
      cfg.computers.push(pc);
      changed = true;
    }
    if (result.tokenHashHex !== pc.tokenHashHex) continue;
    reachability.set(pc.address, result.online);
    if (!result.online) continue;
    for (const key of ['name', 'paired', 'certSha256']) {
      if (pc[key] === result[key]) continue;
      pc[key] = result[key];
      changed = true;
    }
  }
  if (changed) saveClientConfig(cfg);
  return computerCards(cfg.computers);
}

function hasCachedMacVideo(pc) {
  return process.platform === 'darwin' && Boolean(pc?.video?.host) &&
    Array.isArray(pc.monitors) && pc.monitors.length > 0;
}

function probeSingleComputer(entry, cfg) {
  return new Promise((resolve) => {
    const { host, port } = parseHostPort(entry.address);
    const sock = tls.connect({ host, port, rejectUnauthorized: false }, () => {
      sock.setNoDelay(true);
      writeProtocolFrame(sock, { type: 'probe', clientId: cfg.clientId, clientName: os.hostname() });
    });
    const finish = (update) => {
      clearTimeout(deadline);
      resolve({ ...entry, ...update });
      sock.destroy();
    };
    // Bound the entire status check, including DNS and a silent TLS peer.
    const deadline = setTimeout(() => finish({ online: false }), 3000);

    receiveFrames(sock, (json) => {
      if (json.type === 'probe_result') {
        finish({
          online: true,
          name: json.hostname || entry.name,
          paired: Boolean(json.paired),
          certSha256: json.paired && !entry.certSha256 ? peerFingerprint(sock) : entry.certSha256
        });
      }
    });

    sock.once('error', () => finish({ online: false }));
    sock.once('close', () => { clearTimeout(deadline); resolve({ ...entry, online: false }); });
  });
}

// ============================================================================
// IPC Handlers
// ============================================================================
function registerIpcHandlers() {
  ipcMain.handle('app:info', () => {
    const { qualityMode, streamShortcuts, macStream, computers } = loadClientConfig();
    return { isWindows, clientConfig: { qualityMode, streamShortcuts, macStream, computers: computerCards(computers) } };
  });

  ipcMain.handle('settings:stream', (_event, { qualityMode, macStream } = {}) => {
    const cfg = loadClientConfig();
    const previousQuality = cfg.qualityMode;
    const previousStream = JSON.stringify(cfg.macStream);
    if (qualityMode !== undefined) {
      if (typeof qualityMode !== 'string' || !Object.hasOwn(QUALITY_KBPS, qualityMode)) throw new Error('Unknown quality.');
      cfg.qualityMode = qualityMode;
    }
    if (process.platform === 'darwin' && macStream) cfg.macStream = macPreferences({ ...cfg.macStream, ...macStream });
    if (cfg.qualityMode !== previousQuality || JSON.stringify(cfg.macStream) !== previousStream) saveClientConfig(cfg);
    return { qualityMode: cfg.qualityMode, macStream: cfg.macStream };
  });

  ipcMain.handle('settings:monitor-keys', async () => {
    if (process.platform !== 'darwin') return;
    const answer = await dialog.showMessageBox(mainWindow, {
      type: 'info', message: 'Switch PC displays with ⌥1 and ⌥2',
      detail: 'This optional shortcut needs Karabiner-Elements 15.2.3 or newer. Add Orbit’s rules to its library, then enable the ones you want. They only apply while Moonlight is in front. Without Karabiner, use ⌃⌥⇧F1 and ⌃⌥⇧F2.',
      buttons: ['Add rules', 'Cancel'], cancelId: 1, defaultId: 1
    });
    if (answer.response !== 0) return;
    const dir = path.join(os.homedir(), '.config', 'karabiner', 'assets', 'complex_modifications');
    const file = 'orbit-moonlight-keys.json';
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.writeFileSync(path.join(dir, file), fs.readFileSync(path.join(__dirname, file)), { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    await dialog.showMessageBox(mainWindow, {
      type: 'info', message: 'Enable your shortcuts in Karabiner-Elements',
      detail: 'Under Complex Modifications, choose Add predefined rule and search for Moonlight. Enable display switching or the separate window shortcuts (⌥W and ⌥D). Existing files are left as they are.'
    });
  });

  ipcMain.handle('settings:set-stream-shortcut', (_event, { action, accelerator } = {}) => {
    if (!Object.hasOwn(DEFAULT_STREAM_SHORTCUTS, action)) throw new Error('Unknown shortcut.');
    if (!isValidAccelerator(accelerator)) throw new Error('Use Control or Command, plus a letter, number or function key.');
    const cfg = loadClientConfig();
    if (Object.entries(cfg.streamShortcuts).some(([other, used]) => other !== action && used === accelerator)) {
      throw new Error('The other stream shortcut already uses those keys.');
    }
    if (!macAcceptsShortcut(accelerator)) throw new Error('macOS did not accept that shortcut. Try different keys.');
    cfg.streamShortcuts[action] = accelerator;
    saveClientConfig(cfg);
    if (streamShortcutsOn.length) setStreamShortcuts(true); // a stream is open: switch to the new keys now
    return { streamShortcuts: cfg.streamShortcuts };
  });

  // --- Windows Host Mode Handlers ---
  ipcMain.handle('host:get-status', async () => {
    if (!isWindows) return { supported: false };
    if (startingHost) await startingHost;
    const status = { supported: true, network: { primaryAddress: primaryAddress() } };
    try {
      const { data } = await adminApiRequest('GET', 'api/config');
      if (!data?.status) return { ...status, running: false };
      return {
        ...status, running: true, privilege: data.privilege, activeSessions: data.activeSessions,
        // A service installed before build 42 may outlive the Electron update.
        pendingPairs: data.pairings ?? (await adminApiRequest('GET', 'api/pin')).data.pairings,
        pairedClients: data.named_certs ?? (await adminApiRequest('GET', 'api/clients/list')).data.named_certs
      };
    } catch (error) {
      if (error.message === 'Unauthorized') {
        await ensureWindowsHostPrepared(true);
        return { ...status, running: false };
      }
      return { ...status, running: await startLocalWindowsEngineIfNeeded() };
    }
  });

  ipcMain.handle('host:enable-system-access', async () => {
    const paths = await ensureWindowsHostPrepared(true);
    const fwScript = path.join(paths.scriptsDir, 'enable-firewall.ps1').replace(/'/g, "''");
    const adminScript = path.join(paths.scriptsDir, 'start-host-admin.ps1').replace(/'/g, "''");
    const innerCmd = `& '${fwScript}'; & '${adminScript}'`;
    const encoded = Buffer.from(innerCmd, 'utf16le').toString('base64');
    const outerCmd = `$p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}'; exit $p.ExitCode`;

    await new Promise((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', outerCmd],
        { windowsHide: true },
        (err) => {
          if (err) return reject(new Error('Administrator approval was cancelled or failed.'));
          resolve(true);
        }
      );
    });

    let verifiedPrivilege = 'Standard';
    for (let attempt = 0; attempt < 8; attempt++) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const cfgRes = await adminApiRequest('GET', 'api/config');
        const priv = cfgRes?.data?.privilege || 'Standard';
        if (priv === 'SYSTEM' || priv === 'Administrator') {
          verifiedPrivilege = priv;
          break;
        }
      } catch {}
    }

    if (verifiedPrivilege !== 'SYSTEM' && verifiedPrivilege !== 'Administrator') {
      throw new Error('Administrator service did not start in SYSTEM mode. Try clicking Enable again.');
    }
    return { ok: true, privilege: verifiedPrivilege };
  });

  ipcMain.handle('host:pair-mac', async (_event, { pairingId, pin, name }) => {
    const res = await adminApiRequest('POST', 'api/pin', {
      pairing_id: pairingId,
      pin: String(pin || '').trim(),
      name: name || 'Mac'
    });
    if (!res.data || !res.data.status) {
      throw new Error('Pairing code did not match. Check the 4-digit code on your Mac and try again.');
    }
    return { ok: true };
  });

  ipcMain.handle('host:revoke-client', async (_event, { uuid }) => {
    const res = await adminApiRequest('POST', 'api/clients/unpair', { uuid });
    return { ok: Boolean(res.data && res.data.status) };
  });

  ipcMain.handle('host:keep-awake', (_event, { enabled }) => {
    if (enabled) {
      if (powerBlockerId === null || !powerSaveBlocker.isStarted(powerBlockerId)) {
        powerBlockerId = powerSaveBlocker.start('prevent-display-sleep');
      }
    } else if (powerBlockerId !== null && powerSaveBlocker.isStarted(powerBlockerId)) {
      powerSaveBlocker.stop(powerBlockerId);
      powerBlockerId = null;
    }
    return { enabled: Boolean(enabled) };
  });

  // --- Client / Remote OS Takeover Mode Handlers ---
  ipcMain.handle('client:list-pcs', async () => {
    const cfg = loadClientConfig();
    if (!cfg.computers.length) return [];
    return applyProbes(await Promise.all(cfg.computers.map(pc => probeSingleComputer(pc, cfg))));
  });

  ipcMain.handle('client:add-pc', async (_event, { address }) => {
    const { host, port } = parseHostPort(address);
    if (!host) throw new Error('Enter a PC IP or Tailscale address.');
    const canonical = port === ENGINE_TAKEOVER_PORT ? host : `${host}:${port}`;
    const cfg = loadClientConfig();
    const existing = cfg.computers.find(c => c.address.toLowerCase() === canonical.toLowerCase());
    const probed = await probeSingleComputer(existing || { address: canonical, name: host }, cfg);
    return applyProbes([probed], !existing);
  });

  ipcMain.handle('client:remove-pc', (_event, { address }) => {
    const cfg = loadClientConfig();
    const index = cfg.computers.findIndex(pc => pc.address === address);
    if (index >= 0) {
      cfg.computers.splice(index, 1);
      saveClientConfig(cfg);
      reachability.delete(address);
    }
    return computerCards(cfg.computers);
  });

  function cancelPairing() {
    const sock = pairSocket;
    pairSocket = null;
    sock?.destroy();
  }
  ipcMain.handle('client:start-pair', (_event, { address }) => {
    cancelPairing();
    const cfg = loadClientConfig();
    const { host, port } = parseHostPort(address);
    const pin = String(crypto.randomInt(1000, 10000));
    // A fresh secret for each PC: a wrong or hostile machine only learns a secret that opens nothing else.
    const tokenHashHex = crypto.randomBytes(32).toString('hex');
    let certSha256 = '';

    const sock = tls.connect({ host, port, rejectUnauthorized: false }, () => {
      sock.setNoDelay(true);
    });
    pairSocket = sock;
    const finish = (result) => {
      if (pairSocket !== sock) return;
      pairSocket = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('client:pair-Complete', result);
      }
      sock.destroy();
    };

    receiveFrames(sock, (json) => {
      if (pairSocket !== sock) return;
      if (json.type === 'hello') {
        certSha256 = String(json.certSha256 || '').toLowerCase();
        // Only send the secret to the machine that really holds the certificate it reports.
        if (!certSha256 || peerFingerprint(sock) !== certSha256) {
          finish({ paired: false, error: 'This PC did not prove its identity. Pairing stopped.' });
          return;
        }
        const commitment = computePairingCommitment(pin, certSha256, cfg.clientId, tokenHashHex);
        writeProtocolFrame(sock, {
          type: 'pair_request',
          clientId: cfg.clientId,
          clientName: os.hostname(),
          tokenHash: tokenHashHex,
          commitment
        });
      } else if (json.type === 'pair_status') {
        if (json.paired && certSha256) {
          const freshCfg = loadClientConfig();
          const pc = freshCfg.computers.find((c) => c.address.toLowerCase() === String(address).toLowerCase());
          if (pc) {
            pc.paired = true;
            reachability.set(pc.address, true);
            pc.name = json.hostname || pc.name;
            pc.certSha256 = certSha256;
            pc.tokenHashHex = tokenHashHex;
            saveClientConfig(freshCfg);
            finish({ paired: true, computers: computerCards(freshCfg.computers) });
            return;
          }
        }
        finish({ paired: false, error: json.error || 'Pairing could not be completed.' });
      }
    });

    sock.on('error', (err) => finish({ paired: false, error: err.message }));
    sock.once('close', () => finish({ paired: false, error: 'The PC closed the pairing request.' }));

    return { pin };
  });

  ipcMain.handle('client:cancel-pair', cancelPairing);

  connectControlSession = async (address) => {
    const cfg = loadClientConfig();
    const pc = cfg.computers.find(c => c.address === address);
    if (!pc) throw new Error('This PC is no longer saved.');
    const expectedCertSha = String(pc.certSha256 || '').toLowerCase();
    const { host, port } = parseHostPort(address);

    return new Promise((resolve, reject) => {
      let connected = false, disconnectReason;

      const sock = tls.connect({ host, port, rejectUnauthorized: false }, () => {
        sock.setNoDelay(true);
        sock.setKeepAlive(true, 5000);
      });
      sessionSocket = sock;
      sessionAddress = address;
      // A stalled control handshake must not leave Back and future Connect attempts queued forever.
      const deadline = setTimeout(() => sock.destroy(new Error('The PC did not finish connecting.')), 10000);

      receiveFrames(sock, (json, binBuffer) => {
        if (sessionSocket !== sock) return;
        if (json.type === 'hello') {
          const actualFp = peerFingerprint(sock);
          if (!actualFp || (expectedCertSha && expectedCertSha !== actualFp)) {
            throw new Error('Host TLS certificate changed. Remove and re-pair this PC.');
          }

          // PCs paired before per-PC secrets keep the old shared one until they are paired again.
          const proof = computeAuthProof(pc?.tokenHashHex || cfg.tokenHashHex, json.nonce, actualFp);
          writeProtocolFrame(sock, {
            type: 'auth',
            clientId: cfg.clientId,
            clientName: os.hostname(),
            proof,
            // Older Windows hosts would otherwise start sending desktop images.
            stream: false
          });
          return;
        }

        if (json.type === 'auth_error') throw new Error(json.error || 'Authentication failed.');

        if (json.type === 'auth_ok') {
          clearTimeout(deadline);
          if (Array.isArray(json.monitors)) {
            const latest = loadClientConfig();
            const entry = latest.computers.find(c => c.address === pc.address && c.tokenHashHex === pc.tokenHashHex);
            if (entry && JSON.stringify(entry.monitors) !== JSON.stringify(json.monitors)) {
              entry.monitors = json.monitors;
              saveClientConfig(latest);
            }
          }
          connected = true;
          resolve({
            videoAvailable: process.platform === 'darwin' && Boolean(pc.video?.host),
            hostname: json.hostname || host
          });
          // Let this paired PC accept this computer's SSH key. Orbit's administrator service adds it.
          const sshKey = readSshPublicKey();
          if (sshKey) writeProtocolFrame(sock, { type: 'ssh_key', key: sshKey });
          return;
        }

        if (!mainWindow || mainWindow.isDestroyed()) return;

        if (json.type === 'fs_download_result' && json.ok) {
          const outPath = path.join(app.getPath('downloads'), path.basename(json.name || 'downloaded-file'));
          const report = result => {
            if (sessionSocket === sock && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('client:event', result);
          };
          // Never replace an unrelated file already in Downloads.
          fs.promises.writeFile(outPath, binBuffer, { flag: 'wx' }).then(
            () => report({ type: 'download_saved', path: outPath }),
            error => report({ type: 'error', error: error.code === 'EEXIST' ? 'A file with that name already exists in Downloads.' : error.message })
          );
          return;
        }

        mainWindow.webContents.send('client:event', json);
      });

      sock.on('error', error => { disconnectReason = error; });
      sock.on('close', () => {
        clearTimeout(deadline);
        if (!connected) reject(disconnectReason || new Error('PC connection closed before authentication.'));
        if (sessionSocket !== sock) return;
        sessionSocket = null;
        if (videoSession) return;
        sessionAddress = null;
        if (connected && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('client:disconnected', { reason: disconnectReason?.message || 'Connection closed' });
        }
      });
    });
  };

  ipcMain.handle('client:connect', (_event, { address }) => queueVideoOperation(async () => {
    if (updateInstalling) throw new Error('Orbit is installing an update. Reopen after it finishes.');
    updateCheck?.abort();
    await closeRemoteSession();
    const pc = loadClientConfig().computers.find(pc => pc.address === address);
    if (!pc) throw new Error('This PC is no longer saved.');
    if (hasCachedMacVideo(pc)) {
      sessionAddress = address;
      return { hostname: pc.name, videoAvailable: true };
    }
    // The control connection also populates the display cache for Two Mac Spaces.
    return connectControlSession(address);
  }));

  ipcMain.handle('client:disconnect', () => queueVideoOperation(async () => {
    await closeRemoteSession();
    void installPendingUpdate();
    return { ok: true };
  }));

  ipcMain.handle('video:start', (_event, options = {}) => queueVideoOperation(async () => {
    if (!sessionAddress) throw new Error('Connect to the PC first.');
    // Repeated clicks on Open must never stop a player that is already streaming.
    if (process.platform !== 'darwin') throw new Error('Open Moonlight separately for video on this computer.');
    if (videoSession?.child || (videoSession instanceof SpaceSession && !videoSession.closed)) {
      return videoSession.launchInfo;
    }
    if (videoSession) { const old = videoSession; videoSession = null; await old.stop(); }
    const cfg = loadClientConfig();
    const pc = cfg.computers.find(pc => pc.address === sessionAddress);
    if (!pc) throw new Error('This PC is no longer saved.');
    // An explicit single-window launch can use Moonlight's own pairing. It
    // never creates an Orbit video identity or copies credentials between apps.
    const video = pc.video?.host ? pc.video : null;
    if (!video && !(options.singleWindow && pc.paired)) {
      throw new Error('Pair this PC in Moonlight before opening its desktop.');
    }
    const profile = macProfile(video || { host: parseHostPort(pc.address).host }, cfg.macStream, cfg.qualityMode);
    let current;
    if (profile.windowMode === 'spaces' && !options.singleWindow) {
      const identityPath = path.join(app.getPath('userData'), 'video-identity.json');
      if (!fs.existsSync(identityPath) || !profile.serverCertificate || !profile.appId) {
        throw new Error('Two Mac Spaces needs Orbit’s saved GPU pairing on this Mac. Open Moonlight instead to use your existing Moonlight pairing.');
      }
      const helper = path.join(app.isPackaged ? process.resourcesPath : path.join(getRepoOrResourceRoot(), 'dist'), 'video-engine', 'orbit-video-bridge');
      const transport = new VideoSession({ helper, identityPath, profile });
      current = new SpaceSession({ BrowserWindow, transport, monitors: pc.monitors });
      current.once('stopped', () => {
        setStreamShortcuts(false);
        if (videoSession === current && mainWindow && !mainWindow.isDestroyed()) releaseStream();
      });
    } else {
      current = new NativeVideoSession({
        executable:'/Applications/Moonlight.app/Contents/MacOS/Moonlight', profile
      });
    }
    videoSession = current;
    current.on('status', status => {
      if (videoSession === current && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('video:status', status);
    });
    try {
      const info = await current.start();
      if (!current.closed && current instanceof SpaceSession) current.installMenu(Menu, releaseStream, closeStream);
      if (!current.closed) setStreamShortcuts(true);
      current.child?.once('close', () => setStreamShortcuts(false));
      return info;
    }
    catch (error) { await current.stop(); if(videoSession === current) videoSession = null; throw error; }
  }));
  ipcMain.handle('client:ensure-control', ensureControlSession);
  ipcMain.on('space:command', (event, action, epoch, data) => {
    if (videoSession instanceof SpaceSession) videoSession.handle(event.sender, action, epoch, data);
  });
  ipcMain.handle('video:focus', async (_event, index) => {
    if (videoSession instanceof SpaceSession && !videoSession.closed) {
      return { running: true, focused: videoSession.focus(index) };
    }
    if (!videoSession?.child) return { running:false };
    const pid = videoSession.child.pid;
    const helper = path.join(app.isPackaged ? process.resourcesPath : path.join(getRepoOrResourceRoot(),'dist'), 'video-engine', 'orbit-focus-player');
    // A failed focus must not restart a working stream; the check above already catches a closed player.
    return new Promise(resolve => execFile(helper, [String(pid)], { timeout: 2500 }, error =>
      resolve({ running: true, focused: !error })));
  });
  // Only the focused Space or the Moonlight app handles desktop input.
  const controlCommands = new Set([
    'sas', 'exec_cmd', 'fs_list', 'fs_download', 'proc_list',
    'proc_kill', 'sys_power'
  ]);
  ipcMain.on('client:send', async (_event, payload) => {
    if (!controlCommands.has(payload?.type) || !sessionAddress) return;
    const address = sessionAddress;
    try {
      await ensureControlSession();
      if (address === sessionAddress) writeProtocolFrame(sessionSocket, payload);
    } catch (error) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('client:event', { type: 'error', error: error.message });
      }
    }
  });

  ipcMain.handle('client:sync-clipboard-to-pc', async () => {
    const address = sessionAddress;
    await ensureControlSession();
    const text = clipboard.readText();
    if (!text || sessionAddress !== address || !sessionSocket || sessionSocket.destroyed) return { ok: false };
    writeProtocolFrame(sessionSocket, { type: 'clipboard_set', text });
    return { ok: true };
  });

  ipcMain.handle('client:upload-file-dialog', async (_event, { remoteDir }) => {
    const sock = sessionSocket;
    if (!sock || sock.destroyed || !remoteDir) return { ok: false };
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Select File to Upload to Windows PC',
      properties: ['openFile']
    });
    if (result.canceled || !result.filePaths.length) return { ok: false };

    const localFile = result.filePaths[0];
    if ((await fs.promises.stat(localFile)).size > MAX_BINARY_BYTES) {
      throw new Error(`The PC accepts uploads up to ${MAX_BINARY_BYTES / 1024 / 1024} MiB.`);
    }
    const bytes = await fs.promises.readFile(localFile);
    if (sock !== sessionSocket || sock.destroyed) return { ok: false };
    const sep = remoteDir.endsWith('\\') ? '' : '\\';
    const destPath = `${remoteDir}${sep}${path.basename(localFile)}`;
    writeProtocolFrame(sock, { type: 'fs_upload', path: destPath }, bytes);
    return { ok: true, name: path.basename(localFile) };
  });

  ipcMain.handle('app:copy-text', (_event, { text }) => {
    clipboard.writeText(String(text || ''));
    return { ok: true };
  });

  ipcMain.handle('app:check-updates', async () => {
    return await checkForUpdates(true);
  });

  ipcMain.handle('window:minimize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
  });

  ipcMain.handle('window:maximize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
    }
  });

  ipcMain.handle('window:close', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  });
}

// ============================================================================
// Updates: full builds that CI publishes as GitHub releases
// ============================================================================
const updater = require('./updater');
// Written by CI. A packaged build without it predates this updater, so it counts as build 0 and updates.
const BUILD = (() => { try { return require('./build-info.json'); } catch { return { run: 0, commit: 'unknown' }; } })();
let updateCheck = null;
let updateInstalling = false;
let pendingUpdate = null;

function sendUpdateEvent(evt) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:update-event', evt);
}

function inRemoteSession() {
  return Boolean(sessionAddress || videoSession || (sessionSocket && !sessionSocket.destroyed));
}

async function checkForUpdates(manual) {
  if (!app.isPackaged) return { message: manual ? 'Updates are off when Orbit runs from source.' : '' };
  if (pendingUpdate) {
    const run = pendingUpdate.run;
    void installPendingUpdate();
    return { commit: BUILD.commit, message: `Build ${run} is ready and installs when you disconnect.` };
  }
  if (inRemoteSession()) return { message: manual ? 'Disconnect before checking for updates.' : '' };
  if (updateCheck) return { commit: BUILD.commit, message: manual ? 'Already checking for updates.' : '' };
  updateCheck = new AbortController();
  try {
    const found = await updater.downloadNewerBuild({
      build: BUILD, platform: process.platform, dir: path.join(app.getPath('userData'), 'updates'),
      signal: updateCheck.signal
    });
    if (!found) return { commit: BUILD.commit, message: manual ? `Orbit is up to date (build ${BUILD.run}).` : '' };
    pendingUpdate = found;
    void installPendingUpdate();
    return { commit: BUILD.commit, message: inRemoteSession() ? `Build ${found.run} is ready and installs when you disconnect.` : `Installing build ${found.run}…` };
  } catch (error) {
    return { commit: BUILD.commit, message: manual ? `Couldn't check for updates: ${error.message}` : '' };
  } finally {
    updateCheck = null;
  }
}

// Install only when no remote session is running, so an update never cuts off a stream or a transfer.
async function installPendingUpdate() {
  if (!pendingUpdate || updateInstalling || inRemoteSession()) return;
  updateInstalling = true;
  sendUpdateEvent({ status: 'installing', message: `Installing Orbit build ${pendingUpdate.run}…` });
  try {
    if (process.platform === 'darwin') {
      await updater.installMac(pendingUpdate.file, path.resolve(process.execPath, '../../..'));
      app.relaunch();
    } else if (process.platform === 'win32') {
      updater.installWindows(pendingUpdate.file);
    } else {
      throw new Error('updates are only built for Mac and Windows');
    }
    app.exit(0);
  } catch (error) {
    updateInstalling = false;
    pendingUpdate = null;
    sendUpdateEvent({ status: 'error', message: `Update failed: ${error.message}` });
  }
}

function startUpdateChecks() {
  if (isSmokeTest || !app.isPackaged) return;
  if (process.platform === 'darwin') updater.removeOldBundle(path.resolve(process.execPath, '../../..'));
  setTimeout(() => void checkForUpdates(false), 10000);
  setInterval(() => void checkForUpdates(false), 6 * 60 * 60 * 1000);
}

// ============================================================================
// Window Lifecycle
// ============================================================================
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 680,
    height: 640,
    minWidth: 500,
    minHeight: 480,
    frame: false,
    titleBarStyle: 'hidden',
    // Centre the Mac's window buttons in Orbit's 44 px top bar.
    trafficLightPosition: { x: 14, y: 16 },
    backgroundColor: '#111111',
    title: 'Orbit',
    icon: path.join(__dirname, 'assets', isWindows ? 'icon.ico' : 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // A window in another Space can outlive the manager. Retain the manager's
  // controls while these monitors are open so Return to Mac always works.
  mainWindow.on('close', event => {
    if (videoSession instanceof SpaceSession && !videoSession.closed) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  const loaded = mainWindow.loadFile(path.join(__dirname, 'index.html'));
  if (isSmokeTest) {
    // Exercise the real renderer and preload. Loading static HTML alone used to pass.
    const timeout = setTimeout(() => {
      console.error('Manager did not finish loading settings');
      app.exit(1);
    }, 10000);
    loaded.then(() => mainWindow.webContents.executeJavaScript(`
      (async () => {
        while (!document.querySelector('#settingsQualitySegment .seg-btn.active')) {
          await new Promise(resolve => requestAnimationFrame(resolve));
        }
        document.getElementById('checkUpdatesCircleBtn').click();
        if (document.getElementById('settingsPopover').classList.contains('hidden') ||
            !document.querySelector('#streamSize option[value="720p60"]')) throw Error('Missing stream settings');
        if (performance.getEntriesByType('resource').some(r => r.name.startsWith('http'))) {
          throw Error('Manager loading depends on a web resource');
        }
        return Math.round(performance.now());
      })()
    `)).then(elapsed => {
      clearTimeout(timeout);
      console.log(`PASS: Manager opened Settings with local assets in ${elapsed} ms from page navigation.`);
      app.exit(0);
    }).catch(error => {
      console.error(error);
      app.exit(1);
    });
  }
}

app.whenReady().then(async () => {
  registerIpcHandlers();
  createWindow();
  if (isWindows && !isSmokeTest) {
    startingHost = startLocalWindowsEngineIfNeeded()
      .catch(error => console.warn('Host startup failed:', error.message))
      .finally(() => { startingHost = null; });
  }
  startUpdateChecks();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else if (videoSession instanceof SpaceSession && mainWindow && !mainWindow.isVisible()) releaseStream();
  });
});

app.on('window-all-closed', () => {
  if (!videoSession) void closeRemoteSession();
  if (powerBlockerId !== null && powerSaveBlocker.isStarted(powerBlockerId)) {
    powerSaveBlocker.stop(powerBlockerId);
  }
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', (event) => {
  if ((!sessionSocket || sessionSocket.destroyed) && !videoSession) return;
  event.preventDefault();
  queueVideoOperation(closeRemoteSession).finally(() => app.quit());
});
