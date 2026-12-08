import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PTR_BIN = path.join(ROOT, 'bin', 'ptr.mjs');

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ptr-cli-test-'));
}

function cleanEnv(tmpHome, extra = {}) {
  return {
    PATH: process.env.PATH || '',
    HOME: tmpHome,
    XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
    ...extra
  };
}

function runPtr(args, { cwd = ROOT, env } = {}) {
  return execFileSync(process.execPath, [PTR_BIN, ...args], {
    cwd,
    env,
    encoding: 'utf8'
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

test('ptr --version, --help, key, and path commands', () => {
  const tmp = mkTmp();
  try {
    const env = cleanEnv(tmp);
    const ver = runPtr(['--version'], { cwd: tmp, env }).trim();
    assert.match(ver, /^ptr \d+\.\d+\.\d+ \(Phone To Remote\)$/);

    const help = runPtr(['--help'], { cwd: tmp, env });
    assert.ok(help.includes('Phone To Remote (pronounced "pointer")'));

    const key = runPtr(['key'], { cwd: tmp, env }).trim();
    assert.ok(key.startsWith('srk_') && key.length >= 24);

    assert.equal(runPtr(['path'], { cwd: tmp, env }).trim(), path.join(ROOT, 'remote.js'));
    assert.equal(runPtr(['path', 'worker'], { cwd: tmp, env }).trim(), path.join(ROOT, 'cloudflare-worker'));
    assert.equal(runPtr(['path', 'root'], { cwd: tmp, env }).trim(), ROOT);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ptr init writes XDG config with 0600 mode and compatible pk_ room derivation', () => {
  const tmp = mkTmp();
  try {
    const env = cleanEnv(tmp);
    const testKey = 'srk_compat_test_key_1234567890';
    const expectedRoom =
      'pk_' + crypto.createHash('sha256').update('slides-remote:room:v1:' + testKey).digest('hex').slice(0, 24);

    const out = runPtr(
      [
        'init',
        '--primary', 'https://mac.tail.ts.net:10000/',
        '--backup', 'https://my-ptr.workers.dev/',
        '--key', testKey
      ],
      { cwd: tmp, env }
    );
    assert.ok(out.includes(expectedRoom));
    assert.ok(!out.includes(testKey), 'raw PRESENTER_KEY should be masked by default');

    const cfgPath = path.join(tmp, '.config', 'ptr', 'config.json');
    assert.ok(fs.existsSync(cfgPath));
    const mode = fs.statSync(cfgPath).mode & 0o777;
    assert.equal(mode, 0o600);

    const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(saved.primary_relay, 'https://mac.tail.ts.net:10000');
    assert.equal(saved.backup_relay, 'https://my-ptr.workers.dev');
    assert.equal(saved.presenter_key, testKey);

    // setup and bookmark work from outside the repo using ~/.config/ptr/config.json
    const setupOut = runPtr(['setup'], { cwd: tmp, env });
    assert.ok(setupOut.includes('https://my-ptr.workers.dev/app'));
    assert.ok(setupOut.includes(encodeURIComponent(testKey)));

    const bmOut = runPtr(['bookmark', 'https://example.github.io/talk/'], { cwd: tmp, env });
    assert.ok(bmOut.includes('https://example.github.io/talk/#live='));

    const statusOut = runPtr(['status'], { cwd: tmp, env });
    assert.ok(statusOut.includes(expectedRoom));
    assert.ok(!statusOut.includes(testKey));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ptr status falls back to ~/.config/liv/remote.json when ptr config is absent', () => {
  const tmp = mkTmp();
  try {
    const env = cleanEnv(tmp);
    const livDir = path.join(tmp, '.config', 'liv');
    fs.mkdirSync(livDir, { recursive: true });
    fs.writeFileSync(
      path.join(livDir, 'remote.json'),
      JSON.stringify({
        backup_relay: 'https://liv-relay.workers.dev',
        presenter_key: 'srk_from_liv_config_12345'
      }),
      'utf8'
    );
    const out = runPtr(['status'], { cwd: tmp, env });
    assert.ok(out.includes('https://liv-relay.workers.dev'));
    assert.ok(out.includes('remote.json'));
    assert.ok(!out.includes('srk_from_liv_config_12345'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ptr export works from an outside directory without writing into install dir', () => {
  const tmp = mkTmp();
  try {
    const env = cleanEnv(tmp, {
      PRIMARY_RELAY: 'https://secret.tail.ts.net:10000',
      BACKUP_RELAY: 'https://claim.workers.dev',
      PRESENTER_KEY: 'srk_export_secret_key_9999'
    });
    const deckPath = path.join(tmp, 'sample.html');
    fs.writeFileSync(
      deckPath,
      '<!doctype html><html><body><div id="stage"></div><script src="/remote.js"></script></body></html>',
      'utf8'
    );

    const outPublic = path.join(tmp, 'public.html');
    runPtr(['export', deckPath, '--public', '-o', outPublic], { cwd: tmp, env });
    const html = fs.readFileSync(outPublic, 'utf8');
    assert.ok(html.includes('"publicMode":true'));
    assert.ok(html.includes('"claimRelay":"https://claim.workers.dev"'));
    assert.ok(!html.includes('srk_export_secret_key_9999'));
    assert.ok(!html.includes('secret.tail.ts.net'));

    // Default output without -o writes under cwd/dist, not ROOT/dist
    runPtr(['export', deckPath], { cwd: tmp, env });
    assert.ok(fs.existsSync(path.join(tmp, 'dist', 'sample.standalone.html')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ptr deploy --dry-run validates worker staging', () => {
  const tmp = mkTmp();
  try {
    const env = cleanEnv(tmp, { PRESENTER_KEY: 'srk_deploy_test_key_12345' });
    const out = runPtr(['deploy', '--secret', '--dry-run'], { cwd: tmp, env });
    assert.ok(out.includes('staged worker files'));
    assert.ok(out.includes('push secret: yes'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ptr serve serves an external decks directory and /remote.js', async () => {
  const tmp = mkTmp();
  const port = await getFreePort();
  const decksDir = path.join(tmp, 'my-decks');
  fs.mkdirSync(decksDir, { recursive: true });
  fs.writeFileSync(path.join(decksDir, 'hello.html'), '<!doctype html><html><body>Hello ptr</body></html>', 'utf8');

  const child = spawn(process.execPath, [PTR_BIN, 'serve', decksDir, '--host', '127.0.0.1', '--port', String(port)], {
    cwd: tmp,
    env: cleanEnv(tmp, { PRESENTER_KEY: 'srk_serve_test_key_123456' }),
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ptr serve did not start in time')), 5000);
      let buf = '';
      child.stdout.on('data', chunk => {
        buf += chunk.toString('utf8');
        if (buf.includes(`http://127.0.0.1:${port}`)) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('exit', code => {
        clearTimeout(timer);
        reject(new Error(`ptr serve exited early with code ${code}`));
      });
    });

    const deckRes = await fetch(`http://127.0.0.1:${port}/decks/hello.html`);
    assert.equal(deckRes.status, 200);
    assert.ok((await deckRes.text()).includes('Hello ptr'));

    const remRes = await fetch(`http://127.0.0.1:${port}/remote.js`);
    assert.equal(remRes.status, 200);
    assert.ok((await remRes.text()).includes('SlideRemote'));
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
