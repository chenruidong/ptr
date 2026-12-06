#!/usr/bin/env node
/**
 * export.mjs — Pack any slides-remote HTML deck into a single self-contained
 * .html file with remote.js, optional Primary/Backup relay URLs, and optional
 * derived persistent-key channel credentials baked in.
 *
 * For public hosting (GitHub Pages), pass `--public`:
 *   - Strips all relay URLs and presenter credentials (zero Cloudflare contact)
 *   - Upgrades embedded LiveAudience / AUDIENCE_RELAY decks to phone-gated mode
 *   - Verifies no relay URL or secret leaked into the exported HTML
 *
 * Usage:
 *   node export.mjs                                   # exports all ./decks/*.html into ./dist/
 *   node export.mjs decks/my-talk.html                # exports one deck into ./dist/
 *   node export.mjs decks/my-talk.html --public -o index.html   # safe for GitHub Pages
 *   node export.mjs --presenter-bookmark https://you.github.io/talk/
 *   node export.mjs --setup-link                      # print one-time phone app setup URL
 *   node export.mjs --gen-key                         # generate a new random PRESENTER_KEY
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveKeyCredentials, encodeLivePayload } from './pwa.mjs';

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
  node export.mjs                                     Export all ./decks/*.html into ./dist/*.standalone.html
  node export.mjs <deck.html> [options]               Export a single HTML deck
  node export.mjs --presenter-bookmark <public-url>   Print private laptop #live=... bookmark for GitHub Pages
  node export.mjs --setup-link                        Print one-time setup URL for your saved phone app
  node export.mjs --gen-key                           Generate a new random PRESENTER_KEY

Options:
  -o, --out <path>       Output file path (default: ./dist/<name>.standalone.html)
  --primary <url>        Override PRIMARY_RELAY from .env
  --backup <url>         Override BACKUP_RELAY from .env
  --key <secret>         Override PRESENTER_KEY from .env
  --public, --no-key     Public GitHub Pages build: zero auto-connect, no keys/Tailnet, 6-digit Cloudflare podium connect
  --offline-only         With --public: omit claimRelay too (100% zero Worker URL in HTML)
  -h, --help             Show this help`);
}

function parseArgs(argv) {
  const opts = {
    deck: null,
    out: null,
    primary: null,
    backup: null,
    key: null,
    publicMode: false,
    offlineOnly: false,
    presenterBookmark: null,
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
    else if (a === '--public' || a === '--no-key') { opts.publicMode = true; }
    else if (a === '--offline-only' || a === '--no-claim-relay') { opts.offlineOnly = true; }
    else if (a === '--presenter-bookmark') { opts.presenterBookmark = argv[++i] || ''; }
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

/**
 * Upgrade an embedded LiveDeck LiveAudience / AUDIENCE_RELAY script block for
 * public GitHub Pages hosting so it:
 *   1. Contains ZERO hardcoded Cloudflare Worker URLs
 *   2. Never opens a network/WebSocket connection for general public readers
 *   3. Activates, locks, and ends the audience QR only when driven by the
 *      authenticated presenter phone remote via `slides-remote:audience` events.
 */
