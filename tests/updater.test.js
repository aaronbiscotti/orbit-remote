const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { downloadNewerBuild, pickTarget, installMac } = require('../electron/updater');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('only a newer build with a safe file name and a real fingerprint is picked', () => {
  const m = { run: 5, mac: { name: 'Orbit-mac-arm64.zip', sha256: 'a'.repeat(64) }, win: { name: 'Orbit-Setup-win-x64.exe', sha256: 'b'.repeat(64) } };
  assert.equal(pickTarget(m, { run: 4 }, 'darwin').name, 'Orbit-mac-arm64.zip');
  assert.equal(pickTarget(m, { run: 4 }, 'win32').name, 'Orbit-Setup-win-x64.exe');
  assert.equal(pickTarget(m, { run: 5 }, 'darwin'), null);
  assert.equal(pickTarget({ ...m, mac: { name: '../evil.zip', sha256: 'a'.repeat(64) } }, { run: 0 }, 'darwin'), null);
  assert.equal(pickTarget(m, { run: 0 }, 'linux'), null);
});

test('the public updater pins downloads to the selected build and keeps the last verified file on failure', async t => {
  const zip = Buffer.from('new app bytes');
  const manifest = { run: 9, mac: { name: 'Orbit-mac-arm64.zip', sha256: sha(zip) } };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push(url);
    assert.equal(opts.headers?.Authorization, undefined);
    if (url.endsWith('/latest/download/update.json')) return Response.json(manifest);
    if (url.endsWith('/download/build-9/Orbit-mac-arm64.zip')) return new Response(zip);
    throw new Error('Unexpected request to ' + url);
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-update-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const options = { build: { run: 3 }, platform: 'darwin', dir };
  const found = await downloadNewerBuild(options);
  assert.equal(found.run, 9);
  assert.equal(fs.readFileSync(found.file, 'utf8'), 'new app bytes');
  assert.equal(await downloadNewerBuild({ ...options, build: { run: 9 } }), null);
  assert.equal(requests.length, 3);
  manifest.mac.sha256 = '0'.repeat(64);
  await assert.rejects(downloadNewerBuild(options), /fingerprint/);
  assert.deepEqual(fs.readdirSync(dir), ['Orbit-mac-arm64.zip']);
  assert.deepEqual(fs.readFileSync(found.file), zip);
});

test('swaps the Mac app bundle in place and keeps the old one aside', { skip: process.platform !== 'darwin' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-swap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const make = (dir, text) => { fs.mkdirSync(path.join(dir, 'Contents', 'MacOS'), { recursive: true }); fs.writeFileSync(path.join(dir, 'Contents', 'MacOS', 'Orbit'), text); };
  const bundle = path.join(root, 'Orbit.app');
  make(bundle, 'old');
  const build = path.join(root, 'build', 'Orbit.app');
  make(build, 'new');
  const zip = path.join(root, 'update.zip');
  execFileSync('ditto', ['-c', '-k', '--keepParent', build, zip]);
  await installMac(zip, bundle);
  assert.equal(fs.readFileSync(path.join(bundle, 'Contents', 'MacOS', 'Orbit'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(`${bundle}.old`, 'Contents', 'MacOS', 'Orbit'), 'utf8'), 'old');
  assert.equal(fs.existsSync(`${bundle}.update`), false);
});
