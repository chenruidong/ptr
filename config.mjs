/**
 * config.mjs — Shared configuration & environment loader for ptr (Phone To Remote / slides-remote).
 *
 * Resolution order (first non-absent wins, preserving explicit process.env values including ''):
 *   1. Existing process.env (PRIMARY_RELAY, BACKUP_RELAY, PRESENTER_KEY, PORT, HOST, DECK, DECKS_DIR, DIST_DIR)
 *   2. Explicit PTR_ENV_FILE / PTR_CONFIG
 *   3. Working-directory ./.env
 *   4. ~/.config/ptr/config.json and ~/.config/ptr/.env  (respecting XDG_CONFIG_HOME)
 *   5. ~/.config/liv/remote.json                         (respecting LIV_REMOTE_CONFIG / XDG_CONFIG_HOME)
 *   6. Repo/install-local <rootDir>/.env                 (legacy checkout compatibility)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VERSION = '0.1.0';

function safeHomedir() {
  if (process.env.HOME) return process.env.HOME;
  try {
    return os.homedir() || '';
  } catch {
    return '';
  }
}

export function expandHome(p) {
  if (!p) return '';
  if (p === '~') return safeHomedir() || p;
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    const home = safeHomedir();
    return home ? path.join(home, p.slice(2)) : p;
  }
  return p;
}

export function xdgConfigHome() {
  if (process.env.XDG_CONFIG_HOME) return expandHome(process.env.XDG_CONFIG_HOME);
  const home = safeHomedir();
  return home ? path.join(home, '.config') : '';
}

export function ptrConfigDir() {
  const base = xdgConfigHome();
  return base ? path.join(base, 'ptr') : '';
}

export function ptrConfigPath() {
  if (process.env.PTR_CONFIG) return expandHome(process.env.PTR_CONFIG);
  const dir = ptrConfigDir();
  return dir ? path.join(dir, 'config.json') : '';
}

export function ptrEnvPath() {
  if (process.env.PTR_ENV_FILE) return expandHome(process.env.PTR_ENV_FILE);
  const dir = ptrConfigDir();
  return dir ? path.join(dir, '.env') : '';
}

export function livConfigPath() {
  if (process.env.LIV_REMOTE_CONFIG) return expandHome(process.env.LIV_REMOTE_CONFIG);
  const base = xdgConfigHome();
  return base ? path.join(base, 'liv', 'remote.json') : '';
}

export function parseEnvFile(envPath) {
  const out = {};
  if (!envPath || !fs.existsSync(envPath)) return out;
  let text = '';
  try {
    text = fs.readFileSync(envPath, 'utf8');
  } catch {
    return out;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

export function readJsonConfig(jsonPath) {
  const out = {};
  if (!jsonPath || !fs.existsSync(jsonPath)) return out;
  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  } catch {
    return out;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return out;

  const primary = String(data.primary_relay || data.primaryRelay || data.relayBase || '').trim();
  const backup = String(data.backup_relay || data.backupRelay || '').trim();
  const key = String(data.presenter_key || data.presenterKey || '').trim();
  if (primary) out.PRIMARY_RELAY = primary;
  if (backup) out.BACKUP_RELAY = backup;
  if (key) out.PRESENTER_KEY = key;
  if (data.port !== undefined && data.port !== null && String(data.port).trim()) {
    out.PORT = String(data.port).trim();
  }
  if (data.host !== undefined && data.host !== null && String(data.host).trim()) {
    out.HOST = String(data.host).trim();
  }
  return out;
}

function applyEntries(entries, envObj) {
  let applied = false;
  for (const [k, v] of Object.entries(entries)) {
    if (!(k in envObj)) {
      envObj[k] = v;
      applied = true;
    }
  }
  return applied;
}

export function loadPtrEnv({
  rootDir = '',
  cwd = process.cwd(),
  env = process.env,
  includeLegacyRepoEnv = true
} = {}) {
  const sources = [];
  const seen = new Set();
  const addSource = (kind, p) => {
    if (!p) return;
    const resolved = path.resolve(p);
    const tag = `${kind}:${resolved}`;
    if (seen.has(tag)) return;
    seen.add(tag);
    if (!fs.existsSync(resolved)) return;
    const entries = kind === 'json' ? readJsonConfig(resolved) : parseEnvFile(resolved);
    if (applyEntries(entries, env)) {
      sources.push(resolved);
    }
  };

  const skipUser = env.PTR_NO_USER_CONFIG === '1';

  // 1. Explicit user-specified env/config files
  if (env.PTR_ENV_FILE) addSource('env', expandHome(env.PTR_ENV_FILE));
  if (env.PTR_CONFIG) addSource('json', expandHome(env.PTR_CONFIG));

  // 2. Working-directory .env
  if (cwd) addSource('env', path.join(cwd, '.env'));

  // 3. XDG user configs (~/.config/ptr/{config.json,.env} then ~/.config/liv/remote.json)
  if (!skipUser) {
    const pJson = ptrConfigPath();
    const pEnv = ptrEnvPath();
    const lJson = livConfigPath();
    if (pJson) addSource('json', pJson);
    if (pEnv) addSource('env', pEnv);
    if (lJson) addSource('json', lJson);
  }

  // 4. Legacy repo-local .env (e.g., ~/code/slides-remote/.env when run from outside repo)
  if (includeLegacyRepoEnv && rootDir) {
    addSource('env', path.join(rootDir, '.env'));
  }

  return { sources };
}

export function writePtrConfig(updates, { configPath = '' } = {}) {
  const target = configPath ? expandHome(configPath) : ptrConfigPath();
  if (!target) {
    throw new Error('Cannot resolve ptr config path (HOME / XDG_CONFIG_HOME not set).');
  }
  let existing = {};
  if (fs.existsSync(target)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    } catch {
      existing = {};
    }
  }

  const merged = { ...existing };
  if (updates.primary_relay !== undefined) {
    const v = String(updates.primary_relay).trim().replace(/\/+$/, '');
    if (v) merged.primary_relay = v;
    else delete merged.primary_relay;
  }
  if (updates.backup_relay !== undefined) {
    const v = String(updates.backup_relay).trim().replace(/\/+$/, '');
    if (v) merged.backup_relay = v;
    else delete merged.backup_relay;
  }
  if (updates.presenter_key !== undefined) {
    const v = String(updates.presenter_key).trim();
    if (v) merged.presenter_key = v;
    else delete merged.presenter_key;
  }

  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // Best-effort permission hardening
  }
  fs.renameSync(tmp, target);
  return { path: target, config: merged };
}
