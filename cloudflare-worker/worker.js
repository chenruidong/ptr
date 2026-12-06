/**
 * Cloudflare Worker + Durable Object relay & persistent iOS PWA for slides-remote.
 *
 * Uses SQLite-backed Durable Objects + WebSocket Hibernation API (supported on
 * the Cloudflare Workers Free plan). Protocol-identical to ../server.mjs,
 * supporting:
 * - Fail-closed server-side authentication via Wrangler secret PRESENTER_KEY
 * - Zero-DO rejection of unauthorized/expired WebSocket and API probes at the edge
 * - Phone-gated ephemeral audience sessions (Start / Lock Joins / End + auto-expiry)
 * - Both private laptop bookmarks and 1-time revocable podium links
 *
 * Deploy:
 *   cd cloudflare-worker
 *   npx wrangler login
 *   npx wrangler secret put PRESENTER_KEY
 *   npx wrangler deploy
 */

import audiencePage from './join.html';
import boostAudienceDeck from '../audience/export/index.html';
import remoteScript from '../remote.js';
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
} from '../pwa.mjs';

const ROOM_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEFAULT_AUDIENCE_TTL_SEC = 2 * 60 * 60; // 2 hours
const MAX_AUDIENCE_TTL_SEC = 4 * 60 * 60; // 4 hours
const DEFAULT_PODIUM_TTL_SEC = 4 * 60 * 60; // 4 hours
const MAX_PODIUM_TTL_SEC = 6 * 60 * 60; // 6 hours
const PODIUM_CLAIM_TTL_SEC = 5 * 60; // 5 minutes to type the 6-digit code
const MAX_CLAIM_FAILS = 5;
const IP_CLAIM_BAN_MS = 15 * 60 * 1000;
const MAX_GLOBAL_CLAIM_FAILS = 30;
const MAX_TRACKED_CLAIM_IPS = 500;
const MAX_AUDIENCE_SOCKETS = 250;
const MAX_MESSAGE_BYTES = 16384;
const AUDIENCE_RATE_LIMIT_PER_SEC = 35;

/** @type {Map<string, { failCount: number, windowStart: number, bannedUntil: number }>} */
const edgeClaimByIp = new Map();

function randomHex(byteLen) {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function randomSixDigits() {
  const limit = 4294000000;
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return String(buf[0] % 1000000).padStart(6, '0');
  }
}

function getClientIp(request) {
  const cfIp = (request.headers.get('CF-Connecting-IP') || '').trim();
  if (cfIp) return cfIp.slice(0, 64);
  const xff = (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim();
  if (xff) return xff.slice(0, 64);
  return 'unknown';
}

function pruneEdgeClaimMap(now) {
  if (edgeClaimByIp.size < MAX_TRACKED_CLAIM_IPS) return;
  for (const [ip, rec] of edgeClaimByIp.entries()) {
    if ((!rec.bannedUntil || now >= rec.bannedUntil) && now - rec.windowStart >= IP_CLAIM_BAN_MS) {
      edgeClaimByIp.delete(ip);
    }
  }
  while (edgeClaimByIp.size >= MAX_TRACKED_CLAIM_IPS) {
    const oldest = edgeClaimByIp.keys().next().value;
    if (oldest === undefined) break;
    edgeClaimByIp.delete(oldest);
  }
}

function isEdgeClaimRateLimited(ip) {
  const now = Date.now();
  const rec = edgeClaimByIp.get(ip);
  if (!rec) return false;
  if (rec.bannedUntil && now < rec.bannedUntil) return true;
  if (rec.bannedUntil && now >= rec.bannedUntil) {
    edgeClaimByIp.delete(ip);
    return false;
  }
  if (now - rec.windowStart >= IP_CLAIM_BAN_MS) {
    edgeClaimByIp.delete(ip);
    return false;
  }
  return rec.failCount >= MAX_CLAIM_FAILS;
}

function noteEdgeClaimFail(ip, forceBan = false) {
  const now = Date.now();
  pruneEdgeClaimMap(now);
  let rec = edgeClaimByIp.get(ip);
  if (!rec || (rec.bannedUntil && now >= rec.bannedUntil) || now - rec.windowStart >= IP_CLAIM_BAN_MS) {
    rec = { failCount: 0, windowStart: now, bannedUntil: 0 };
  }
  rec.failCount++;
  if (forceBan || rec.failCount >= MAX_CLAIM_FAILS) {
    rec.bannedUntil = now + IP_CLAIM_BAN_MS;
  }
  edgeClaimByIp.set(ip, rec);
}

function clearEdgeClaimIp(ip) {
  edgeClaimByIp.delete(ip);
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders
    }
  });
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

