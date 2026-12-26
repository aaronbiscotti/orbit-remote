// Updates Orbit from full builds that CI publishes as GitHub releases (see .github/workflows/build.yml).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { execFile, spawn } = require('node:child_process');

const RELEASES = 'https://github.com/aaronbiscotti/orbit-remote/releases';

async function download(path, timeout, signal) {
  const deadline = AbortSignal.timeout(timeout);
  const response = await fetch(RELEASES + '/' + path, {
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline
  });
  if (!response.ok) throw new Error('The update request failed (' + response.status + ').');
  return response;
}

// The file for this computer, if the release is newer than the running build.
function pickTarget(manifest, build, platform) {
  if (!Number.isSafeInteger(manifest.run) || manifest.run <= build.run) return null;
  const target = platform === 'darwin' ? manifest.mac : platform === 'win32' ? manifest.win : null;
  return target && /^[\w.-]+$/.test(target.name) && /^[0-9a-f]{64}$/i.test(target.sha256) ? target : null;
}

async function saveWithFingerprint(res, file) {
  const hash = crypto.createHash('sha256');
  const tap = new Transform({ transform(chunk, _enc, done) { hash.update(chunk); done(null, chunk); } });
  await pipeline(Readable.fromWeb(res.body), tap, fs.createWriteStream(file));
  return hash.digest('hex');
}

// Returns { run, file } for a downloaded, verified newer build, or null when this build is current.
async function downloadNewerBuild({ build, platform, dir, signal }) {
  // Pin the asset to the manifest's release even if another build publishes mid-download.
  const manifest = await (await download('latest/download/update.json', 30000, signal)).json();
  const target = pickTarget(manifest, build, platform);
  if (!target) return null;
  const response = await download('download/build-' + manifest.run + '/' + target.name, 600000, signal);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, target.name);
  const partial = file + '.part';
  try {
    const sha = await saveWithFingerprint(response, partial);
    if (sha !== target.sha256.toLowerCase()) throw new Error('the download did not match its fingerprint');
    fs.renameSync(partial, file);
  } finally {
    fs.rmSync(partial, { force: true });
  }
  return { run: manifest.run, file };
}

// Swap the whole app: unpack beside the current one, then two renames on the same disk.
async function installMac(zipFile, bundle) {
  if (!bundle.endsWith('.app')) throw new Error('Orbit is not running from an app bundle');
  const staging = `${bundle}.update`;
  fs.rmSync(staging, { recursive: true, force: true });
  await new Promise((resolve, reject) => execFile('ditto', ['-x', '-k', zipFile, staging], (error) => (error ? reject(error) : resolve())));
  const name = fs.readdirSync(staging).find((n) => n.endsWith('.app'));
  if (!name || !fs.existsSync(path.join(staging, name, 'Contents', 'MacOS'))) throw new Error('the update does not contain the app');
  const old = `${bundle}.old`;
  fs.rmSync(old, { recursive: true, force: true });
  fs.renameSync(bundle, old);
  try {
    fs.renameSync(path.join(staging, name), bundle);
  } catch (error) {
    fs.renameSync(old, bundle);
    throw error;
  }
  fs.rmSync(staging, { recursive: true, force: true });
}

// The replaced app is deleted by the new one, since the old process reads its own files until it exits.
function removeOldBundle(bundle) {
  fs.rm(`${bundle}.old`, { recursive: true, force: true }, () => {});
}

// electron-builder's installer: /S installs silently, --updated --force-run reopens Orbit afterwards.
function installWindows(installer) {
  spawn(installer, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore' }).unref();
}

module.exports = { downloadNewerBuild, pickTarget, installMac, installWindows, removeOldBundle };
