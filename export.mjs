#!/usr/bin/env node
/**
 * export.mjs — Pack any slides-remote HTML deck into a single self-contained
 * .html file with remote.js, your Primary/Backup relay URLs, and (optionally)
 * derived persistent-key channel credentials baked in.
 *
 * Copy the exported .html file to any podium computer (no Node.js, no zip, no
 * Tailscale needed): it tries PRIMARY_RELAY first and automatically fails over
 * to BACKUP_RELAY (Cloudflare Worker) if your Tailnet machine is unreachable.
 * When PRESENTER_KEY is set in .env, only the derived channel credentials are
 * embedded (never the raw key) so your saved Slides Remote web app connects
 * automatically without scanning a QR code.
 *
 * Usage:
 *   node export.mjs                          # exports all ./decks/*.html into ./dist/
 *   node export.mjs decks/my-talk.html       # exports one deck into ./dist/
 *   node export.mjs decks/my-talk.html -o ~/Desktop/talk.html
 *   node export.mjs decks/my-talk.html --public   # omit persistent key (safe to share with audience)
 *   node export.mjs --setup-link             # print one-time phone app setup URL from .env
 *   node export.mjs --gen-key                # generate a new random PRESENTER_KEY
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveKeyCredentials } from './pwa.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DECKS_DIR = path.join(__dirname, 'decks');
const DIST_DIR = path.join(__dirname, 'dist');
const REMOTE_JS = path.join(__dirname, 'remote.js');
const REMOTE_TAG_RE = /<script\b[^>]*\bsrc=["'](?:\.?\/)?remote\.js["'][^>]*>\s*<\/script>/i;
const INLINED_REMOTE_RE = /<script\b[^>]*>\s*(?:window\.SLIDE_REMOTE_DEFAULTS\s*=\s*[^\n]*;\s*)?\/\*\*\s*\n\s*\*\s*remote\.js\b[\s\S]*?global\.SlideRemote\s*=\s*\{[\s\S]*?\}\s*;\s*\}\)\(window\);\s*<\/script>/;

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

function printHelp() {
  console.log(`Usage:
  node export.mjs                         Export all ./decks/*.html into ./dist/*.standalone.html
  node export.mjs <deck.html> [options]   Export a single HTML deck
  node export.mjs --setup-link            Print one-time setup URL for your saved phone app
  node export.mjs --gen-key               Generate a new random PRESENTER_KEY

Options:
  -o, --out <path>       Output file path (default: ./dist/<name>.standalone.html)
  --primary <url>        Override PRIMARY_RELAY from .env
  --backup <url>         Override BACKUP_RELAY from .env
  --key <secret>         Override PRESENTER_KEY from .env
  --public, --no-key     Omit persistent presenter key (for sharing with audiences)
  -h, --help             Show this help`);
}

function parseArgs(argv) {
  const opts = {
    deck: null,
    out: null,
    primary: null,
    backup: null,
    key: null,
    noKey: false,
    setupLink: false,
    genKey: false,
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') { opts.help = true; }
    else if (a === '-o' || a === '--out') { opts.out = argv[++i] || ''; }
    else if (a === '--primary') { opts.primary = argv[++i] || ''; }
    else if (a === '--backup') { opts.backup = argv[++i] || ''; }
    else if (a === '--key') { opts.key = argv[++i] || ''; }
    else if (a === '--public' || a === '--no-key') { opts.noKey = true; }
    else if (a === '--setup-link') { opts.setupLink = true; }
    else if (a === '--gen-key') { opts.genKey = true; }
    else if (a.startsWith('-')) {
      console.error(`Unknown option: ${a}`);
      process.exit(1);
    } else if (!opts.deck) {
      opts.deck = a;
    } else {
      console.error(`Unexpected argument: ${a}`);
      process.exit(1);
    }
  }
  return opts;
}

function exportDeck(deckPath, outPath, remoteJsSrc, primaryRelay, backupRelay, persistentCreds) {
  const html = fs.readFileSync(deckPath, 'utf8');
  const hasExternalTag = REMOTE_TAG_RE.test(html);
  const hasInlinedBlock = !hasExternalTag && INLINED_REMOTE_RE.test(html);
  if (!hasExternalTag && !hasInlinedBlock) {
    throw new Error(`No <script src="/remote.js"></script> tag or inlined remote.js block found in ${deckPath}`);
  }

  const defaults = {};
  if (primaryRelay) defaults.relayBase = primaryRelay;
  if (backupRelay) defaults.backupRelay = backupRelay;
  if (persistentCreds) {
    defaults.room = persistentCreds.room;
    defaults.token = persistentCreds.token;
    defaults.persistent = true;
  }

  const safeDefaults = JSON.stringify(defaults).replace(/</g, '\\u003c');
  const safeRemoteJs = remoteJsSrc.replace(/<\/script/gi, '<\\/script');
  const replacement = `<script>\nwindow.SLIDE_REMOTE_DEFAULTS=${safeDefaults};\n${safeRemoteJs}\n</script>`;

  const outputHtml = hasExternalTag
    ? html.replace(REMOTE_TAG_RE, () => replacement)
    : html.replace(INLINED_REMOTE_RE, () => replacement);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, outputHtml, 'utf8');

  const kb = (Buffer.byteLength(outputHtml, 'utf8') / 1024).toFixed(1);
  console.log(`${hasInlinedBlock ? 'Upgraded' : 'Exported'} ${path.relative(__dirname, outPath)} (${kb} KB)`);
}

loadEnvFile(path.join(__dirname, '.env'));
const args = parseArgs(process.argv.slice(2));
if (args.help) {
  printHelp();
  process.exit(0);
}

if (args.genKey) {
  console.log('srk_' + crypto.randomBytes(24).toString('base64url'));
  process.exit(0);
}

const primaryRelay = (args.primary ?? process.env.PRIMARY_RELAY ?? '').trim().replace(/\/+$/, '');
const backupRelay = (args.backup ?? process.env.BACKUP_RELAY ?? '').trim().replace(/\/+$/, '');
const presenterKey = (args.key ?? process.env.PRESENTER_KEY ?? '').trim();

if (args.setupLink) {
  const creds = deriveKeyCredentials(presenterKey);
  if (!creds) {
    console.error('PRESENTER_KEY is missing or shorter than 8 characters (set it in .env or pass --key).');
    process.exit(1);
  }
  const appBase = backupRelay || primaryRelay;
  if (!appBase) {
    console.error('Set BACKUP_RELAY or PRIMARY_RELAY in .env first.');
    process.exit(1);
  }
  const extra = primaryRelay && primaryRelay !== appBase ? `&r=${encodeURIComponent(primaryRelay)}` : '';
  const setupUrl = `${appBase}/app#k=${encodeURIComponent(presenterKey)}${extra}`;
  console.log(`App URL (Add to Home Screen): ${appBase}/app`);
  console.log(`Private Setup Link (paste once inside the installed app):\n${setupUrl}`);
  process.exit(0);
}

const persistentCreds = args.noKey ? null : deriveKeyCredentials(presenterKey);

if (!primaryRelay && !backupRelay) {
  console.warn('Warning: neither PRIMARY_RELAY nor BACKUP_RELAY is set (check .env or pass --primary / --backup).');
}

const remoteJsSrc = fs.readFileSync(REMOTE_JS, 'utf8');

if (args.deck) {
  const deckPath = path.resolve(process.cwd(), args.deck);
  if (!fs.existsSync(deckPath)) {
    console.error(`Deck not found: ${deckPath}`);
    process.exit(1);
  }
  const baseName = path.basename(deckPath, path.extname(deckPath));
  const outPath = args.out
    ? path.resolve(process.cwd(), args.out)
    : path.join(DIST_DIR, `${baseName}.standalone.html`);
  exportDeck(deckPath, outPath, remoteJsSrc, primaryRelay, backupRelay, persistentCreds);
} else {
  if (args.out) {
    console.error('--out can only be used when exporting a single deck.');
    process.exit(1);
  }
  const files = fs.existsSync(DECKS_DIR)
    ? fs.readdirSync(DECKS_DIR).filter(f => f.endsWith('.html')).sort()
    : [];
  if (files.length === 0) {
    console.error(`No .html decks found in ${DECKS_DIR}`);
    process.exit(1);
  }
  for (const file of files) {
    const baseName = path.basename(file, '.html');
    exportDeck(
      path.join(DECKS_DIR, file),
      path.join(DIST_DIR, `${baseName}.standalone.html`),
      remoteJsSrc,
      primaryRelay,
      backupRelay,
      persistentCreds
    );
  }
}

console.log(
  `Relays baked in: primary=${primaryRelay || '(none)'}, backup=${backupRelay || '(none)'}, ` +
  `persistentKey=${persistentCreds ? `enabled (${persistentCreds.room})` : (args.noKey ? 'disabled (--public)' : 'not set')}`
);
