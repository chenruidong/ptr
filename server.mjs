#!/usr/bin/env node
/**
 * slides-remote — Zero-dependency HTTP + RFC-6455 WebSocket relay server.
 *
 * Serves any HTML deck in ./decks/, the drop-in /remote.js client, and a tiny
 * /remote mobile controller page, while relaying slide navigation, touchpad
 * laser pointer coordinates, speaker notes, and custom live-demo controls
 * between any projector browser and your smartphone.
 *
 * Designed to pair with Tailscale Funnel (`tailscale funnel --https=10000 8787`)
 * so the projector computer does NOT need Tailscale or any software installed.
 *
 * Usage:
 *   node server.mjs                          # serves deck index at / and all ./decks/*.html
 *   DECK=decks/starter.html node server.mjs  # serves a specific deck directly at /
 *   PORT=8787 HOST=127.0.0.1 node server.mjs
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ICON_PNG_BYTES,
  deriveKeyCredentials,
  encodeLivePayload,
  renderManifest,
  renderMobileControllerPage,
  renderServiceWorker,
  signAudienceDeckToken,
  signAudienceJoinToken,
  signPodiumDeckToken,
  timingSafeEqualStr,
  verifyApiBearer,
  verifyAudienceToken,
  verifyPodiumToken
} from './pwa.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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
loadEnvFile(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const DECKS_DIR = path.join(__dirname, 'decks');
const REMOTE_JS = path.join(__dirname, 'remote.js');
const DEFAULT_DECK = process.env.DECK ? path.resolve(__dirname, process.env.DECK) : null;
const PRIMARY_RELAY = (process.env.PRIMARY_RELAY || '').trim().replace(/\/+$/, '');
const BACKUP_RELAY = (process.env.BACKUP_RELAY || '').trim().replace(/\/+$/, '');
const PRESENTER_KEY = (process.env.PRESENTER_KEY || '').trim();
const PRESENTER_CREDS = deriveKeyCredentials(PRESENTER_KEY);
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const ROOM_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_AUDIENCE_TTL_SEC = 2 * 60 * 60;
const MAX_AUDIENCE_TTL_SEC = 4 * 60 * 60;
const DEFAULT_PODIUM_TTL_SEC = 4 * 60 * 60;
const MAX_PODIUM_TTL_SEC = 6 * 60 * 60;
const PODIUM_CLAIM_TTL_SEC = 5 * 60;
const MAX_CLAIM_FAILS = 5;
const IP_CLAIM_BAN_MS = 15 * 60 * 1000;
const MAX_GLOBAL_CLAIM_FAILS = 30;
const MAX_TRACKED_CLAIM_IPS = 500;
const MAX_AUDIENCE_SOCKETS = 250;
const MAX_MESSAGE_BYTES = 16384;
const AUDIENCE_RATE_LIMIT_PER_SEC = 35;

/** @type {Map<string, { token: string, decks: Set<any>, remotes: Set<any>, lastState: string | null, lastStates: Map<string, string>, updatedAt: number, kind?: string }>} */
const rooms = new Map();
/** @type {{ active: boolean, relay: string, room: string, deckToken: string, joinToken: string, joinUrl: string, exp: number, locked: boolean } | null} */
let activeAudience = null;
/** @type {Map<string, { opened: boolean, closed: boolean, locked: boolean, exp: number }>} */
const audienceMeta = new Map();
/** @type {Map<string, { exp: number, boundDeckId: string | null, closed: boolean }>} */
const podiumSessions = new Map();
/** @type {Map<string, { podId: string, payload: string, launchUrl: string, exp: number, claimExp: number }>} */
const podiumClaims = new Map();
/** @type {Map<string, { failCount: number, windowStart: number, bannedUntil: number }>} */
const claimLocksByIp = new Map();
let globalClaimFails = 0;

