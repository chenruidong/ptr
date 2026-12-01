/**
 * Cloudflare Worker + Durable Object relay & persistent iOS PWA for slides-remote.
 *
 * Uses SQLite-backed Durable Objects + WebSocket Hibernation API (supported on
 * the Cloudflare Workers Free plan). Protocol-identical to ../server.mjs,
 * supporting both per-session QR pairing and persistent-key multi-deck auto-pairing.
 *
 * Deploy:
 *   cd cloudflare-worker
 *   npx wrangler login
 *   npx wrangler deploy
 */

import audiencePage from './join.html';
import boostAudienceDeck from '../audience/export/index.html';
import remoteScript from '../remote.js';
import {
  ICON_PNG_BYTES,
  renderManifest,
  renderMobileControllerPage,
  renderServiceWorker
} from '../pwa.mjs';

const ROOM_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': '*'
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (url.pathname === '/decks/join.html' || url.pathname === '/decks/boost-audience.html') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { ...corsHeaders, Allow: 'GET, HEAD, OPTIONS' } });
      }
      const html = url.pathname === '/decks/join.html' ? audiencePage : boostAudienceDeck;
      return new Response(request.method === 'HEAD' ? null : html, {
        headers: { ...corsHeaders, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
      });
    }

    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true, relay: 'cloudflare-worker' }), {
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders }
      });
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

    if (url.pathname === '/ws') {
      const roomId = (url.searchParams.get('room') || '').trim();
      const token = (url.searchParams.get('token') || '').trim();
      if (!roomId || token.length < 6 || roomId.length > 32) {
        return new Response('Missing or invalid room/token', { status: 400 });
      }
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }
      const id = env.ROOMS.idFromName(roomId);
      const stub = env.ROOMS.get(id);
      return stub.fetch(request);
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
      return new Response(renderStatusPage(url.origin), {
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      });
    }

    return new Response('Not found', { status: 404 });
  }
};

/* ============================================================================
   DURABLE OBJECT: SlideRoom (WebSocket Hibernation API + Multi-Deck Routing)
   ============================================================================ */
function randomDeckId() {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return 'd_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export class SlideRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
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
          connectedAt: Number(meta.connectedAt) || 0,
          updatedAt
        });
      }
    }
    return Array.from(byId.values()).sort((a, b) => (b.updatedAt - a.updatedAt) || (b.connectedAt - a.connectedAt));
  }

  async fetch(request) {
    const url = new URL(request.url);
    const token = (url.searchParams.get('token') || '').trim();
    const role = url.searchParams.get('role') === 'remote' ? 'remote' : 'deck';

    const storedToken = await this.ctx.storage.get('token');
    if (storedToken && storedToken !== token) {
      return new Response('Invalid room token', { status: 403 });
    }
    if (!storedToken) {
      await this.ctx.storage.put('token', token);
    }
    await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Tag the server socket with its role so hibernation preserves membership
    this.ctx.acceptWebSocket(server, [role]);
    const now = Date.now();
    if (role === 'deck') {
      const deckId = (url.searchParams.get('deckId') || '').trim().slice(0, 40) || randomDeckId();
      const deckTitle = (url.searchParams.get('deckTitle') || '').trim().slice(0, 120);
      this.setSocketMeta(server, {
        role: 'deck',
        deckId,
        deckTitle,
        slideTitle: '',
        index: null,
        total: null,
        connectedAt: now,
        updatedAt: now
      });
    } else {
      this.setSocketMeta(server, { role: 'remote', connectedAt: now });
    }

    this.broadcastPresence();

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

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string') return;
    let msg;
    try { msg = JSON.parse(message); } catch { return; }

    const tags = this.ctx.getTags(ws);
    const role = tags.includes('remote') ? 'remote' : 'deck';

    if (role === 'deck') {
      const meta = this.getSocketMeta(ws);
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
      if (enrichedMsg && enrichedMsg.type === 'state') {
        await this.ctx.storage.put('state:' + deckId, outText);
        await this.ctx.storage.put('lastState', outText);
      }
      for (const r of this.ctx.getWebSockets('remote')) {
        try { r.send(outText); } catch {}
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
    try { ws.close(code || 1000, reason || ''); } catch { try { ws.close(); } catch {} }
    await this.cleanupDeckStorage(ws);
    this.broadcastPresence(ws);
  }

  async webSocketError(ws) {
    try { ws.close(); } catch {}
    await this.cleanupDeckStorage(ws);
    this.broadcastPresence(ws);
  }

  async alarm() {
    if (this.ctx.getWebSockets().length === 0) {
      await this.ctx.storage.deleteAll();
    } else {
      await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
    }
  }

  broadcastPresence(excludeWs = null) {
    const deckList = this.buildDeckList(excludeWs);
    const remotes = this.ctx.getWebSockets('remote').filter(s => s !== excludeWs).length;
    const payload = JSON.stringify({ type: 'presence', decks: deckList.length, remotes, deckList });
    for (const sock of this.ctx.getWebSockets()) {
      if (sock === excludeWs) continue;
      try { sock.send(payload); } catch {}
    }
  }
}

/* ============================================================================
   STATUS PAGE (/)
   ============================================================================ */
function renderStatusPage(origin) {
  const safeOrigin = String(origin ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>slides-remote Cloudflare Relay</title>
  <style>
    body { font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8f7f4; color: #14213d; margin: 0; padding: 48px 20px; }
    .box { max-width: 620px; margin: 0 auto; background: #fff; border: 1.5px solid #d9d2c7; border-radius: 14px; padding: 28px; }
    h1 { margin: 0 0 8px; font-size: 24px; }
    p { color: #4a5568; line-height: 1.6; font-size: 14px; }
    code { font-family: ui-monospace, Menlo, Consolas, monospace; background: #ece8e1; padding: 3px 6px; border-radius: 5px; color: #14213d; font-size: 13px; }
    .ok { display: inline-block; padding: 3px 10px; border-radius: 999px; background: #edf7f2; color: #2d7a5e; font-size: 12px; font-weight: 700; margin-bottom: 12px; }
    .cta { display: inline-block; margin-top: 12px; padding: 11px 18px; border-radius: 10px; background: #1d5ca8; color: #fff; text-decoration: none; font-weight: 700; font-size: 14px; }
  </style>
</head>
<body>
  <div class="box">
    <div class="ok">● Relay Online</div>
    <h1>slides-remote Relay</h1>
    <p>This Cloudflare Worker relays slide navigation, touchpad laser pointer coordinates, and speaker notes between any HTML presentation and your phone — even when your home/lab Tailnet machine is offline.</p>
    <p><strong>Saved Phone App (no QR needed):</strong> Open <a href="/app"><code>${safeOrigin}/app</code></a> on your iPhone, tap <strong>Share → Add to Home Screen</strong>, and enter your persistent private key once.</p>
    <p><strong>Ad-hoc QR Pairing:</strong> Open any presentation HTML in a browser, press <code>R</code>, paste <code>${safeOrigin}</code> into <strong>Relay URL</strong> (or <strong>Backup Relay</strong>), and scan the QR code.</p>
    <a class="cta" href="/app">Open Presenter Remote App →</a>
  </div>
</body>
</html>`;
}