function clampTtl(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function makeInternalWsRequest(request, extraHeaders) {
  const headers = new Headers();
  for (const [k, v] of request.headers.entries()) {
    if (k.toLowerCase().startsWith('x-sr-')) continue;
    headers.set(k, v);
  }
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v != null && v !== '') headers.set(k, String(v));
  }
  return new Request(request.url, { method: request.method, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type'
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const presenterKey = String(env.PRESENTER_KEY || '').trim();
    const masterCreds = deriveKeyCredentials(presenterKey);
    const openRoomsAllowed = String(env.ALLOW_OPEN_ROOMS || '').toLowerCase() === 'true';

    if (url.pathname === '/j' || url.pathname === '/decks/join.html' || url.pathname === '/decks/boost-audience.html') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { ...corsHeaders, Allow: 'GET, HEAD, OPTIONS' } });
      }
      const html = url.pathname === '/decks/boost-audience.html' ? boostAudienceDeck : audiencePage;
      return new Response(request.method === 'HEAD' ? null : html, {
        headers: { ...corsHeaders, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
      });
    }

    if (url.pathname === '/health') {
      return jsonResponse({
        ok: true,
        relay: 'cloudflare-worker',
        authRequired: !openRoomsAllowed,
        configured: Boolean(masterCreds)
      }, 200, corsHeaders);
    }

    if (url.pathname === '/manifest.webmanifest') {
      return new Response(renderManifest(), {
        headers: { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' }
      });
    }

    if (url.pathname === '/sw.js') {
      return new Response(renderServiceWorker(), {
        headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' }
      });
    }

    if (url.pathname === '/apple-touch-icon.png' || url.pathname === '/icon-192.png' || url.pathname === '/icon-512.png') {
      return new Response(ICON_PNG_BYTES, {
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }
      });
    }

    if (url.pathname === '/remote.js') {
      return new Response(remoteScript, {
        headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders }
      });
    }

    /* ------------------------------------------------------------------------
       AUTHENTICATED PRESENTER SESSION API (/api/session/*)
       All endpoints verify Bearer <apiToken> at the stateless edge BEFORE
       touching any Durable Object.
       ------------------------------------------------------------------------ */
    if (url.pathname.startsWith('/api/session/')) {
      if (!masterCreds) {
        return jsonResponse({ ok: false, error: 'Worker PRESENTER_KEY secret not configured' }, 503, corsHeaders);
      }
      if (!verifyApiBearer(presenterKey, request.headers.get('Authorization'))) {
        return jsonResponse({ ok: false, error: 'Unauthorized' }, 401, corsHeaders);
      }

      const pkStub = env.ROOMS.get(env.ROOMS.idFromName(masterCreds.room));
      let body = {};
      if (request.method === 'POST') {
        try {
          const text = await request.text();
          if (text.trim()) body = JSON.parse(text);
        } catch {
          return jsonResponse({ ok: false, error: 'Invalid JSON body' }, 400, corsHeaders);
        }
      }

      if (url.pathname === '/api/session/status') {
        const res = await pkStub.fetch('https://internal/ctrl/status');
        const state = await res.json();
        let audience = state.audience || null;
        if (audience && audience.active && audience.room) {
          const audStub = env.ROOMS.get(env.ROOMS.idFromName(audience.room));
          const audRes = await audStub.fetch('https://internal/ctrl/aud-info');
          const audInfo = await audRes.json();
          if (!audInfo.opened || audInfo.closed || (audInfo.exp && Date.now() >= audInfo.exp * 1000)) {
            await pkStub.fetch('https://internal/ctrl/set-audience', {
              method: 'POST',
              body: JSON.stringify({ active: false })
            });
            audience = null;
          } else {
            audience = {
              active: true,
              relay: audience.relay || url.origin,
              room: audience.room,
              joinUrl: audience.joinUrl,
              exp: audInfo.exp,
              locked: Boolean(audInfo.locked),
              phones: Number(audInfo.phones) || 0
            };
          }
        }
        return jsonResponse({ ok: true, audience, podiums: state.podiums || [] }, 200, corsHeaders);
      }

      if (url.pathname === '/api/session/start-audience' && request.method === 'POST') {
        // Close any previously active audience room first so no orphaned rooms remain open
        const prevRes = await pkStub.fetch('https://internal/ctrl/status');
        const prevState = await prevRes.json();
        if (prevState.audience?.active && prevState.audience.room) {
          const oldAudStub = env.ROOMS.get(env.ROOMS.idFromName(prevState.audience.room));
          await oldAudStub.fetch('https://internal/ctrl/aud-close', { method: 'POST' });
        }

        const ttlSec = clampTtl(body.ttlSec, DEFAULT_AUDIENCE_TTL_SEC, 300, MAX_AUDIENCE_TTL_SEC);
        const exp = Math.floor(Date.now() / 1000) + ttlSec;
        const audRoom = 'aud_' + randomHex(6);
        const joinToken = signAudienceJoinToken(presenterKey, audRoom, exp);
        const deckToken = signAudienceDeckToken(presenterKey, audRoom, exp);
        const joinUrl = `${url.origin}/j#r=${audRoom}&t=${joinToken}&e=${exp}`;

        const audStub = env.ROOMS.get(env.ROOMS.idFromName(audRoom));
        await audStub.fetch('https://internal/ctrl/aud-open', {
          method: 'POST',
          body: JSON.stringify({ room: audRoom, exp, locked: false })
        });

        await pkStub.fetch('https://internal/ctrl/set-audience', {
          method: 'POST',
          body: JSON.stringify({
            active: true,
            relay: url.origin,
            room: audRoom,
            deckToken,
            joinToken,
            joinUrl,
            exp,
            locked: false
          })
        });

        return jsonResponse({
          ok: true,
          audience: {
            active: true,
            relay: url.origin,
            room: audRoom,
            joinUrl,
            exp,
            locked: false,
            phones: 0
          }
        }, 200, corsHeaders);
      }

      if (url.pathname === '/api/session/lock-audience' && request.method === 'POST') {
        const statusRes = await pkStub.fetch('https://internal/ctrl/status');
        const state = await statusRes.json();
        const cur = state.audience;
        if (!cur || !cur.active || !cur.room) {
          return jsonResponse({ ok: false, error: 'No active audience session' }, 404, corsHeaders);
        }
        const locked = Boolean(body.locked);
        const audStub = env.ROOMS.get(env.ROOMS.idFromName(cur.room));
        const audRes = await audStub.fetch('https://internal/ctrl/aud-lock', {
          method: 'POST',
          body: JSON.stringify({ locked })
        });
        const audInfo = await audRes.json();
        if (!audInfo.ok) {
          return jsonResponse({ ok: false, error: audInfo.error || 'Audience session not active' }, 409, corsHeaders);
        }
        await pkStub.fetch('https://internal/ctrl/set-audience', {
          method: 'POST',
          body: JSON.stringify({ ...cur, locked })
        });
        return jsonResponse({
          ok: true,
          audience: {
            active: true,
            relay: cur.relay || url.origin,
            room: cur.room,
            joinUrl: cur.joinUrl,
            exp: cur.exp,
            locked,
            phones: Number(audInfo.phones) || 0
          }
        }, 200, corsHeaders);
      }

      if (url.pathname === '/api/session/end-audience' && request.method === 'POST') {
        const statusRes = await pkStub.fetch('https://internal/ctrl/status');
        const state = await statusRes.json();
        const cur = state.audience;
        if (cur && cur.room) {
          const audStub = env.ROOMS.get(env.ROOMS.idFromName(cur.room));
          await audStub.fetch('https://internal/ctrl/aud-close', { method: 'POST' });
        }
        await pkStub.fetch('https://internal/ctrl/set-audience', {
          method: 'POST',
          body: JSON.stringify({ active: false })
        });
        return jsonResponse({ ok: true, audience: null }, 200, corsHeaders);
      }

      if (url.pathname === '/api/session/podium-link' && request.method === 'POST') {
        const ttlSec = clampTtl(body.ttlSec, DEFAULT_PODIUM_TTL_SEC, 300, MAX_PODIUM_TTL_SEC);
        const nowSec = Math.floor(Date.now() / 1000);
        const exp = nowSec + ttlSec;
        const claimExp = nowSec + PODIUM_CLAIM_TTL_SEC;
        const podId = 'pod_' + randomHex(6);
        const code = randomSixDigits();
        const podToken = signPodiumDeckToken(presenterKey, podId, exp);

        const payloadObj = {
          v: 1,
          r: url.origin,
          room: masterCreds.room,
          pod: podId,
          t: podToken,
          e: exp
        };
        const payload = encodeLivePayload(payloadObj);
        const deckBase = cleanDeckUrl(body.deckUrl);
        const launchUrl = deckBase ? `${deckBase}#live=${payload}` : '';
        const shortUrl = `${url.origin}/p/${code}`;

        await pkStub.fetch('https://internal/ctrl/podium-create', {
          method: 'POST',
          body: JSON.stringify({ podId, exp, code, claimExp, payload, launchUrl })
        });

        return jsonResponse({ ok: true, code, shortUrl, claimExp, podId, exp, payload, launchUrl }, 200, corsHeaders);
      }

      if (url.pathname === '/api/session/end-podium' && request.method === 'POST') {
        const podId = typeof body.podId === 'string' && body.podId.trim() ? body.podId.trim() : null;
        const res = await pkStub.fetch('https://internal/ctrl/podium-close', {
          method: 'POST',
          body: JSON.stringify({ podId })
        });
        const result = await res.json();
        return jsonResponse({ ok: true, revoked: result.revoked || 0 }, 200, corsHeaders);
      }

      return jsonResponse({ ok: false, error: 'Unknown session endpoint' }, 404, corsHeaders);
    }

    /* ------------------------------------------------------------------------
       6-DIGIT SINGLE-USE PODIUM CODE CLAIM (/p/123456 & POST /api/podium/claim)
       Valid for 5 minutes, single-use, brute-force locked after 5 wrong tries.
       ------------------------------------------------------------------------ */
    const shortCodeMatch = /^\/p\/(\d{6})$/.exec(url.pathname);
    if (shortCodeMatch) {
      if (!masterCreds) {
        return new Response('Relay not configured', { status: 503 });
      }
      if (request.method === 'HEAD') {
        // Never consume a single-use code on HEAD pre-checks
        return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
      }
      if (request.method !== 'GET') {
        return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
      }
      const clientIp = getClientIp(request);
      if (isEdgeClaimRateLimited(clientIp)) {
        return new Response('Too many failed attempts from this IP. Try again later.', { status: 429, headers: { 'Cache-Control': 'no-store' } });
      }
      const code = shortCodeMatch[1];
      const pkStub = env.ROOMS.get(env.ROOMS.idFromName(masterCreds.room));
      const claimRes = await pkStub.fetch('https://internal/ctrl/podium-claim', {
        method: 'POST',
        body: JSON.stringify({ code, clientIp, requireLaunchUrl: true })
      });
      const claim = await claimRes.json();
      if (claimRes.status === 429) {
        noteEdgeClaimFail(clientIp, true);
        return new Response(claim.error || 'Too many failed attempts from this IP. Try again later.', { status: 429, headers: { 'Cache-Control': 'no-store' } });
      }
      if (!claim.ok) {
        noteEdgeClaimFail(clientIp, false);
        return new Response(
          renderClaimErrorPage(claim.error || 'Code expired or already used. Create a new 6-digit code on your phone remote.'),
          { status: claim.noDeckUrl ? 400 : 404, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
        );
      }
      clearEdgeClaimIp(clientIp);
      return new Response(null, {
        status: 302,
        headers: {
          Location: claim.launchUrl,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer'
        }
      });
    }

    if (url.pathname === '/api/podium/claim' && request.method === 'POST') {
      if (!masterCreds) {
        return jsonResponse({ ok: false, error: 'Relay not configured' }, 503, corsHeaders);
      }
      const clientIp = getClientIp(request);
      if (isEdgeClaimRateLimited(clientIp)) {
        return jsonResponse({ ok: false, error: 'Too many failed attempts from this IP. Try again later.' }, 429, corsHeaders);
      }
      let body = {};
      try {
        const text = await request.text();
        if (text.trim()) body = JSON.parse(text);
      } catch {
        return jsonResponse({ ok: false, error: 'Invalid JSON body' }, 400, corsHeaders);
      }
      const code = String(body.code || '').replace(/\D+/g, '');
      if (!/^\d{6}$/.test(code)) {
        noteEdgeClaimFail(clientIp, false);
        return jsonResponse({ ok: false, error: 'Enter a 6-digit podium code' }, 400, corsHeaders);
      }
      const pkStub = env.ROOMS.get(env.ROOMS.idFromName(masterCreds.room));
      const claimRes = await pkStub.fetch('https://internal/ctrl/podium-claim', {
        method: 'POST',
        body: JSON.stringify({ code, clientIp, requireLaunchUrl: false })
      });
      const claim = await claimRes.json();
      if (claimRes.status === 429) {
        noteEdgeClaimFail(clientIp, true);
        return jsonResponse({ ok: false, error: claim.error || 'Too many failed attempts from this IP. Try again later.' }, 429, corsHeaders);
      }
      if (!claim.ok) {
        noteEdgeClaimFail(clientIp, false);
        return jsonResponse({ ok: false, error: claim.error || 'Invalid or expired code' }, 404, corsHeaders);
      }
      clearEdgeClaimIp(clientIp);
      return jsonResponse({
        ok: true,
        payload: claim.payload,
        launchUrl: claim.launchUrl || '',
        podId: claim.podId,
        exp: claim.exp
      }, 200, corsHeaders);
    }

    /* ------------------------------------------------------------------------
       WEBSOCKET UPGRADE (/ws) — STATELESS EDGE AUTH GATE
       ------------------------------------------------------------------------ */
    if (url.pathname === '/ws') {
      if (!masterCreds && !openRoomsAllowed) {
        return new Response('Worker PRESENTER_KEY secret not configured', { status: 503 });
      }
      const roomId = (url.searchParams.get('room') || '').trim();
      const token = (url.searchParams.get('token') || '').trim();
      const role = url.searchParams.get('role') === 'remote' ? 'remote' : 'deck';
      const expParam = (url.searchParams.get('e') || '').trim();
      const podId = (url.searchParams.get('podium') || '').trim();

      if (!roomId || token.length < 6 || roomId.length > 40) {
        return new Response('Missing or invalid room/token', { status: 400 });
      }
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }

      let internalHeaders = { 'X-SR-Room-Kind': 'open', 'X-SR-Auth-Mode': 'open' };

      if (masterCreds) {
        if (roomId === masterCreds.room) {
          if (podId) {
            const check = verifyPodiumToken(presenterKey, { podId, token, exp: expParam, role });
            if (!check.ok) return new Response('Forbidden', { status: 403 });
            internalHeaders = {
              'X-SR-Room-Kind': 'presenter',
              'X-SR-Auth-Mode': 'podium',
              'X-SR-Podium-Id': podId,
              'X-SR-Exp': String(check.exp)
            };
          } else {
            if (!timingSafeEqualStr(token, masterCreds.token)) {
              return new Response('Forbidden', { status: 403 });
            }
            internalHeaders = {
              'X-SR-Room-Kind': 'presenter',
              'X-SR-Auth-Mode': 'master'
            };
          }
        } else if (roomId.startsWith('aud_')) {
          const check = verifyAudienceToken(presenterKey, { room: roomId, token, exp: expParam, role });
          if (!check.ok) return new Response('Forbidden', { status: 403 });
          internalHeaders = {
            'X-SR-Room-Kind': 'audience',
            'X-SR-Auth-Mode': 'audience',
            'X-SR-Exp': String(check.exp)
          };
        } else {
          return new Response('Forbidden', { status: 403 });
        }
      }

      const id = env.ROOMS.idFromName(roomId);
      const stub = env.ROOMS.get(id);
      return stub.fetch(makeInternalWsRequest(request, internalHeaders));
    }

    // Serve persistent PWA + session mobile controller on /app, /remote, and /?r=...&t=...
    if (
      url.pathname === '/app' ||
      url.pathname === '/remote' ||
      (url.pathname === '/' && url.searchParams.has('r') && url.searchParams.has('t'))
    ) {
      return new Response(
        renderMobileControllerPage({
          inlineRemoteJs: remoteScript,
          relayLabel: 'Cloudflare'
        }),
        { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
      );
    }

    if (url.pathname === '/') {
      return new Response(renderStatusPage(), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
      });
    }

    return new Response('Not found', { status: 404 });
  }
};