function getClientIp(req) {
  const cf = String(req.headers['cf-connecting-ip'] || '').trim();
  if (cf) return cf.slice(0, 64);
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (xff) return xff.slice(0, 64);
  return String(req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

function randomSixDigits() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function claimPodiumCode(code, { requireLaunchUrl = false, clientIp = 'unknown' } = {}) {
  const nowMs = Date.now();
  const ip = String(clientIp || 'unknown').trim().slice(0, 64) || 'unknown';
  const curLock = claimLocksByIp.get(ip);
  if (curLock && curLock.bannedUntil && nowMs < curLock.bannedUntil) {
    return { status: 429, ok: false, error: 'Too many failed attempts from this IP. Try again later.' };
  }
  const entry = /^\d{6}$/.test(code) ? podiumClaims.get(code) : null;
  const pod = entry ? podiumSessions.get(entry.podId) : null;
  if (!entry || !pod || pod.closed || nowMs >= entry.claimExp * 1000 || nowMs >= entry.exp * 1000) {
    if (entry) podiumClaims.delete(code);
    const prev = (curLock && (!curLock.bannedUntil || nowMs < curLock.bannedUntil) && nowMs - curLock.windowStart < IP_CLAIM_BAN_MS)
      ? curLock
      : { failCount: 0, windowStart: nowMs, bannedUntil: 0 };
    const nextFails = prev.failCount + 1;
    const banned = nextFails >= MAX_CLAIM_FAILS;
    if (claimLocksByIp.size >= MAX_TRACKED_CLAIM_IPS) {
      for (const [k, rec] of claimLocksByIp.entries()) {
        if ((!rec.bannedUntil || nowMs >= rec.bannedUntil) && nowMs - rec.windowStart >= IP_CLAIM_BAN_MS) claimLocksByIp.delete(k);
      }
      while (claimLocksByIp.size >= MAX_TRACKED_CLAIM_IPS) {
        const oldest = claimLocksByIp.keys().next().value;
        if (oldest === undefined) break;
        claimLocksByIp.delete(oldest);
      }
    }
    claimLocksByIp.set(ip, {
      failCount: banned ? 0 : nextFails,
      windowStart: prev.windowStart,
      bannedUntil: banned ? nowMs + IP_CLAIM_BAN_MS : 0
    });
    if (podiumClaims.size > 0) {
      globalClaimFails++;
      if (globalClaimFails >= MAX_GLOBAL_CLAIM_FAILS) {
        podiumClaims.clear();
        globalClaimFails = 0;
      }
    }
    if (banned) {
      return { status: 429, ok: false, error: 'Too many failed attempts from this IP. Try again later.' };
    }
    return { status: 404, ok: false, error: 'Code expired, invalid, or already used.' };
  }
  if (requireLaunchUrl && !entry.launchUrl) {
    return { status: 400, ok: false, noDeckUrl: true, error: 'No deck URL was saved with this code. Open your deck, press R, and enter this 6-digit code there.' };
  }
  podiumClaims.delete(code);
  claimLocksByIp.delete(ip);
  globalClaimFails = 0;
  return { status: 200, ok: true, podId: entry.podId, payload: entry.payload, launchUrl: entry.launchUrl, exp: entry.exp };
}

function clampTtl(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function cleanDeckUrl(raw) {
  if (typeof raw !== 'string') return '';
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    u.hash = '';
    return u.toString();
  } catch {
    return '';
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 65536) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      if (!raw.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function getOrCreateRoom(roomId, token, kind = 'open') {
  const existing = rooms.get(roomId);
  if (existing) {
    if (kind === 'open' && existing.token !== token) return null;
    existing.updatedAt = Date.now();
    return existing;
  }
  const room = {
    token,
    kind,
    decks: new Set(),
    remotes: new Set(),
    lastState: null,
    lastStates: new Map(),
    updatedAt: Date.now()
  };
  rooms.set(roomId, room);
  return room;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms.entries()) {
    if (room.decks.size === 0 && room.remotes.size === 0 && now - room.updatedAt > ROOM_TTL_MS) {
      rooms.delete(id);
    }
  }
}, 15 * 60 * 1000).unref();

/* ============================================================================
   MINIMAL RFC-6455 WEBSOCKET FRAMING
   ============================================================================ */
function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function sendText(client, text) {
  if (client.closed || client.socket.destroyed) return;
  try { client.socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8'))); }
  catch { cleanupClient(client); }
}

function sendControl(client, opcode, payload = Buffer.alloc(0)) {
  if (client.closed || client.socket.destroyed) return;
  try { client.socket.write(encodeFrame(opcode, payload)); }
  catch { cleanupClient(client); }
}

function makeClosePayload(code, reason = '') {
  const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 120);
  const buf = Buffer.allocUnsafe(2 + reasonBuf.length);
  buf.writeUInt16BE(code || 1000, 0);
  reasonBuf.copy(buf, 2);
  return buf;
}

function closeClientWithCode(client, code, reason = '') {
  if (!client || client.closed) return;
  sendControl(client, 0x8, makeClosePayload(code, reason));
  cleanupClient(client);
}

function rejectUpgradeWithClose(socket, wsKey, code, reason = '') {
  const accept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  try { socket.write(encodeFrame(0x8, makeClosePayload(code, reason))); } catch {}
  socket.end();
}

function broadcastAudienceSessionToPresenter(rec) {
  if (!PRESENTER_CREDS) return;
  const pkRoom = rooms.get(PRESENTER_CREDS.room);
  if (!pkRoom) return;
  if (rec && rec.active) {
    const deckMsg = JSON.stringify({ type: 'audience_session', ...rec });
    const remoteMsg = JSON.stringify({
      type: 'audience_session',
      active: true,
      relay: rec.relay,
      room: rec.room,
      joinUrl: rec.joinUrl,
      exp: rec.exp,
      locked: Boolean(rec.locked)
    });
    for (const d of pkRoom.decks) sendText(d, deckMsg);
    for (const r of pkRoom.remotes) sendText(r, remoteMsg);
  } else {
    const offMsg = JSON.stringify({ type: 'audience_session', active: false });
    for (const d of pkRoom.decks) sendText(d, offMsg);
    for (const r of pkRoom.remotes) sendText(r, offMsg);
  }
}

function closeAudienceRoomNow(roomId) {
  const meta = audienceMeta.get(roomId) || { opened: true, closed: true, locked: true, exp: 0 };
  meta.closed = true;
  meta.locked = true;
  audienceMeta.set(roomId, meta);
  const r = rooms.get(roomId);
  if (r) {
    for (const d of Array.from(r.decks)) closeClientWithCode(d, 4000, 'Session ended by presenter');
    for (const rem of Array.from(r.remotes)) closeClientWithCode(rem, 4000, 'Session ended by presenter');
    r.lastState = null;
    r.lastStates.clear();
  }
}

function buildDeckList(room) {
  const byId = new Map();
  for (const d of room.decks) {
    const prev = byId.get(d.deckId);
    if (!prev || d.updatedAt >= prev.updatedAt) {
      byId.set(d.deckId, {
        deckId: d.deckId,
        deckTitle: d.deckTitle || '',
        slideTitle: d.slideTitle || '',
        index: d.index,
        total: d.total,
        connectedAt: d.connectedAt,
        updatedAt: d.updatedAt
      });
    }
  }
  return Array.from(byId.values()).sort((a, b) => (b.updatedAt - a.updatedAt) || (b.connectedAt - a.connectedAt));
}

function notifyPresence(room) {
  const deckList = buildDeckList(room);
  const payload = JSON.stringify({
    type: 'presence',
    decks: deckList.length,
    remotes: room.remotes.size,
    deckList
  });
  for (const d of room.decks) sendText(d, payload);
  for (const r of room.remotes) sendText(r, payload);
}

function cleanupClient(client) {
  if (client.closed) return;
  client.closed = true;
  clearInterval(client.pingTimer);
  const { room, role } = client;
  if (room) {
    if (role === 'deck') {
      room.decks.delete(client);
      const stillPresent = Array.from(room.decks).some(d => d.deckId === client.deckId);
      if (!stillPresent) {
        room.lastStates.delete(client.deckId);
        if (room.decks.size === 0) room.lastState = null;
      }
    } else {
      room.remotes.delete(client);
    }
    room.updatedAt = Date.now();
    notifyPresence(room);
  }
  try { client.socket.destroy(); } catch {}
}

function handleMessage(client, text) {
  const { room, role } = client;
  if (client.closed || !room || text.length > MAX_MESSAGE_BYTES) return;
  if (room.kind === 'audience' && role === 'remote') {
    const now = Date.now();
    if (!client.rateStart || now - client.rateStart >= 1000) {
      client.rateStart = now;
      client.rateCount = 1;
    } else {
      client.rateCount++;
      if (client.rateCount > AUDIENCE_RATE_LIMIT_PER_SEC) return;
    }
  }
  room.updatedAt = Date.now();
  if (text === 'ping') { sendText(client, 'pong'); return; }
  let msg;
  try { msg = JSON.parse(text); } catch { return; }
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'ping') {
    sendText(client, JSON.stringify({ type: 'pong', ts: msg.ts }));
    return;
  }

  if (role === 'deck') {
    const enrichedMsg = (msg && typeof msg === 'object' && !Array.isArray(msg))
      ? { ...msg, deckId: client.deckId, ...(client.deckTitle && !msg.deckTitle ? { deckTitle: client.deckTitle } : {}) }
      : msg;
    if (enrichedMsg && enrichedMsg.type === 'state') {
      if (typeof enrichedMsg.deckTitle === 'string' && enrichedMsg.deckTitle.trim()) {
        client.deckTitle = enrichedMsg.deckTitle.trim().slice(0, 120);
      }
      if (typeof enrichedMsg.title === 'string') client.slideTitle = enrichedMsg.title.slice(0, 120);
      if (Number.isInteger(enrichedMsg.index)) client.index = enrichedMsg.index;
      else if (Number.isInteger(enrichedMsg.id)) client.index = enrichedMsg.id - 1;
      if (Number.isInteger(enrichedMsg.total)) client.total = enrichedMsg.total;
      client.updatedAt = Date.now();
    }
    const outText = JSON.stringify(enrichedMsg);
    if (enrichedMsg && enrichedMsg.type === 'state') {
      room.lastStates.set(client.deckId, outText);
      room.lastState = outText;
    }
    for (const remote of room.remotes) sendText(remote, outText);
  } else {
    const targetDeckId = (typeof msg.targetDeckId === 'string' && msg.targetDeckId.trim()) ? msg.targetDeckId.trim() : null;
    if (msg.type === 'request_state') {
      if (targetDeckId) {
        const cached = room.lastStates.get(targetDeckId);
        if (cached) {
          sendText(client, cached);
          return;
        }
        for (const deck of room.decks) {
          if (deck.deckId === targetDeckId) sendText(deck, JSON.stringify({ type: 'request_state' }));
        }
        return;
      }
      if (room.lastState) {
        sendText(client, room.lastState);
        return;
      }
      for (const deck of room.decks) sendText(deck, text);
      return;
    }
    if (targetDeckId) {
      for (const deck of room.decks) {
        if (deck.deckId === targetDeckId) sendText(deck, text);
      }
    } else {
      for (const deck of room.decks) sendText(deck, text);
    }
  }
}

function attachWebSocket(socket, room, role, meta = {}) {
  const now = Date.now();
  const client = {
    socket, room, role, closed: false, buffer: Buffer.alloc(0),
    fragOpcode: null, fragChunks: [], alive: true, pingTimer: null,
    deckId: role === 'deck' ? (meta.deckId || ('d_' + crypto.randomBytes(4).toString('hex'))) : null,
    deckTitle: role === 'deck' ? (meta.deckTitle || '') : '',
    podId: meta.podId || null,
    slideTitle: '',
    index: null,
    total: null,
    connectedAt: now,
    updatedAt: now
  };

  if (role === 'deck') {
    room.decks.add(client);
    for (const previous of room.decks) {
      if (previous !== client && previous.deckId === client.deckId && previous.podId === client.podId) {
        closeClientWithCode(previous, 4001, 'Connection replaced');
      }
    }
  } else {
    room.remotes.add(client);
  }

  notifyPresence(room);
  if (room.kind === 'presenter' && activeAudience && activeAudience.active) {
    if (activeAudience.exp && Date.now() >= activeAudience.exp * 1000) {
      activeAudience = null;
    } else {
      const payload = role === 'deck'
        ? { type: 'audience_session', ...activeAudience }
        : {
            type: 'audience_session',
            active: true,
            relay: activeAudience.relay,
            room: activeAudience.room,
            joinUrl: activeAudience.joinUrl,
            exp: activeAudience.exp,
            locked: Boolean(activeAudience.locked)
          };
      sendText(client, JSON.stringify(payload));
    }
  }
  if (role === 'remote') {
    const deckList = buildDeckList(room);
    const freshest = deckList[0];
    const freshestState = freshest ? (room.lastStates.get(freshest.deckId) || room.lastState) : room.lastState;
    if (freshestState) {
      sendText(client, freshestState);
    } else if (room.decks.size > 0) {
      for (const d of room.decks) sendText(d, JSON.stringify({ type: 'request_state' }));
    }
  }

  client.pingTimer = setInterval(() => {
    if (!client.alive) { cleanupClient(client); return; }
    client.alive = false;
    sendControl(client, 0x9);
  }, 25000);

  socket.on('data', (chunk) => {
    client.alive = true;
    client.buffer = Buffer.concat([client.buffer, chunk]);

    while (client.buffer.length >= 2) {
      const b0 = client.buffer[0], b1 = client.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (client.buffer.length < 4) return;
        payloadLen = client.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (client.buffer.length < 10) return;
        payloadLen = Number(client.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (payloadLen > 1024 * 1024) { cleanupClient(client); return; }

      const maskLen = masked ? 4 : 0;
      if (client.buffer.length < offset + maskLen + payloadLen) return;

      const maskKey = masked ? client.buffer.subarray(offset, offset + 4) : null;
      offset += maskLen;

      const payload = Buffer.from(client.buffer.subarray(offset, offset + payloadLen));
      client.buffer = client.buffer.subarray(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }

      if (opcode === 0x8) {
        sendControl(client, 0x8);
        cleanupClient(client);
        return;
      } else if (opcode === 0x9) {
        sendControl(client, 0xA, payload);
      } else if (opcode === 0xA) {
        client.alive = true;
      } else if (opcode === 0x1 || opcode === 0x0) {
        if (opcode === 0x1) { client.fragOpcode = 0x1; client.fragChunks = [payload]; }
        else if (client.fragOpcode === 0x1) client.fragChunks.push(payload);
        if (fin && client.fragOpcode === 0x1) {
          const full = Buffer.concat(client.fragChunks).toString('utf8');
          client.fragOpcode = null;
          client.fragChunks = [];
          handleMessage(client, full);
        }
      }
    }
  });

  socket.on('error', () => cleanupClient(client));
  socket.on('close', () => cleanupClient(client));
  socket.on('end', () => cleanupClient(client));
}

/* ============================================================================
   STATIC & GENERATED HTML PAGES
   ============================================================================ */
async function renderRemoteShell() {
  return renderMobileControllerPage({
    inlineRemoteJs: await fs.promises.readFile(REMOTE_JS, 'utf8').catch(() => null),
    defaultRelays: BACKUP_RELAY ? [BACKUP_RELAY] : [],
    relayLabel: 'Tailnet'
  });
}

function listDecks() {
  if (!fs.existsSync(DECKS_DIR)) return [];
  return fs.readdirSync(DECKS_DIR)
    .filter(f => f.endsWith('.html'))
    .sort();
}

function renderIndexPage() {
  const decks = listDecks();
  const items = decks.map(file => {
    const label = file.replace(/\.html$/i, '').replace(/[-_]+/g, ' ');
    return `<a class="card" href="/decks/${encodeURIComponent(file)}">
      <div class="name">${label}</div>
      <div class="path">/decks/${file}</div>
    </a>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>slides-remote — Decks</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8f7f4; color: #14213d; margin: 0; padding: 48px 20px; }
    .wrap { max-width: 720px; margin: 0 auto; }
    h1 { font-size: 30px; letter-spacing: -0.025em; margin: 0 0 8px; }
    p { color: #4a5568; margin: 0 0 28px; line-height: 1.5; }
    .grid { display: grid; gap: 14px; }
    .card { display: block; text-decoration: none; color: inherit; background: #fff; border: 1.5px solid #d9d2c7; border-radius: 12px; padding: 18px 20px; transition: border-color .15s, transform .15s; }
    .card:hover { border-color: #1d5ca8; transform: translateY(-1px); }
    .name { font-weight: 700; font-size: 18px; text-transform: capitalize; margin-bottom: 4px; }
    .path { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12px; color: #5b6472; }
    .tip { margin-top: 28px; padding: 14px 16px; background: #fdfbf6; border: 1px solid #d9d2c7; border-radius: 10px; font-size: 13px; color: #4a5568; }
    code { font-family: ui-monospace, Menlo, Consolas, monospace; background: #ece8e1; padding: 2px 5px; border-radius: 4px; color: #14213d; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>slides-remote</h1>
    <p>Pick a deck below, then press <code>R</code> to pair your phone as a touch controller &amp; laser pointer.</p>
    <div class="grid">${items || '<p>No HTML decks found in <code>./decks/</code> yet.</p>'}</div>
    <div class="tip">Drop any new <code>.html</code> presentation into <code>decks/</code> and refresh — no server restart needed.</div>
  </div>
</body>
</html>`;
}

function sendFile(res, filePath, contentType) {
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
    res.end(content);
  });
}

/* ============================================================================
   HTTP SERVER
   ============================================================================ */
const server = http.createServer(async (req, res) => {
  const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  const url = new URL(req.url || '/', `${proto}://${req.headers.host || 'localhost'}`);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, activeRooms: rooms.size, decks: listDecks(), authRequired: Boolean(PRESENTER_CREDS) }));
    return;
  }

  if (url.pathname === '/j') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Allow': 'GET, HEAD' });
      res.end();
      return;
    }
    sendFile(res, path.join(__dirname, 'cloudflare-worker/join.html'), 'text/html; charset=utf-8');
    return;
  }

  if (url.pathname.startsWith('/api/session/')) {
    if (!PRESENTER_CREDS) {
      sendJson(res, 503, { ok: false, error: 'PRESENTER_KEY not configured' });
      return;
    }
    if (!verifyApiBearer(PRESENTER_KEY, req.headers.authorization || '')) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      return;
    }
    let body = {};
    if (req.method === 'POST') {
      try { body = await readJsonBody(req); } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
        return;
      }
    }
    const baseOrigin = PRIMARY_RELAY || url.origin;

    if (url.pathname === '/api/session/status') {
      if (activeAudience && activeAudience.exp && Date.now() >= activeAudience.exp * 1000) {
        closeAudienceRoomNow(activeAudience.room);
        activeAudience = null;
      }
      let audOut = null;
      if (activeAudience && activeAudience.active) {
        const audRoom = rooms.get(activeAudience.room);
        const meta = audienceMeta.get(activeAudience.room);
        if (!meta || meta.closed) {
          activeAudience = null;
        } else {
          audOut = {
            active: true,
            relay: activeAudience.relay,
            room: activeAudience.room,
            joinUrl: activeAudience.joinUrl,
            exp: activeAudience.exp,
            locked: Boolean(meta.locked),
            phones: audRoom ? audRoom.remotes.size : 0
          };
        }
      }
      const pkRoom = rooms.get(PRESENTER_CREDS.room);
      const livePods = new Set();
      if (pkRoom) for (const d of pkRoom.decks) if (d.podId) livePods.add(d.podId);
      const podiums = [];
      for (const [podId, info] of podiumSessions.entries()) {
        if (info.closed || Date.now() >= info.exp * 1000) {
          podiumSessions.delete(podId);
          continue;
        }
        podiums.push({ podId, exp: info.exp, bound: Boolean(info.boundDeckId), connected: livePods.has(podId) });
      }
      sendJson(res, 200, { ok: true, audience: audOut, podiums });
      return;
    }

    if (url.pathname === '/api/session/start-audience' && req.method === 'POST') {
      if (activeAudience?.active && activeAudience.room) {
        closeAudienceRoomNow(activeAudience.room);
      }
      const ttlSec = clampTtl(body.ttlSec, DEFAULT_AUDIENCE_TTL_SEC, 300, MAX_AUDIENCE_TTL_SEC);
      const exp = Math.floor(Date.now() / 1000) + ttlSec;
      const audRoom = 'aud_' + crypto.randomBytes(6).toString('hex');
      const joinToken = signAudienceJoinToken(PRESENTER_KEY, audRoom, exp);
      const deckToken = signAudienceDeckToken(PRESENTER_KEY, audRoom, exp);
      const joinUrl = `${baseOrigin}/j#r=${audRoom}&t=${joinToken}&e=${exp}`;
      audienceMeta.set(audRoom, { opened: true, closed: false, locked: false, exp });
      activeAudience = { active: true, relay: baseOrigin, room: audRoom, deckToken, joinToken, joinUrl, exp, locked: false };
      broadcastAudienceSessionToPresenter(activeAudience);
      sendJson(res, 200, {
        ok: true,
        audience: { active: true, relay: baseOrigin, room: audRoom, joinUrl, exp, locked: false, phones: 0 }
      });
      return;
    }

    if (url.pathname === '/api/session/lock-audience' && req.method === 'POST') {
      if (!activeAudience || !activeAudience.active) {
        sendJson(res, 404, { ok: false, error: 'No active audience session' });
        return;
      }
      const meta = audienceMeta.get(activeAudience.room);
      if (!meta || meta.closed || Date.now() >= meta.exp * 1000) {
        sendJson(res, 409, { ok: false, error: 'Audience session not active' });
        return;
      }
      meta.locked = Boolean(body.locked);
      activeAudience.locked = meta.locked;
      broadcastAudienceSessionToPresenter(activeAudience);
      const audRoom = rooms.get(activeAudience.room);
      sendJson(res, 200, {
        ok: true,
        audience: {
          active: true,
          relay: activeAudience.relay,
          room: activeAudience.room,
          joinUrl: activeAudience.joinUrl,
          exp: activeAudience.exp,
          locked: meta.locked,
          phones: audRoom ? audRoom.remotes.size : 0
        }
      });
      return;
    }

    if (url.pathname === '/api/session/end-audience' && req.method === 'POST') {
      if (activeAudience?.room) closeAudienceRoomNow(activeAudience.room);
      activeAudience = null;
      broadcastAudienceSessionToPresenter(null);
      sendJson(res, 200, { ok: true, audience: null });
      return;
    }

    if (url.pathname === '/api/session/podium-link' && req.method === 'POST') {
      const ttlSec = clampTtl(body.ttlSec, DEFAULT_PODIUM_TTL_SEC, 300, MAX_PODIUM_TTL_SEC);
      const nowSec = Math.floor(Date.now() / 1000);
      const exp = nowSec + ttlSec;
      const claimExp = nowSec + PODIUM_CLAIM_TTL_SEC;
      const podId = 'pod_' + crypto.randomBytes(6).toString('hex');
      const code = randomSixDigits();
      const podToken = signPodiumDeckToken(PRESENTER_KEY, podId, exp);
      podiumSessions.set(podId, { exp, boundDeckId: null, closed: false });
      const payload = encodeLivePayload({ v: 1, r: baseOrigin, room: PRESENTER_CREDS.room, pod: podId, t: podToken, e: exp });
      const deckBase = cleanDeckUrl(body.deckUrl);
      const launchUrl = deckBase ? `${deckBase}#live=${payload}` : '';
      const shortUrl = `${baseOrigin}/p/${code}`;
      podiumClaims.set(code, { podId, payload, launchUrl, exp, claimExp });
      globalClaimFails = 0;
      sendJson(res, 200, { ok: true, code, shortUrl, claimExp, podId, exp, payload, launchUrl });
      return;
    }

    if (url.pathname === '/api/session/end-podium' && req.method === 'POST') {
      const targetPodId = typeof body.podId === 'string' && body.podId.trim() ? body.podId.trim() : null;
      let revoked = 0;
      for (const [id, info] of podiumSessions.entries()) {
        if (!targetPodId || id === targetPodId) {
          info.closed = true;
          revoked++;
        }
      }
      for (const [c, info] of podiumClaims.entries()) {
        if (!targetPodId || info.podId === targetPodId) podiumClaims.delete(c);
      }
      const pkRoom = rooms.get(PRESENTER_CREDS.room);
      if (pkRoom) {
        for (const d of Array.from(pkRoom.decks)) {
          if (d.podId && (!targetPodId || d.podId === targetPodId)) {
            closeClientWithCode(d, 4000, 'Podium session ended by presenter');
          }
        }
      }
      sendJson(res, 200, { ok: true, revoked });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Unknown session endpoint' });
    return;
  }

  const shortCodeMatch = /^\/p\/(\d{6})$/.exec(url.pathname);
  if (shortCodeMatch) {
    if (!PRESENTER_CREDS) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('PRESENTER_KEY not configured');
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    const result = claimPodiumCode(shortCodeMatch[1], { requireLaunchUrl: true, clientIp: getClientIp(req) });
    if (!result.ok) {
      res.writeHead(result.status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(result.error);
      return;
    }
    res.writeHead(302, { Location: result.launchUrl, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    res.end();
    return;
  }

  if (url.pathname === '/api/podium/claim' && req.method === 'POST') {
    if (!PRESENTER_CREDS) {
      sendJson(res, 503, { ok: false, error: 'PRESENTER_KEY not configured' });
      return;
    }
    let body = {};
    try { body = await readJsonBody(req); } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
      return;
    }
    const code = String(body.code || '').replace(/\D+/g, '');
    const result = claimPodiumCode(code, { requireLaunchUrl: false, clientIp: getClientIp(req) });
    if (!result.ok) {
      sendJson(res, result.status, { ok: false, error: result.error });
      return;
    }
    sendJson(res, 200, { ok: true, payload: result.payload, launchUrl: result.launchUrl || '', podId: result.podId, exp: result.exp });
    return;
  }

  if (url.pathname === '/manifest.webmanifest') {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(renderManifest());
    return;
  }

  if (url.pathname === '/sw.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(renderServiceWorker({ cacheRemoteScript: !PRESENTER_CREDS && !BACKUP_RELAY }));
    return;
  }

  if (url.pathname === '/apple-touch-icon.png' || url.pathname === '/icon-192.png' || url.pathname === '/icon-512.png') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    res.end(ICON_PNG_BYTES);
    return;
  }

  if (url.pathname === '/remote.js') {
    const defaults = {};
    if (BACKUP_RELAY) defaults.backupRelay = BACKUP_RELAY;
    if (PRESENTER_CREDS) {
      defaults.room = PRESENTER_CREDS.room;
      defaults.token = PRESENTER_CREDS.token;
      defaults.persistent = true;
    }
    if (Object.keys(defaults).length === 0) {
      sendFile(res, REMOTE_JS, 'application/javascript; charset=utf-8');
      return;
    }
    fs.readFile(REMOTE_JS, 'utf8', (err, content) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const safeJson = JSON.stringify(defaults).replace(/</g, '\\u003c');
      const prefix = `window.SLIDE_REMOTE_DEFAULTS=Object.assign(${safeJson},window.SLIDE_REMOTE_DEFAULTS);\n`;
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'private, no-store' });
      res.end(prefix + content);
    });
    return;
  }

  if (url.pathname === '/remote' || url.pathname === '/app') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(await renderRemoteShell());
    return;
  }

  if (url.pathname === '/') {
    if (url.searchParams.has('r') && url.searchParams.has('t')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(await renderRemoteShell());
      return;
    }
    if (DEFAULT_DECK && fs.existsSync(DEFAULT_DECK)) {
      sendFile(res, DEFAULT_DECK, 'text/html; charset=utf-8');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(renderIndexPage());
    return;
  }

  if (url.pathname.startsWith('/decks/')) {
    // A local rehearsal may already supply its own participant page in decks/.
    if (url.pathname === '/decks/boost-audience.html' ||
        (url.pathname === '/decks/join.html' && !fs.existsSync(path.join(DECKS_DIR, 'join.html')))) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Allow': 'GET, HEAD' });
        res.end();
        return;
      }
      const page = url.pathname === '/decks/join.html' ? 'cloudflare-worker/join.html' : 'audience/export/index.html';
      sendFile(res, path.join(__dirname, page), 'text/html; charset=utf-8');
      return;
    }
    const rawName = decodeURIComponent(url.pathname.slice('/decks/'.length));
    const safeName = path.basename(rawName);
    if (!safeName.endsWith('.html') || safeName !== rawName) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Invalid deck filename');
      return;
    }
    const target = path.resolve(DECKS_DIR, safeName);
    if (!target.startsWith(DECKS_DIR + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }
    sendFile(res, target, 'text/html; charset=utf-8');
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  const roomId = (url.searchParams.get('room') || '').trim();
  const token = (url.searchParams.get('token') || '').trim();
  const role = url.searchParams.get('role') === 'remote' ? 'remote' : 'deck';
  const expParam = (url.searchParams.get('e') || '').trim();
  const podId = (url.searchParams.get('podium') || '').trim();
  const deckId = (url.searchParams.get('deckId') || '').trim().slice(0, 40) || ('d_' + crypto.randomBytes(4).toString('hex'));
  const deckTitle = (url.searchParams.get('deckTitle') || '').trim().slice(0, 120);
  const wsKey = req.headers['sec-websocket-key'];

  if (!wsKey || !roomId || token.length < 6 || roomId.length > 40) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }

  let roomKind = 'open';
  if (PRESENTER_CREDS) {
    if (roomId === PRESENTER_CREDS.room) {
      roomKind = 'presenter';
      if (podId) {
        const check = verifyPodiumToken(PRESENTER_KEY, { podId, token, exp: expParam, role });
        if (!check.ok) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
        const entry = podiumSessions.get(podId);
        if (!entry || entry.closed || Date.now() >= entry.exp * 1000) {
          rejectUpgradeWithClose(socket, wsKey, 4000, 'Podium session ended');
          return;
        }
        if (entry.boundDeckId && entry.boundDeckId !== deckId) {
          rejectUpgradeWithClose(socket, wsKey, 4003, 'Podium link already bound');
          return;
        }
        if (!entry.boundDeckId) entry.boundDeckId = deckId;
      } else if (!timingSafeEqualStr(token, PRESENTER_CREDS.token)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
    } else if (roomId.startsWith('aud_')) {
      roomKind = 'audience';
      const check = verifyAudienceToken(PRESENTER_KEY, { room: roomId, token, exp: expParam, role });
      if (!check.ok) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      const meta = audienceMeta.get(roomId);
      if (!meta || !meta.opened || meta.closed || Date.now() >= meta.exp * 1000) {
        rejectUpgradeWithClose(socket, wsKey, 4000, 'Session ended');
        return;
      }
      if (role === 'remote') {
        if (meta.locked) {
          rejectUpgradeWithClose(socket, wsKey, 4003, 'Joining locked by presenter');
          return;
        }
        const existingAud = rooms.get(roomId);
        if (existingAud && existingAud.remotes.size >= MAX_AUDIENCE_SOCKETS) {
          rejectUpgradeWithClose(socket, wsKey, 4008, 'Audience room full');
          return;
        }
      }
    } else {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
  }

  const room = getOrCreateRoom(roomId, token, roomKind);
  if (!room) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  const accept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);
  attachWebSocket(socket, room, role, { deckId, deckTitle, podId: podId || null });
});

server.listen(PORT, HOST, () => {
  console.log(`\n  slides-remote relay listening at http://${HOST}:${PORT}`);
  console.log(`  Decks directory: ${DECKS_DIR}`);
  console.log(`  Saved Remote PWA: http://${HOST}:${PORT}/app`);
  if (PRESENTER_CREDS) {
    console.log(`  Persistent presenter key: active (channel ${PRESENTER_CREDS.room})`);
  }
  console.log(`  Expose publicly with Tailscale Funnel (no Tailscale needed on projector PC):`);
  console.log(`    tailscale funnel --https=10000 ${PORT}\n`);
});