function upgradeEmbeddedAudienceForPublic(html) {
  let out = html;
  let upgraded = false;

  // 1. Strip hardcoded AUDIENCE_RELAY URL
  if (/const\s+AUDIENCE_RELAY\s*=\s*['"][^'"]*['"]\s*;/.test(out)) {
    out = out.replace(/const\s+AUDIENCE_RELAY\s*=\s*['"][^'"]*['"]\s*;/, "const AUDIENCE_RELAY = '';");
    upgraded = true;
  }

  // 2. Make LiveAudience.createHost support presenter-minted signed sessions
  const hostRoomRe = /function createHost\(\{onChange = \(\) => \{\}\} = \{\}\) \{\s*const room = secret\(8\);\s*const token = secret\(12\);/;
  if (hostRoomRe.test(out)) {
    out = out.replace(
      hostRoomRe,
      `function createHost({onChange = () => {}} = {}) {\n    let room = secret(8);\n    let token = secret(12);\n    let exp = null;\n    let customJoinUrl = '';\n    let joinLocked = false;\n    let sessionActive = false;`
    );
    upgraded = true;
  }

  const hostConnectUrlRe = /url\.search = new URLSearchParams\(\{room, token, role: 'deck'\}\);/;
  if (hostConnectUrlRe.test(out)) {
    out = out.replace(
      hostConnectUrlRe,
      `const wsQuery = {room, token, role: 'deck'};\n      if (exp) wsQuery.e = String(exp);\n      url.search = new URLSearchParams(wsQuery);`
    );
  }

  const hostOnCloseRe = /connected\.onclose = \(\) => \{\s*if \(connected !== socket\) return;\s*socket = null;\s*resetSteering\(\);\s*reconnect\(\);\s*\};/;
  if (hostOnCloseRe.test(out)) {
    out = out.replace(
      hostOnCloseRe,
      `connected.onclose = (ev) => {\n        if (connected !== socket) return;\n        socket = null;\n        resetSteering();\n        if (ev && (ev.code === 4000 || ev.code === 4003)) {\n          sessionActive = false;\n          base = '';\n          customJoinUrl = '';\n          setStatus('local');\n          return;\n        }\n        reconnect();\n      };`
    );
  }

  const hostPresenceRe = /if \(Number\.isInteger\(message\.remotes\) && message\.remotes !== phones\) \{ phones = message\.remotes; onChange\(\); \}/;
  if (hostPresenceRe.test(out)) {
    out = out.replace(
      hostPresenceRe,
      `if (Number.isInteger(message.remotes) && message.remotes !== phones) { phones = message.remotes; try { typeof remote !== 'undefined' && remote?.reportAudiencePhones?.(phones); } catch {} onChange(); }`
    );
  }

  const hostJoinUrlRe = /function joinUrl\(\) \{\s*return status === 'connected' \? base \+ '\/decks\/join\.html#r=' \+ room \+ '&t=' \+ token : '';\s*\}/;
  if (hostJoinUrlRe.test(out)) {
    out = out.replace(
      hostJoinUrlRe,
      `function joinUrl() {\n      if (status !== 'connected' || joinLocked) return '';\n      if (customJoinUrl) return customJoinUrl;\n      return sessionActive ? (base + '/decks/join.html#r=' + room + '&t=' + token) : '';\n    }\n    function setSession(sess) {\n      if (closed) return;\n      if (!sess || !sess.active || !sess.relay || !sess.room || !sess.deckToken) {\n        sessionActive = false;\n        joinLocked = false;\n        customJoinUrl = '';\n        exp = null;\n        disconnect();\n        base = '';\n        setStatus('local');\n        return;\n      }\n      const sameRoom = sessionActive && base === sess.relay && room === sess.room && token === sess.deckToken;\n      joinLocked = Boolean(sess.locked);\n      customJoinUrl = sess.joinUrl || '';\n      if (sameRoom) {\n        onChange();\n        return;\n      }\n      sessionActive = true;\n      room = sess.room;\n      token = sess.deckToken;\n      exp = sess.exp || null;\n      disconnect();\n      base = sess.relay;\n      connect();\n    }\n    function isLocked() { return joinLocked; }`
    );
  }

  const hostReturnRe = /return \{setActivity, setRelay, snapshot, publicState, joinUrl, close, submit\};/;
  if (hostReturnRe.test(out)) {
    out = out.replace(
      hostReturnRe,
      `return {setActivity, setRelay, setSession, isLocked, snapshot, publicState, joinUrl, close, submit};`
    );
  }

  // 3. Gate connectTalkAudience() and paintTalkJoin() on presenter audience sessions
  const connectTalkRe = /async function connectTalkAudience\(\) \{[\s\S]*?\n\}/;
  if (connectTalkRe.test(out) && !out.includes('function applyPresenterAudienceSession(')) {
    out = out.replace(
      connectTalkRe,
      `let presenterAudienceSession = null;\nfunction applyPresenterAudienceSession(sess) {\n  presenterAudienceSession = (sess && sess.active) ? sess : null;\n  if (talkHost?.setSession) {\n    talkHost.setSession(presenterAudienceSession);\n    refreshTalkActivity();\n  }\n}\nwindow.addEventListener('slides-remote:audience', (ev) => applyPresenterAudienceSession(ev.detail));\nasync function connectTalkAudience() {\n  const active = presenterAudienceSession || (typeof remote !== 'undefined' ? remote?.getAudienceSession?.() : null);\n  if (active && active.active) {\n    applyPresenterAudienceSession(active);\n    return;\n  }\n  // Never contact any remote relay in public reader mode unless an explicit local ?audience= override is given.\n  const params = new URLSearchParams(location.search);\n  const explicit = params.get('audience');\n  if (!explicit || checkingJoin || talkEndpoint || !talkActivity) return;\n  checkingJoin = true;\n  clearTimeout(retryJoin);\n  try {\n    const relay = new URL(explicit);\n    if (!['http:', 'https:'].includes(relay.protocol)) throw new Error('Invalid relay origin');\n    const res = await fetch(new URL('/decks/join.html', relay), {\n      cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(6000)\n    });\n    if (!res.ok || !(await res.text()).includes('id="participant-ui"')) throw new Error('Audience page unavailable');\n    joinError = false;\n    talkEndpoint = relay.origin;\n    talkHost.setRelay(talkEndpoint);\n  } catch {\n    joinError = true;\n  } finally {\n    checkingJoin = false;\n    paintTalkJoin();\n  }\n}`
    );
  }

  const paintDisplayRe = /const display = \[link, status, activity\?\.kind, joinError, talkActivity\]\.join\('\|'\);/;
  if (paintDisplayRe.test(out)) {
    out = out.replace(
      paintDisplayRe,
      `const display = [link, status, activity?.kind, joinError, talkActivity, Boolean(talkHost?.isLocked?.())].join('|');`
    );
  }

  const paintMsgRe = /let title = 'Join the audience';\s*let message = 'Connecting to the audience room…';/;
  if (paintMsgRe.test(out)) {
    out = out.replace(
      paintMsgRe,
      `const locked = Boolean(talkHost?.isLocked?.());\n  let title = locked ? 'Joining closed' : 'Live audience activity';\n  let message = locked ? 'Connected phones stay active on this slide.' : (status === 'connecting' ? 'Connecting to the audience room…' : 'QR opens when the presenter starts the audience session.');`
    );
  }

  const hostCreateRe = /talkHost = LiveAudience\.createHost\(\{ onChange: audienceChanged \}\);/;
  if (hostCreateRe.test(out) && !out.includes('const _initAud = presenterAudienceSession')) {
    out = out.replace(
      hostCreateRe,
      `talkHost = LiveAudience.createHost({ onChange: audienceChanged });\nconst _initAud = presenterAudienceSession || (typeof remote !== 'undefined' ? remote?.getAudienceSession?.() : null);\nif (_initAud && _initAud.active) applyPresenterAudienceSession(_initAud);`
    );
  }

  return { html: out, upgraded };
}

function assertNoPublicLeaks(html, { primaryRelay, backupRelay, presenterKey, allowedClaimRelay }) {
  const leaks = [];
  const derived = deriveKeyCredentials(presenterKey);
  if (presenterKey && html.includes(presenterKey)) leaks.push('PRESENTER_KEY');
  if (derived?.room && html.includes(derived.room)) leaks.push(`derived room (${derived.room})`);
  if (derived?.token && html.includes(derived.token)) leaks.push('derived token');
  if (primaryRelay && html.includes(primaryRelay)) leaks.push(`PRIMARY_RELAY (${primaryRelay})`);

  // Verify no Worker URL appears anywhere outside SLIDE_REMOTE_DEFAULTS.claimRelay
  const htmlWithoutDefaults = html.replace(/window\.SLIDE_REMOTE_DEFAULTS\s*=\s*[^\n]*;/, '');
  if (backupRelay && htmlWithoutDefaults.includes(backupRelay)) {
    leaks.push(`BACKUP_RELAY outside claimRelay (${backupRelay})`);
  }
  const workerMatches = htmlWithoutDefaults.match(/https?:\/\/[a-z0-9.-]+\.workers\.dev/gi) || [];
  const realWorkers = workerMatches.filter(u => !/slides-remote\.you\.workers\.dev/i.test(u));
  if (realWorkers.length > 0) {
    leaks.push(`Cloudflare Worker URL (${Array.from(new Set(realWorkers)).join(', ')})`);
  }
  if (!allowedClaimRelay && backupRelay && html.includes(backupRelay)) {
    leaks.push(`BACKUP_RELAY (${backupRelay})`);
  }
  return leaks;
}

function exportDeck(deckPath, outPath, remoteJsSrc, primaryRelay, backupRelay, persistentCreds, { publicMode, offlineOnly, presenterKey }) {
  let html = fs.readFileSync(deckPath, 'utf8');
  const hasExternalTag = REMOTE_TAG_RE.test(html);
  const hasInlinedBlock = !hasExternalTag && INLINED_REMOTE_RE.test(html);
  if (!hasExternalTag && !hasInlinedBlock) {
    throw new Error(`No <script src="/remote.js"></script> tag or inlined remote.js block found in ${deckPath}`);
  }

  const defaults = {};
  const allowedClaimRelay = (publicMode && !offlineOnly && backupRelay) ? backupRelay : '';
  if (publicMode) {
    defaults.publicMode = true;
    if (allowedClaimRelay) defaults.claimRelay = allowedClaimRelay;
  } else {
    if (primaryRelay) defaults.relayBase = primaryRelay;
    if (backupRelay) defaults.backupRelay = backupRelay;
    if (persistentCreds) {
      defaults.room = persistentCreds.room;
      defaults.token = persistentCreds.token;
      defaults.persistent = true;
    }
  }

  const safeDefaults = JSON.stringify(defaults).replace(/</g, '\\u003c');
  const safeRemoteJs = remoteJsSrc.replace(/<\/script/gi, '<\\/script');
  const replacement = `<script>\nwindow.SLIDE_REMOTE_DEFAULTS=${safeDefaults};\n${safeRemoteJs}\n</script>`;

  let outputHtml = hasExternalTag
    ? html.replace(REMOTE_TAG_RE, () => replacement)
    : html.replace(INLINED_REMOTE_RE, () => replacement);

  const audRes = upgradeEmbeddedAudienceForPublic(outputHtml);
  outputHtml = audRes.html;
  const audienceUpgraded = audRes.upgraded;

  if (publicMode) {
    const leaks = assertNoPublicLeaks(outputHtml, { primaryRelay, backupRelay, presenterKey, allowedClaimRelay });
    if (leaks.length > 0) {
      throw new Error(`Refusing to write public export — detected private URL/secret leak(s): ${leaks.join('; ')}`);
    }
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, outputHtml, 'utf8');

  const kb = (Buffer.byteLength(outputHtml, 'utf8') / 1024).toFixed(1);
  const note = publicMode
    ? ` [public GitHub Pages safe${allowedClaimRelay ? ', 6-digit Cloudflare claim' : ', offline-only'}${audienceUpgraded ? ', audience phone-gated' : ''}]`
    : (audienceUpgraded ? ' [audience phone-gated]' : '');
  console.log(`${hasInlinedBlock ? 'Upgraded' : 'Exported'} ${path.relative(__dirname, outPath)} (${kb} KB)${note}`);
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

if (args.presenterBookmark !== null) {
  const creds = deriveKeyCredentials(presenterKey);
  if (!creds) {
    console.error('PRESENTER_KEY is missing or shorter than 8 characters (set it in .env or pass --key).');
    process.exit(1);
  }
  const relay = backupRelay || primaryRelay;
  if (!relay) {
    console.error('Set BACKUP_RELAY or PRIMARY_RELAY in .env first.');
    process.exit(1);
  }
  let cleanDeck = '';
  try {
    const u = new URL(args.presenterBookmark.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
    u.hash = '';
    cleanDeck = u.toString();
  } catch {
    console.error('Pass a valid public deck URL, e.g.: node export.mjs --presenter-bookmark https://you.github.io/talk/');
    process.exit(1);
  }
  const payloadObj = { v: 1, r: relay, room: creds.room, t: creds.token, p: 1 };
  if (primaryRelay && primaryRelay !== relay) payloadObj.b = primaryRelay;
  const bookmarkUrl = `${cleanDeck}#live=${encodeLivePayload(payloadObj)}`;
  console.log('Private Laptop Bookmark (keep private — never commit or share publicly):');
  console.log(bookmarkUrl);
  process.exit(0);
}

const persistentCreds = args.publicMode ? null : deriveKeyCredentials(presenterKey);

if (!args.publicMode && !primaryRelay && !backupRelay) {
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
    : path.join(DIST_DIR, `${baseName}.${args.publicMode ? 'public' : 'standalone'}.html`);
  exportDeck(deckPath, outPath, remoteJsSrc, primaryRelay, backupRelay, persistentCreds, {
    publicMode: args.publicMode,
    offlineOnly: args.offlineOnly,
    presenterKey
  });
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
      path.join(DIST_DIR, `${baseName}.${args.publicMode ? 'public' : 'standalone'}.html`),
      remoteJsSrc,
      primaryRelay,
      backupRelay,
      persistentCreds,
      { publicMode: args.publicMode, offlineOnly: args.offlineOnly, presenterKey }
    );
  }
}

if (args.publicMode) {
  console.log(
    args.offlineOnly
      ? 'Public export complete (offline-only): zero relay URLs, zero presenter credentials, audience QR phone-gated.'
      : `Public export complete: zero auto-connect, zero presenter credentials, 6-digit podium claim via ${backupRelay || '(manual)'}, audience QR phone-gated.`
  );
} else {
  console.log(
    `Relays baked in: primary=${primaryRelay || '(none)'}, backup=${backupRelay || '(none)'}, ` +
    `persistentKey=${persistentCreds ? `enabled (${persistentCreds.room})` : 'not set'}`
  );
}