/* ============================================================================
   DURABLE OBJECT: SlideRoom (WebSocket Hibernation API + Multi-Deck Routing)
   ============================================================================ */
function randomDeckId() {
  return 'd_' + randomHex(4);
}

export class SlideRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.rateWindows = new WeakMap();
    if (typeof WebSocketRequestResponsePair === 'function') {
      ctx.setWebSocketAutoResponse?.(new WebSocketRequestResponsePair('ping', 'pong'));
    }
  }

  getSocketMeta(ws) {
    try {
      const att = ws.deserializeAttachment?.();
      if (att && typeof att === 'object') return att;
    } catch {}
    const tags = this.ctx.getTags(ws);
    return { role: tags.includes('remote') ? 'remote' : 'deck' };
  }

  setSocketMeta(ws, meta) {
    try { ws.serializeAttachment?.(meta); } catch {}
  }

  rejectWebSocket(code, reason) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ['rejected']);
    try { server.close(code, reason); } catch {}
    return new Response(null, { status: 101, webSocket: client });
  }

  buildDeckList(excludeWs = null) {
    const byId = new Map();
    for (const sock of this.ctx.getWebSockets('deck')) {
      if (sock === excludeWs) continue;
      const meta = this.getSocketMeta(sock);
      const deckId = meta.deckId || 'default';
      const prev = byId.get(deckId);
      const updatedAt = Number(meta.updatedAt) || Number(meta.connectedAt) || 0;
      if (!prev || updatedAt >= prev.updatedAt) {
        byId.set(deckId, {
          deckId,
          deckTitle: meta.deckTitle || '',
          slideTitle: meta.slideTitle || '',
          index: Number.isInteger(meta.index) ? meta.index : null,
          total: Number.isInteger(meta.total) ? meta.total : null,
          podiumId: meta.podId || null,
          connectedAt: Number(meta.connectedAt) || 0,
          updatedAt
        });
      }
    }
    return Array.from(byId.values()).sort((a, b) => (b.updatedAt - a.updatedAt) || (b.connectedAt - a.connectedAt));
  }

  async handleControl(request, url) {
    const path = url.pathname;
    let body = {};
    if (request.method === 'POST') {
      try {
        const text = await request.text();
        if (text.trim()) body = JSON.parse(text);
      } catch {}
    }

    if (path === '/ctrl/status') {
      const nowMs = Date.now();
      let audience = (await this.ctx.storage.get('activeAudience')) || null;
      if (audience && audience.exp && nowMs >= audience.exp * 1000) {
        audience = null;
        await this.ctx.storage.delete('activeAudience');
      }
      const rawPodiums = (await this.ctx.storage.get('podiums')) || {};
      const livePodIds = new Set();
      for (const s of this.ctx.getWebSockets('deck')) {
        const pod = this.getSocketMeta(s).podId;
        if (pod) livePodIds.add(pod);
      }
      const podiums = [];
      let changed = false;
      for (const [podId, info] of Object.entries(rawPodiums)) {
        if (!info || info.closed || (info.exp && nowMs >= info.exp * 1000)) {
          delete rawPodiums[podId];
          changed = true;
          continue;
        }
        podiums.push({
          podId,
          exp: info.exp,
          bound: Boolean(info.boundDeckId),
          connected: livePodIds.has(podId)
        });
      }
      if (changed) await this.ctx.storage.put('podiums', rawPodiums);
      return jsonResponse({ audience, podiums });
    }

    if (path === '/ctrl/set-audience') {
      if (body.active) {
        const rec = {
          active: true,
          relay: body.relay || '',
          room: body.room || '',
          deckToken: body.deckToken || '',
          joinToken: body.joinToken || '',
          joinUrl: body.joinUrl || '',
          exp: Number(body.exp) || 0,
          locked: Boolean(body.locked)
        };
        await this.ctx.storage.put('activeAudience', rec);
        const deckMsg = JSON.stringify({ type: 'audience_session', ...rec });
        const remoteMsg = JSON.stringify({
          type: 'audience_session',
          active: true,
          relay: rec.relay,
          room: rec.room,
          joinUrl: rec.joinUrl,
          exp: rec.exp,
          locked: rec.locked
        });
        for (const d of this.ctx.getWebSockets('deck')) {
          try { d.send(deckMsg); } catch {}
        }
        for (const r of this.ctx.getWebSockets('remote')) {
          try { r.send(remoteMsg); } catch {}
        }
      } else {
        await this.ctx.storage.delete('activeAudience');
        const offMsg = JSON.stringify({ type: 'audience_session', active: false });
        for (const sock of this.ctx.getWebSockets()) {
          try { sock.send(offMsg); } catch {}
        }
      }
      return jsonResponse({ ok: true });
    }

    if (path === '/ctrl/aud-open') {
      const exp = Number(body.exp) || Math.floor((Date.now() + DEFAULT_AUDIENCE_TTL_SEC * 1000) / 1000);
      await this.ctx.storage.put('audMeta', {
        room: body.room || '',
        opened: true,
        closed: false,
        locked: Boolean(body.locked),
        exp
      });
      await this.ctx.storage.setAlarm(Math.min(exp * 1000, Date.now() + ROOM_TTL_MS));
      return jsonResponse({ ok: true });
    }

    if (path === '/ctrl/aud-info') {
      const audMeta = (await this.ctx.storage.get('audMeta')) || {};
      return jsonResponse({
        opened: Boolean(audMeta.opened),
        closed: Boolean(audMeta.closed),
        locked: Boolean(audMeta.locked),
        exp: Number(audMeta.exp) || 0,
        phones: this.ctx.getWebSockets('remote').length
      });
    }

    if (path === '/ctrl/aud-lock') {
      const audMeta = await this.ctx.storage.get('audMeta');
      if (!audMeta || !audMeta.opened || audMeta.closed || Date.now() >= audMeta.exp * 1000) {
        return jsonResponse({ ok: false, error: 'Audience session not active' });
      }
      audMeta.locked = Boolean(body.locked);
      await this.ctx.storage.put('audMeta', audMeta);
      return jsonResponse({ ok: true, locked: audMeta.locked, phones: this.ctx.getWebSockets('remote').length });
    }

    if (path === '/ctrl/aud-close') {
      const audMeta = (await this.ctx.storage.get('audMeta')) || { opened: true, exp: 0 };
      audMeta.closed = true;
      audMeta.locked = true;
      await this.ctx.storage.put('audMeta', audMeta);
      await this.ctx.storage.delete('lastState');
      for (const sock of this.ctx.getWebSockets()) {
        try { sock.close(4000, 'Session ended by presenter'); } catch {}
      }
      await this.ctx.storage.setAlarm(Date.now() + 60 * 60 * 1000);
      return jsonResponse({ ok: true });
    }

    if (path === '/ctrl/podium-create') {
      const podiums = (await this.ctx.storage.get('podiums')) || {};
      const exp = Number(body.exp) || Math.floor((Date.now() + DEFAULT_PODIUM_TTL_SEC * 1000) / 1000);
      podiums[body.podId] = { exp, boundDeckId: null, closed: false };
      await this.ctx.storage.put('podiums', podiums);

      if (body.code && /^\d{6}$/.test(String(body.code))) {
        const nowMs = Date.now();
        const claims = (await this.ctx.storage.get('podiumClaims')) || {};
        for (const [c, info] of Object.entries(claims)) {
          if (!info || nowMs >= (info.claimExp || 0) * 1000) delete claims[c];
        }
        claims[String(body.code)] = {
          podId: body.podId,
          payload: body.payload || '',
          launchUrl: body.launchUrl || '',
          exp,
          claimExp: Number(body.claimExp) || Math.floor((nowMs + PODIUM_CLAIM_TTL_SEC * 1000) / 1000)
        };
        await this.ctx.storage.put('podiumClaims', claims);
        await this.ctx.storage.put('globalClaimFails', 0);
      }
      await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
      return jsonResponse({ ok: true });
    }

    if (path === '/ctrl/podium-claim') {
      const nowMs = Date.now();
      const clientIp = String(body.clientIp || 'unknown').trim().slice(0, 64) || 'unknown';
      const ipLocks = (await this.ctx.storage.get('ipClaimLocks')) || {};
      let locksDirty = false;
      for (const [k, info] of Object.entries(ipLocks)) {
        if (!info || ((info.bannedUntil && nowMs >= info.bannedUntil) && nowMs - (info.windowStart || 0) >= IP_CLAIM_BAN_MS)) {
          delete ipLocks[k];
          locksDirty = true;
        }
      }
      const curLock = ipLocks[clientIp];
      if (curLock && curLock.bannedUntil && nowMs < curLock.bannedUntil) {
        if (locksDirty) await this.ctx.storage.put('ipClaimLocks', ipLocks);
        return jsonResponse({ ok: false, error: 'Too many failed attempts from this IP. Try again later.' }, 429);
      }

      const code = String(body.code || '');
      const claims = (await this.ctx.storage.get('podiumClaims')) || {};
      const entry = /^\d{6}$/.test(code) ? claims[code] : null;
      const podiums = (await this.ctx.storage.get('podiums')) || {};
      const pod = entry ? podiums[entry.podId] : null;

      if (!entry || !pod || pod.closed || nowMs >= (entry.claimExp || 0) * 1000 || nowMs >= (entry.exp || 0) * 1000) {
        if (entry) {
          delete claims[code];
          await this.ctx.storage.put('podiumClaims', claims);
        }
        const prev = (curLock && (!curLock.bannedUntil || nowMs < curLock.bannedUntil) && nowMs - (curLock.windowStart || 0) < IP_CLAIM_BAN_MS)
          ? curLock
          : { failCount: 0, windowStart: nowMs, bannedUntil: 0 };
        const nextFails = (prev.failCount || 0) + 1;
        const banned = nextFails >= MAX_CLAIM_FAILS;
        ipLocks[clientIp] = {
          failCount: banned ? 0 : nextFails,
          windowStart: prev.windowStart || nowMs,
          bannedUntil: banned ? nowMs + IP_CLAIM_BAN_MS : 0
        };
        const keys = Object.keys(ipLocks);
        if (keys.length > MAX_TRACKED_CLAIM_IPS) {
          for (const k of keys.slice(0, keys.length - MAX_TRACKED_CLAIM_IPS)) delete ipLocks[k];
        }
        await this.ctx.storage.put('ipClaimLocks', ipLocks);

        // Distributed botnet backstop: only wipe pending codes if many guesses accumulate across IPs while codes are active.
        if (Object.keys(claims).length > 0) {
          const nextGlobal = ((await this.ctx.storage.get('globalClaimFails')) || 0) + 1;
          if (nextGlobal >= MAX_GLOBAL_CLAIM_FAILS) {
            await this.ctx.storage.delete('podiumClaims');
            await this.ctx.storage.put('globalClaimFails', 0);
          } else {
            await this.ctx.storage.put('globalClaimFails', nextGlobal);
          }
        }

        if (banned) {
          return jsonResponse({ ok: false, error: 'Too many failed attempts from this IP. Try again later.' }, 429);
        }
        return jsonResponse({ ok: false, error: 'Code expired, invalid, or already used.' }, 404);
      }

      if (body.requireLaunchUrl && !entry.launchUrl) {
        return jsonResponse({
          ok: false,
          noDeckUrl: true,
          error: 'No deck URL was saved with this code. Open your deck, press R, and enter this 6-digit code there.'
        }, 400);
      }

      // Single-use: burn code immediately on claim and clear this IP's fail counter
      delete claims[code];
      delete ipLocks[clientIp];
      await Promise.all([
        this.ctx.storage.put('podiumClaims', claims),
        this.ctx.storage.put('ipClaimLocks', ipLocks),
        this.ctx.storage.put('globalClaimFails', 0)
      ]);
      return jsonResponse({
        ok: true,
        podId: entry.podId,
        payload: entry.payload,
        launchUrl: entry.launchUrl,
        exp: entry.exp
      });
    }

    if (path === '/ctrl/podium-close') {
      const podiums = (await this.ctx.storage.get('podiums')) || {};
      const targetPodId = body.podId || null;
      let revoked = 0;
      for (const [id, info] of Object.entries(podiums)) {
        if (!targetPodId || id === targetPodId) {
          info.closed = true;
          revoked++;
        }
      }
      await this.ctx.storage.put('podiums', podiums);
      const claims = (await this.ctx.storage.get('podiumClaims')) || {};
      let claimsChanged = false;
      for (const [c, info] of Object.entries(claims)) {
        if (!targetPodId || info?.podId === targetPodId) {
          delete claims[c];
          claimsChanged = true;
        }
      }
      if (claimsChanged) await this.ctx.storage.put('podiumClaims', claims);
      for (const sock of this.ctx.getWebSockets('deck')) {
        const meta = this.getSocketMeta(sock);
        if (meta.podId && (!targetPodId || meta.podId === targetPodId)) {
          try { sock.close(4000, 'Podium session ended by presenter'); } catch {}
        }
      }
      this.broadcastPresence();
      return jsonResponse({ ok: true, revoked });
    }

    return jsonResponse({ ok: false, error: 'Unknown control path' }, 404);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/ctrl/')) {
      return this.handleControl(request, url);
    }

    const token = (url.searchParams.get('token') || '').trim();
    const role = url.searchParams.get('role') === 'remote' ? 'remote' : 'deck';
    const roomKind = request.headers.get('X-SR-Room-Kind') || 'open';
    const authMode = request.headers.get('X-SR-Auth-Mode') || 'open';
    const podId = request.headers.get('X-SR-Podium-Id') || '';
    const deckIdParam = (url.searchParams.get('deckId') || '').trim().slice(0, 40);
    const effectiveDeckId = role === 'deck' ? (deckIdParam || randomDeckId()) : '';

    // Audience room DO-level checks (already HMAC + expiry verified at edge)
    if (roomKind === 'audience') {
      const audMeta = await this.ctx.storage.get('audMeta');
      if (!audMeta || !audMeta.opened || audMeta.closed || (audMeta.exp && Date.now() >= audMeta.exp * 1000)) {
        return this.rejectWebSocket(4000, 'Session ended');
      }
      if (role === 'remote') {
        if (audMeta.locked) {
          return this.rejectWebSocket(4003, 'Joining locked by presenter');
        }
        if (this.ctx.getWebSockets('remote').length >= MAX_AUDIENCE_SOCKETS) {
          return this.rejectWebSocket(4008, 'Audience room full');
        }
      }
    } else if (roomKind === 'presenter' && authMode === 'podium') {
      const podiums = (await this.ctx.storage.get('podiums')) || {};
      const entry = podiums[podId];
      if (!entry || entry.closed || (entry.exp && Date.now() >= entry.exp * 1000)) {
        return this.rejectWebSocket(4000, 'Podium session ended');
      }
      if (entry.boundDeckId && entry.boundDeckId !== effectiveDeckId) {
        return this.rejectWebSocket(4003, 'Podium link already bound');
      }
      if (!entry.boundDeckId) {
        entry.boundDeckId = effectiveDeckId;
        await this.ctx.storage.put('podiums', podiums);
      }
    } else if (roomKind === 'open') {
      const storedToken = await this.ctx.storage.get('token');
      if (storedToken && storedToken !== token) {
        return new Response('Invalid room token', { status: 403 });
      }
      if (!storedToken) {
        await this.ctx.storage.put('token', token);
      }
    }

    await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Tag the server socket with its role so hibernation preserves membership
    this.ctx.acceptWebSocket(server, [role]);
    const now = Date.now();
    if (role === 'deck') {
      const deckId = effectiveDeckId;
      const deckTitle = (url.searchParams.get('deckTitle') || '').trim().slice(0, 120);
      this.setSocketMeta(server, {
        role: 'deck',
        roomKind,
        podId: podId || null,
        deckId,
        deckTitle,
        slideTitle: '',
        index: null,
        total: null,
        connectedAt: now,
        updatedAt: now
      });
      if (!podId) {
        for (const other of this.ctx.getWebSockets('deck')) {
          if (other === server) continue;
          const old = this.getSocketMeta(other);
          if (old.deckId === deckId && !old.podId) {
            try { other.close(4001, 'Connection replaced'); } catch {}
          }
        }
      }
    } else {
      this.setSocketMeta(server, { role: 'remote', roomKind, connectedAt: now });
    }

    this.broadcastPresence();

    // Deliver active audience session to newly connected presenter decks/remotes
    if (roomKind === 'presenter') {
      const activeAudience = await this.ctx.storage.get('activeAudience');
      if (activeAudience && activeAudience.active) {
        if (activeAudience.exp && Date.now() >= activeAudience.exp * 1000) {
          await this.ctx.storage.delete('activeAudience');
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
          try { server.send(JSON.stringify(payload)); } catch {}
        }
      }
    }

    if (role === 'remote') {
      const deckList = this.buildDeckList();
      const freshest = deckList[0];
      const freshestState = freshest
        ? ((await this.ctx.storage.get('state:' + freshest.deckId)) || (await this.ctx.storage.get('lastState')))
        : (await this.ctx.storage.get('lastState'));
      if (freshestState) {
        try { server.send(freshestState); } catch {}
      } else {
        for (const d of this.ctx.getWebSockets('deck')) {
          try { d.send(JSON.stringify({ type: 'request_state' })); } catch {}
        }
      }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  allowAudienceMessage(ws) {
    const now = Date.now();
    let bucket = this.rateWindows.get(ws);
    if (!bucket || now - bucket.start >= 1000) {
      bucket = { start: now, count: 1 };
      this.rateWindows.set(ws, bucket);
      return true;
    }
    bucket.count++;
    return bucket.count <= AUDIENCE_RATE_LIMIT_PER_SEC;
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > MAX_MESSAGE_BYTES) return;
    const tags = this.ctx.getTags(ws);
    if (tags.includes('rejected')) return;

    const meta = this.getSocketMeta(ws);
    const role = tags.includes('remote') ? 'remote' : 'deck';

    if (meta.roomKind === 'audience' && role === 'remote' && !this.allowAudienceMessage(ws)) {
      return;
    }

    if (message === 'ping') { ws.send('pong'); return; }
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
      return;
    }

    if (role === 'deck') {
      const deckId = meta.deckId || randomDeckId();
      const enrichedMsg = (msg && typeof msg === 'object' && !Array.isArray(msg))
        ? { ...msg, deckId, ...(meta.deckTitle && !msg.deckTitle ? { deckTitle: meta.deckTitle } : {}) }
        : msg;

      if (enrichedMsg && enrichedMsg.type === 'state') {
        const nextMeta = {
          ...meta,
          role: 'deck',
          deckId,
          deckTitle: (typeof enrichedMsg.deckTitle === 'string' && enrichedMsg.deckTitle.trim())
            ? enrichedMsg.deckTitle.trim().slice(0, 120)
            : (meta.deckTitle || ''),
          slideTitle: typeof enrichedMsg.title === 'string' ? enrichedMsg.title.slice(0, 120) : (meta.slideTitle || ''),
          index: Number.isInteger(enrichedMsg.index)
            ? enrichedMsg.index
            : (Number.isInteger(enrichedMsg.id) ? enrichedMsg.id - 1 : meta.index),
          total: Number.isInteger(enrichedMsg.total) ? enrichedMsg.total : meta.total,
          updatedAt: Date.now()
        };
        this.setSocketMeta(ws, nextMeta);
      }

      const outText = JSON.stringify(enrichedMsg);
      for (const r of this.ctx.getWebSockets('remote')) {
        try { r.send(outText); } catch {}
      }
      if (enrichedMsg.type === 'state') {
        await this.ctx.storage.put({ ['state:' + deckId]: outText, lastState: outText });
      }
    } else {
      const targetDeckId = (typeof msg.targetDeckId === 'string' && msg.targetDeckId.trim()) ? msg.targetDeckId.trim() : null;
      if (msg.type === 'request_state') {
        if (targetDeckId) {
          const cached = await this.ctx.storage.get('state:' + targetDeckId);
          if (cached) {
            try { ws.send(cached); } catch {}
            return;
          }
          for (const d of this.ctx.getWebSockets('deck')) {
            if (this.getSocketMeta(d).deckId === targetDeckId) {
              try { d.send(JSON.stringify({ type: 'request_state' })); } catch {}
            }
          }
          return;
        }
        const lastState = await this.ctx.storage.get('lastState');
        if (lastState) {
          try { ws.send(lastState); } catch {}
          return;
        }
        for (const d of this.ctx.getWebSockets('deck')) {
          try { d.send(message); } catch {}
        }
        return;
      }

      if (targetDeckId) {
        for (const d of this.ctx.getWebSockets('deck')) {
          if (this.getSocketMeta(d).deckId === targetDeckId) {
            try { d.send(message); } catch {}
          }
        }
      } else {
        for (const d of this.ctx.getWebSockets('deck')) {
          try { d.send(message); } catch {}
        }
      }
    }
  }

  async cleanupDeckStorage(closedWs) {
    const meta = this.getSocketMeta(closedWs);
    if (meta.role !== 'deck' || !meta.deckId) return;
    const remainingDecks = this.ctx.getWebSockets('deck').filter(s => s !== closedWs);
    const stillPresent = remainingDecks.some(s => this.getSocketMeta(s).deckId === meta.deckId);
    if (!stillPresent) {
      await this.ctx.storage.delete('state:' + meta.deckId);
    }
    if (remainingDecks.length === 0) {
      await this.ctx.storage.delete('lastState');
    }
  }

  async webSocketClose(ws, code, reason) {
    const tags = this.ctx.getTags(ws);
    try { ws.close(code || 1000, reason || ''); } catch { try { ws.close(); } catch {} }
    if (tags.includes('rejected')) return;
    await this.cleanupDeckStorage(ws);
    this.broadcastPresence(ws);
  }

  async webSocketError(ws) {
    const tags = this.ctx.getTags(ws);
    try { ws.close(); } catch {}
    if (tags.includes('rejected')) return;
    await this.cleanupDeckStorage(ws);
    this.broadcastPresence(ws);
  }

  async alarm() {
    const nowMs = Date.now();
    const audMeta = await this.ctx.storage.get('audMeta');
    if (audMeta && (audMeta.closed || (audMeta.exp && nowMs >= audMeta.exp * 1000))) {
      for (const sock of this.ctx.getWebSockets()) {
        try { sock.close(4000, 'Session expired'); } catch {}
      }
      await this.ctx.storage.deleteAll();
      return;
    }

    const activeAudience = await this.ctx.storage.get('activeAudience');
    if (activeAudience && activeAudience.exp && nowMs >= activeAudience.exp * 1000) {
      await this.ctx.storage.delete('activeAudience');
    }

    const podiums = await this.ctx.storage.get('podiums');
    if (podiums && typeof podiums === 'object') {
      let changed = false;
      for (const [id, info] of Object.entries(podiums)) {
        if (!info || info.closed || (info.exp && nowMs >= info.exp * 1000)) {
          delete podiums[id];
          changed = true;
        }
      }
      if (changed) await this.ctx.storage.put('podiums', podiums);
    }

    if (this.ctx.getWebSockets().length === 0) {
      await this.ctx.storage.deleteAll();
    } else {
      await this.ctx.storage.setAlarm(nowMs + ROOM_TTL_MS);
    }
  }

  broadcastPresence(excludeWs = null) {
    const deckList = this.buildDeckList(excludeWs);
    const remotes = this.ctx.getWebSockets('remote').filter(s => s !== excludeWs).length;
    const payload = JSON.stringify({ type: 'presence', decks: deckList.length, remotes, deckList });
    for (const sock of this.ctx.getWebSockets()) {
      if (sock === excludeWs) continue;
      if (this.ctx.getTags(sock).includes('rejected')) continue;
      try { sock.send(payload); } catch {}
    }
  }
}

