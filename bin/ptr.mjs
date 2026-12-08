#!/usr/bin/env node
/**
 * ptr — Phone To Remote (pronounced "pointer").
 *
 * Unified CLI for the slides-remote relay server, Cloudflare Worker deployment,
 * persistent presenter key setup, GitHub Pages bookmarks, and standalone HTML export.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  VERSION,
  livConfigPath,
  loadPtrEnv,
  ptrConfigPath,
  writePtrConfig
} from '../config.mjs';
import { deriveKeyCredentials } from '../pwa.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const SERVER_SCRIPT = path.join(ROOT_DIR, 'server.mjs');
const EXPORT_SCRIPT = path.join(ROOT_DIR, 'export.mjs');
const REMOTE_JS = path.join(ROOT_DIR, 'remote.js');
const WORKER_DIR = path.join(ROOT_DIR, 'cloudflare-worker');

function printHelp() {
  console.log(`ptr ${VERSION} — Phone To Remote (pronounced "pointer")
Smartphone touch controller, laser pointer & WebSocket relay for HTML slides.

Usage:
  ptr serve [dir|deck.html] [options]    Start the local WebSocket/HTTP relay server
  ptr init [options]                     Save relay URLs & PRESENTER_KEY to ~/.config/ptr/config.json
  ptr key                                Generate a fresh random PRESENTER_KEY (srk_...)
  ptr setup [options]                    Print the iPhone Home Screen App URL & one-time setup link
  ptr bookmark <public-url> [options]    Print a private #live=... laptop bookmark for GitHub Pages
  ptr export [deck.html] [options]       Pack a standalone or --public HTML presentation
  ptr deploy [--secret] [--dry-run]      Deploy the Cloudflare Worker backup relay via wrangler
  ptr status                             Show active config, derived room ID, and installed paths
  ptr path [remote.js|worker|root]       Print installed file/directory path (for liv or scripts)
  ptr --version                          Show version

Serve options:
  -p, --port <port>      Listen port (default: $PORT or 8787)
  -H, --host <host>      Listen host (default: $HOST or 127.0.0.1)
  -d, --decks <dir>      Decks directory (default: ./decks, cwd, or bundled starter)

Init options:
  --primary <url>        Set PRIMARY_RELAY (e.g. Tailscale Funnel URL)
  --backup <url>         Set BACKUP_RELAY (e.g. Cloudflare Workers URL)
  --key <secret>         Set PRESENTER_KEY (or use --generate-key / auto-generated if absent)
  --generate-key         Always generate a new random PRESENTER_KEY
  --config <path>        Override config file path (default: ~/.config/ptr/config.json)
  --show-key             Print the saved PRESENTER_KEY in full`);
}

function runNodeScript(scriptPath, args, extraEnv = {}) {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    stdio: 'inherit',
    env: { ...process.env, PTR_CLI: '1', ...extraEnv }
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      if (!child.killed) child.kill(sig);
    });
  }
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 0);
  });
}

function maskKey(key) {
  if (!key) return '(not set)';
  if (key.length <= 10) return '*'.repeat(key.length);
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

function cmdServe(args) {
  const extraEnv = {};
  let target = null;
  let explicitDecks = null;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') {
      printHelp();
      process.exit(0);
    } else if (a === '-p' || a === '--port') {
      extraEnv.PORT = args[++i] || '';
    } else if (a === '-H' || a === '--host') {
      extraEnv.HOST = args[++i] || '';
    } else if (a === '-d' || a === '--decks') {
      explicitDecks = args[++i] || '';
    } else if (a.startsWith('-')) {
      console.error(`ptr serve: unknown option: ${a}`);
      process.exit(1);
    } else if (!target) {
      target = a;
    } else {
      console.error(`ptr serve: unexpected argument: ${a}`);
      process.exit(1);
    }
  }

  if (explicitDecks) {
    extraEnv.DECKS_DIR = path.resolve(process.cwd(), explicitDecks);
  }

  if (target) {
    const resolved = path.resolve(process.cwd(), target);
    if (!fs.existsSync(resolved)) {
      console.error(`ptr serve: path not found: ${resolved}`);
      process.exit(1);
    }
    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      extraEnv.DECKS_DIR = resolved;
    } else {
      extraEnv.DECK = resolved;
      if (!extraEnv.DECKS_DIR) extraEnv.DECKS_DIR = path.dirname(resolved);
    }
  } else if (!extraEnv.DECKS_DIR && !process.env.DECKS_DIR) {
    const cwdDecks = path.join(process.cwd(), 'decks');
    const cwdHasHtml = (() => {
      try {
        return fs.readdirSync(process.cwd()).some(f => f.endsWith('.html'));
      } catch {
        return false;
      }
    })();
    if (fs.existsSync(cwdDecks) && fs.statSync(cwdDecks).isDirectory()) {
      extraEnv.DECKS_DIR = cwdDecks;
    } else if (cwdHasHtml) {
      extraEnv.DECKS_DIR = process.cwd();
    } else if (fs.existsSync(path.join(ROOT_DIR, 'decks'))) {
      extraEnv.DECKS_DIR = path.join(ROOT_DIR, 'decks');
    } else {
      extraEnv.DECKS_DIR = process.cwd();
    }
  }

  runNodeScript(SERVER_SCRIPT, [], extraEnv);
}

function cmdInit(args) {
  let primary;
  let backup;
  let key;
  let generateKey = false;
  let configPath = '';
  let showKey = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') {
      printHelp();
      process.exit(0);
    } else if (a === '--primary') {
      primary = args[++i] ?? '';
    } else if (a === '--backup') {
      backup = args[++i] ?? '';
    } else if (a === '--key') {
      key = args[++i] ?? '';
    } else if (a === '--generate-key' || a === '--gen-key') {
      generateKey = true;
    } else if (a === '--config') {
      configPath = args[++i] ?? '';
    } else if (a === '--show-key') {
      showKey = true;
    } else {
      console.error(`ptr init: unknown option: ${a}`);
      process.exit(1);
    }
  }

  // Load existing config/env so we know whether a key is already configured
  const probeEnv = { ...process.env };
  if (configPath) probeEnv.PTR_CONFIG = configPath;
  loadPtrEnv({ rootDir: ROOT_DIR, env: probeEnv });

  const updates = {};
  if (primary !== undefined) updates.primary_relay = primary;
  if (backup !== undefined) updates.backup_relay = backup;

  if (generateKey) {
    updates.presenter_key = 'srk_' + crypto.randomBytes(24).toString('base64url');
  } else if (key !== undefined) {
    updates.presenter_key = key;
  } else if (!probeEnv.PRESENTER_KEY) {
    updates.presenter_key = 'srk_' + crypto.randomBytes(24).toString('base64url');
  } else if (probeEnv.PRESENTER_KEY && !fs.existsSync(configPath || ptrConfigPath())) {
    updates.presenter_key = probeEnv.PRESENTER_KEY;
  }

  const saved = writePtrConfig(updates, { configPath });
  const activeKey = saved.config.presenter_key || probeEnv.PRESENTER_KEY || '';
  const creds = deriveKeyCredentials(activeKey);

  console.log(`Saved ptr config: ${saved.path}`);
  console.log(`  primary_relay: ${saved.config.primary_relay || '(not set)'}`);
  console.log(`  backup_relay:  ${saved.config.backup_relay || '(not set)'}`);
  console.log(`  presenter_key: ${showKey ? activeKey : maskKey(activeKey)}`);
  if (creds) {
    console.log(`  channel room:  ${creds.room}`);
  }
  console.log('\nNext steps:');
  console.log('  1. Deploy Cloudflare Worker backup relay:  ptr deploy --secret');
  console.log('  2. Pair your iPhone Home Screen app once:  ptr setup');
  console.log('  3. (Optional) Start local Tailnet relay:   ptr serve');
}

function cmdDeploy(args) {
  let pushSecret = false;
  let dryRun = false;
  const passThrough = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') {
      console.log(`Usage: ptr deploy [--secret] [--dry-run] [-- <wrangler args>]

Deploys the bundled Cloudflare Worker (cloudflare-worker/worker.js + join.html)
using npx wrangler from a temporary writable staging directory.

Options:
  --secret    Upload PRESENTER_KEY from config/.env via 'wrangler secret put PRESENTER_KEY' before deploy
  --dry-run   Validate staging & config without invoking wrangler`);
      process.exit(0);
    } else if (a === '--secret') {
      pushSecret = true;
    } else if (a === '--dry-run') {
      dryRun = true;
    } else if (a === '--') {
      passThrough.push(...args.slice(i + 1));
      break;
    } else {
      passThrough.push(a);
    }
  }

  for (const req of ['worker.js', 'join.html', 'wrangler.toml']) {
    const p = path.join(WORKER_DIR, req);
    if (!fs.existsSync(p)) {
      console.error(`ptr deploy: missing bundled worker file: ${p}`);
      process.exit(1);
    }
  }

  loadPtrEnv({ rootDir: ROOT_DIR });
  const presenterKey = (process.env.PRESENTER_KEY || '').trim();

  if (pushSecret && presenterKey.length < 8) {
    console.error('ptr deploy --secret: PRESENTER_KEY is missing or < 8 chars. Run `ptr init` first.');
    process.exit(1);
  }

  // Stage into a writable temp dir so wrangler can create .wrangler/ even when installed in read-only Cellar
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptr-worker-'));
  try {
    for (const file of ['worker.js', 'join.html', 'wrangler.toml']) {
      fs.copyFileSync(path.join(WORKER_DIR, file), path.join(stageDir, file));
    }
    if (dryRun) {
      console.log(`ptr deploy (dry-run): staged worker files in ${stageDir}`);
      console.log(`  presenter_key: ${maskKey(presenterKey)} (push secret: ${pushSecret ? 'yes' : 'no'})`);
      return;
    }

    const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    if (pushSecret) {
      console.log('Uploading PRESENTER_KEY secret to Cloudflare Worker...');
      const secRes = spawnSync(npxCmd, ['wrangler', 'secret', 'put', 'PRESENTER_KEY'], {
        cwd: stageDir,
        input: presenterKey + '\n',
        stdio: ['pipe', 'inherit', 'inherit'],
        env: process.env
      });
      if (secRes.status !== 0) {
        process.exit(secRes.status ?? 1);
      }
    }

    console.log('Deploying Cloudflare Worker...');
    const depRes = spawnSync(npxCmd, ['wrangler', 'deploy', ...passThrough], {
      cwd: stageDir,
      stdio: 'inherit',
      env: process.env
    });
    process.exit(depRes.status ?? 0);
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

function cmdStatus() {
  const { sources } = loadPtrEnv({ rootDir: ROOT_DIR });
  const primary = (process.env.PRIMARY_RELAY || '').trim().replace(/\/+$/, '');
  const backup = (process.env.BACKUP_RELAY || '').trim().replace(/\/+$/, '');
  const key = (process.env.PRESENTER_KEY || '').trim();
  const creds = deriveKeyCredentials(key);

  console.log(`ptr ${VERSION} (Phone To Remote)`);
  console.log(`  primary_relay: ${primary || '(not set)'}`);
  console.log(`  backup_relay:  ${backup || '(not set)'}`);
  console.log(`  presenter_key: ${maskKey(key)}`);
  console.log(`  channel room:  ${creds ? creds.room : '(none)'}`);
  console.log(`  config paths:  ${ptrConfigPath() || '(unset)'} | ${livConfigPath() || '(unset)'}`);
  console.log(`  loaded from:   ${sources.length ? sources.join(', ') : '(env only / none)'}`);
  console.log(`  remote.js:     ${REMOTE_JS}`);
  console.log(`  worker dir:    ${WORKER_DIR}`);
}

function cmdPath(args) {
  const what = (args[0] || 'remote.js').toLowerCase();
  if (what === 'remote.js' || what === 'remote') {
    console.log(REMOTE_JS);
  } else if (what === 'worker' || what === 'cloudflare-worker') {
    console.log(WORKER_DIR);
  } else if (what === 'root' || what === 'share' || what === 'dir') {
    console.log(ROOT_DIR);
  } else {
    console.error(`ptr path: unknown target "${args[0]}" (use: remote.js, worker, root)`);
    process.exit(1);
  }
}

const argv = process.argv.slice(2);
const cmd = argv[0];
const rest = argv.slice(1);

if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
  printHelp();
  process.exit(0);
}

if (cmd === '-v' || cmd === '--version' || cmd === 'version') {
  console.log(`ptr ${VERSION} (Phone To Remote)`);
  process.exit(0);
}

switch (cmd) {
  case 'serve':
  case 'server':
    cmdServe(rest);
    break;
  case 'init':
  case 'config':
    cmdInit(rest);
    break;
  case 'key':
  case 'gen-key':
    runNodeScript(EXPORT_SCRIPT, ['--gen-key', ...rest]);
    break;
  case 'setup':
  case 'setup-link':
    runNodeScript(EXPORT_SCRIPT, ['--setup-link', ...rest]);
    break;
  case 'bookmark':
  case 'presenter-bookmark':
    if (!rest.length || rest[0] === '-h' || rest[0] === '--help') {
      console.log('Usage: ptr bookmark <public-url> [--primary URL] [--backup URL] [--key KEY]');
      process.exit(rest.length ? 0 : 1);
    }
    runNodeScript(EXPORT_SCRIPT, ['--presenter-bookmark', ...rest]);
    break;
  case 'export':
    runNodeScript(EXPORT_SCRIPT, rest);
    break;
  case 'deploy':
    cmdDeploy(rest);
    break;
  case 'status':
    cmdStatus();
    break;
  case 'path':
    cmdPath(rest);
    break;
  default:
    console.error(`ptr: unknown command "${cmd}". Run \`ptr --help\` for usage.`);
    process.exit(1);
}