/* ============================================================================
   MINIMAL STATUS PAGE (/)
   ============================================================================ */
function renderClaimErrorPage(message) {
  const safeMsg = String(message ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Podium Code</title>
  <style>
    body { font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8f7f4; color: #14213d; margin: 0; padding: 48px 20px; }
    .box { max-width: 440px; margin: 0 auto; background: #fff; border: 1px solid #d9d2c7; border-radius: 12px; padding: 24px; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { color: #4a5568; font-size: 14px; line-height: 1.5; margin: 0; }
  </style>
</head>
<body>
  <div class="box">
    <h1>Podium code unavailable</h1>
    <p>${safeMsg}</p>
  </div>
</body>
</html>`;
}

function renderStatusPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Relay</title>
  <style>
    body { font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8f7f4; color: #14213d; margin: 0; padding: 48px 20px; }
    .box { max-width: 420px; margin: 0 auto; background: #fff; border: 1px solid #d9d2c7; border-radius: 12px; padding: 24px; }
    .ok { display: inline-block; padding: 3px 10px; border-radius: 999px; background: #edf7f2; color: #2d7a5e; font-size: 12px; font-weight: 700; }
    p { color: #4a5568; font-size: 13.5px; line-height: 1.5; margin: 12px 0 0; }
  </style>
</head>
<body>
  <div class="box">
    <div class="ok">● Online</div>
    <p>Private presentation relay. Active sessions require presenter authorization.</p>
  </div>
</body>
</html>`;
}
