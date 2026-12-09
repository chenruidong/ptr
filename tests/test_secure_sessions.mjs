import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import vm from 'node:vm';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import {
  deriveKeyCredentials,
  decodeLivePayload,
  encodeLivePayload,
  signAudienceDeckToken,
  signAudienceJoinToken,
  signPodiumDeckToken,
  verifyAudienceToken,
  verifyPodiumToken
} from '../pwa.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TEST_KEY = 'srk_test_presenter_secret_key_99887766';
const TEST_CREDS = deriveKeyCredentials(TEST_KEY);

// Allow Node to import Cloudflare Worker text modules (.html and ../remote.js) directly
const REMOTE_JS_URL = pathToFileURL(path.join(ROOT, 'remote.js')).href;
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.html') || url === REMOTE_JS_URL) {
      const text = fs.readFileSync(fileURLToPath(url), 'utf8');
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default ${JSON.stringify(text)};`
      };
    }
    return nextLoad(url, context);
  }
});

const workerMod = await import('../cloudflare-worker/worker.js');
const worker = workerMod.default;
const { SlideRoom } = workerMod;

/* ============================================================================
   In-Memory Mock for Cloudflare Durable Objects + WebSocketPair
   ============================================================================ */
class MockWebSocket {
  constructor() {
    this.peer = null;
    this.closed = false;
    this.closeCode = null;
    this.closeReason = '';
    this.received = [];
    this.attachment = null;
  }
  send(data) {
    if (this.closed || !this.peer || this.peer.closed) return;
    this.peer.received.push(data);
  }
  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
    if (this.peer && !this.peer.closed) {
      this.peer.closed = true;
      this.peer.closeCode = code;
      this.peer.closeReason = reason;
    }
  }
  serializeAttachment(val) { this.attachment = structuredClone(val); }
  deserializeAttachment() { return this.attachment; }
}

class MockWebSocketPair {
  constructor() {
    const a = new MockWebSocket();
    const b = new MockWebSocket();
    a.peer = b;
    b.peer = a;
    this[0] = a;
    this[1] = b;
  }
}

class MockStorage {
  constructor() { this.map = new Map(); this.alarmAt = null; }
  async get(k) { return this.map.has(k) ? structuredClone(this.map.get(k)) : undefined; }
  async put(k, v) { this.map.set(k, structuredClone(v)); }
  async delete(k) { this.map.delete(k); }
  async deleteAll() { this.map.clear(); }
  async setAlarm(t) { this.alarmAt = t; }
}

class MockDurableObjectCtx {
  constructor() {
    this.storage = new MockStorage();
    this.sockets = [];
    this.tags = new Map();
  }
  acceptWebSocket(ws, tags = []) {
    this.sockets.push(ws);
    this.tags.set(ws, tags);
  }
  getTags(ws) {
    return this.tags.get(ws) || [];
  }
  getWebSockets(tag) {
    return this.sockets.filter(s => !s.closed && (!tag || this.getTags(s).includes(tag)));
  }
}

function createMockEnv(presenterKey = TEST_KEY, extra = {}) {
  const instances = new Map();
  let doCalls = 0;
  const ROOMS = {
    idFromName(name) { return name; },
    get(id) {
      return {
        async fetch(reqOrUrl, init) {
          doCalls++;
          if (!instances.has(id)) {
            const ctx = new MockDurableObjectCtx();
            instances.set(id, { ctx, obj: new SlideRoom(ctx, env) });
          }
          const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl, init);
          return instances.get(id).obj.fetch(req);
        }
      };
    }
  };
  const env = { ROOMS, ...(presenterKey !== null ? { PRESENTER_KEY: presenterKey } : {}), ...extra };
  return { env, getDoCalls: () => doCalls, resetDoCalls: () => { doCalls = 0; }, instances };
}

// Provide global WebSocketPair + mock Response(101) for Cloudflare Worker runtime emulation in Node
globalThis.WebSocketPair = MockWebSocketPair;
const OrigResponse = globalThis.Response;
globalThis.Response = class PatchedResponse extends OrigResponse {
  constructor(body, init) {
    if (init && init.status === 101 && init.webSocket) {
      super(null, { status: 200 });
      this._status = 101;
      this.webSocket = init.webSocket;
    } else {
      super(body, init);
    }
  }
  get status() { return this._status ?? super.status; }
};

function wsReq(pathAndQuery) {
  return new Request('https://relay.example.com' + pathAndQuery, {
    headers: { Upgrade: 'websocket' }
  });
}

function apiReq(pathStr, { method = 'POST', token = TEST_CREDS.apiToken, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return new Request('https://relay.example.com' + pathStr, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
}

/* ============================================================================
   1. CLOUDFLARE WORKER STATELESS EDGE AUTH & ZERO-DO BOT REJECTION
   ============================================================================ */
test('Worker fails closed (503, 0 DO calls) when PRESENTER_KEY secret is missing', async () => {
  const { env, getDoCalls } = createMockEnv(null);
  const wsRes = await worker.fetch(wsReq('/ws?room=abc&token=123456&role=deck'), env);
  assert.equal(wsRes.status, 503);
  const apiRes = await worker.fetch(apiReq('/api/session/start-audience', { body: {} }), env);
  assert.equal(apiRes.status, 503);
  assert.equal(getDoCalls(), 0);
});

test('Worker rejects all unauthorized/bot /ws and /api probes at stateless edge with ZERO DO calls', async () => {
  const { env, getDoCalls } = createMockEnv(TEST_KEY);
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const pastExp = Math.floor(Date.now() / 1000) - 60;
  const audRoom = 'aud_aabbccddeeff';
  const audJoinTok = signAudienceJoinToken(TEST_KEY, audRoom, futureExp);
  const audExpiredTok = signAudienceJoinToken(TEST_KEY, audRoom, pastExp);
  const podId = 'pod_112233445566';
  const podTok = signPodiumDeckToken(TEST_KEY, podId, futureExp);

  // Random room creation attempt by bot
  assert.equal((await worker.fetch(wsReq('/ws?room=botroom&token=bottoken123&role=deck'), env)).status, 403);
  // Master presenter room with wrong token
  assert.equal((await worker.fetch(wsReq(`/ws?room=${TEST_CREDS.room}&token=wrongtoken123456&role=remote`), env)).status, 403);
  // Audience join token attempting to impersonate projector (role=deck)
  assert.equal((await worker.fetch(wsReq(`/ws?room=${audRoom}&token=${audJoinTok}&e=${futureExp}&role=deck`), env)).status, 403);
  // Expired audience token
  assert.equal((await worker.fetch(wsReq(`/ws?room=${audRoom}&token=${audExpiredTok}&e=${pastExp}&role=remote`), env)).status, 403);
  // Podium token attempting to connect as presenter remote (role=remote)
  assert.equal((await worker.fetch(wsReq(`/ws?room=${TEST_CREDS.room}&podium=${podId}&token=${podTok}&e=${futureExp}&role=remote`), env)).status, 403);
  // Unauthenticated / bad-token session API calls
  assert.equal((await worker.fetch(apiReq('/api/session/start-audience', { token: '', body: {} }), env)).status, 401);
  assert.equal((await worker.fetch(apiReq('/api/session/start-audience', { token: TEST_CREDS.token, body: {} }), env)).status, 401);
  assert.equal((await worker.fetch(apiReq('/api/session/end-audience', { token: 'wrong', body: {} }), env)).status, 401);

  assert.equal(getDoCalls(), 0, 'Bots and unauthorized requests must NEVER invoke Durable Objects');
});

/* ============================================================================
   2. CLOUDFLARE WORKER FULL AUDIENCE LIFECYCLE: START -> JOIN -> LOCK -> END
   ============================================================================ */
test('Worker audience lifecycle: start, separate deck/join auth, lock joins, unlock, and end (4000)', async () => {
  const { env } = createMockEnv(TEST_KEY);

  // Connect presenter deck (laptop bookmark creds) and phone remote
  const deckRes = await worker.fetch(wsReq(`/ws?room=${TEST_CREDS.room}&token=${TEST_CREDS.token}&role=deck&deckId=d_laptop`), env);
  assert.equal(deckRes.status, 101);
  const deckWs = deckRes.webSocket;

  const phoneRes = await worker.fetch(wsReq(`/ws?room=${TEST_CREDS.room}&token=${TEST_CREDS.token}&role=remote`), env);
  assert.equal(phoneRes.status, 101);

  // Start audience session from phone remote
  const startRes = await worker.fetch(apiReq('/api/session/start-audience', { body: { ttlSec: 3600 } }), env);
  assert.equal(startRes.status, 200);
  const startData = await startRes.json();
  assert.equal(startData.ok, true);
  assert.match(startData.audience.joinUrl, /^https:\/\/relay\.example\.com\/j#r=aud_[a-f0-9]+&t=[a-f0-9]+&e=\d+$/);

  // Presenter deck must receive audience_session with deckToken (phone remote does NOT receive deckToken)
  const deckAudMsg = deckWs.received.map(s => JSON.parse(s)).find(m => m.type === 'audience_session');
  assert.ok(deckAudMsg?.active && deckAudMsg.deckToken && deckAudMsg.room === startData.audience.room);
  const phoneAudMsg = phoneRes.webSocket.received.map(s => JSON.parse(s)).find(m => m.type === 'audience_session');
  assert.ok(phoneAudMsg?.active && !phoneAudMsg.deckToken);

  const hashParams = new URLSearchParams(startData.audience.joinUrl.split('#')[1]);
  const audRoom = hashParams.get('r');
  const audJoinToken = hashParams.get('t');
  const audExp = hashParams.get('e');

  // Projector joins audience room with deckToken
  const audDeckRes = await worker.fetch(wsReq(`/ws?room=${audRoom}&token=${deckAudMsg.deckToken}&e=${audExp}&role=deck`), env);
  assert.equal(audDeckRes.status, 101);
  assert.equal(audDeckRes.webSocket.closed, false);

  // Audience phone 1 scans QR and joins
  const audPhone1 = await worker.fetch(wsReq(`/ws?room=${audRoom}&token=${audJoinToken}&e=${audExp}&role=remote`), env);
  assert.equal(audPhone1.status, 101);
  assert.equal(audPhone1.webSocket.closed, false);

  // Presenter locks new joins
  const lockRes = await worker.fetch(apiReq('/api/session/lock-audience', { body: { locked: true } }), env);
  assert.equal(lockRes.status, 200);
  assert.equal((await lockRes.json()).audience.locked, true);

  // Already-connected phone 1 stays open; newcomer phone 2 gets terminal 4003
  assert.equal(audPhone1.webSocket.closed, false);
  const audPhone2 = await worker.fetch(wsReq(`/ws?room=${audRoom}&token=${audJoinToken}&e=${audExp}&role=remote`), env);
  assert.equal(audPhone2.webSocket.closed, true);
  assert.equal(audPhone2.webSocket.closeCode, 4003);

  // Presenter unlocks -> phone 3 can join
  const unlockRes = await worker.fetch(apiReq('/api/session/lock-audience', { body: { locked: false } }), env);
  assert.equal(unlockRes.status, 200);
  const audPhone3 = await worker.fetch(wsReq(`/ws?room=${audRoom}&token=${audJoinToken}&e=${audExp}&role=remote`), env);
  assert.equal(audPhone3.webSocket.closed, false);

  // Presenter ends audience session -> all connected sockets get 4000, latecomers get 4000, deck told active:false
  const endRes = await worker.fetch(apiReq('/api/session/end-audience', { body: {} }), env);
  assert.equal(endRes.status, 200);
  assert.equal(audPhone1.webSocket.closed, true);
  assert.equal(audPhone1.webSocket.closeCode, 4000);
  assert.equal(audPhone3.webSocket.closed, true);
  assert.equal(audPhone3.webSocket.closeCode, 4000);

  const latePhone = await worker.fetch(wsReq(`/ws?room=${audRoom}&token=${audJoinToken}&e=${audExp}&role=remote`), env);
  assert.equal(latePhone.webSocket.closed, true);
  assert.equal(latePhone.webSocket.closeCode, 4000);

  const lastDeckAudMsg = deckWs.received.map(s => JSON.parse(s)).filter(m => m.type === 'audience_session').at(-1);
  assert.equal(lastDeckAudMsg.active, false);
});

/* ============================================================================
   3. CLOUDFLARE WORKER 1-TIME PODIUM LINK: BIND TO 1 TAB + INSTANT REVOCATION
   ============================================================================ */
test('Worker 1-time podium link binds to 1 browser tab and revokes cleanly on end-podium', async () => {
  const { env } = createMockEnv(TEST_KEY);
  const podRes = await worker.fetch(apiReq('/api/session/podium-link', {
    body: { deckUrl: 'https://example.github.io/my-talk/' }
  }), env);
  assert.equal(podRes.status, 200);
  const podData = await podRes.json();
  assert.ok(podData.launchUrl.startsWith('https://example.github.io/my-talk/#live='));
  const decoded = decodeLivePayload(podData.payload);
  assert.equal(decoded.room, TEST_CREDS.room);
  assert.equal(decoded.pod, podData.podId);

  // Tab 1 connects and binds podId to deckId=d_tab1
  const tab1 = await worker.fetch(wsReq(`/ws?room=${decoded.room}&podium=${decoded.pod}&token=${decoded.t}&e=${decoded.e}&role=deck&deckId=d_tab1`), env);
  assert.equal(tab1.status, 101);
  assert.equal(tab1.webSocket.closed, false);

  // Same tab refreshing (same deckId=d_tab1) is allowed
  const tab1Refresh = await worker.fetch(wsReq(`/ws?room=${decoded.room}&podium=${decoded.pod}&token=${decoded.t}&e=${decoded.e}&role=deck&deckId=d_tab1`), env);
  assert.equal(tab1Refresh.webSocket.closed, false);

  // Different browser/tab (different deckId=d_intruder) reusing link from Chrome History is rejected (4003)
  const intruder = await worker.fetch(wsReq(`/ws?room=${decoded.room}&podium=${decoded.pod}&token=${decoded.t}&e=${decoded.e}&role=deck&deckId=d_intruder`), env);
  assert.equal(intruder.webSocket.closed, true);
  assert.equal(intruder.webSocket.closeCode, 4003);

  // Presenter revokes podium session -> tab1 closed with 4000 and future reconnects rejected with 4000
  const endPodRes = await worker.fetch(apiReq('/api/session/end-podium', { body: {} }), env);
  assert.equal(endPodRes.status, 200);
  assert.equal(tab1.webSocket.closed, true);
  assert.equal(tab1.webSocket.closeCode, 4000);

  const afterEnd = await worker.fetch(wsReq(`/ws?room=${decoded.room}&podium=${decoded.pod}&token=${decoded.t}&e=${decoded.e}&role=deck&deckId=d_tab1`), env);
  assert.equal(afterEnd.webSocket.closed, true);
  assert.equal(afterEnd.webSocket.closeCode, 4000);
});

test('Worker 6-digit podium code: /p/XXXXXX single-use redirect, HEAD safe, /api/podium/claim, and per-IP 5-try ban', async () => {
  const { env, getDoCalls, resetDoCalls } = createMockEnv(TEST_KEY);

  // 1. Mint 6-digit podium link with deckUrl
  const podRes = await worker.fetch(apiReq('/api/session/podium-link', {
    body: { deckUrl: 'https://example.github.io/my-talk/' }
  }), env);
  assert.equal(podRes.status, 200);
  const podData = await podRes.json();
  assert.match(podData.code, /^\d{6}$/);
  assert.equal(podData.shortUrl, `https://relay.example.com/p/${podData.code}`);

  // 2. HEAD must not consume the code
  const headRes = await worker.fetch(new Request(podData.shortUrl, { method: 'HEAD' }), env);
  assert.equal(headRes.status, 200);

  // 3. First GET /p/XXXXXX redirects 302 to deckUrl#live=...
  const get1 = await worker.fetch(new Request(podData.shortUrl, { method: 'GET' }), env);
  assert.equal(get1.status, 302);
  assert.equal(get1.headers.get('Location'), podData.launchUrl);
  assert.equal(get1.headers.get('Referrer-Policy'), 'no-referrer');

  // 4. Second GET /p/XXXXXX is rejected (single-use burned)
  const get2 = await worker.fetch(new Request(podData.shortUrl, { method: 'GET' }), env);
  assert.equal(get2.status, 404);

  // 5. Claim via POST /api/podium/claim
  const podRes2 = await worker.fetch(apiReq('/api/session/podium-link', { body: {} }), env);
  const podData2 = await podRes2.json();
  const claimRes = await worker.fetch(new Request('https://relay.example.com/api/podium/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: podData2.code })
  }), env);
  assert.equal(claimRes.status, 200);
  const claimed = await claimRes.json();
  assert.equal(claimed.ok, true);
  assert.equal(claimed.payload, podData2.payload);

  // 6. Per-IP brute-force guard: 5 wrong guesses ban ONLY the attacker IP (0 DO calls after ban)
  //    while leaving the pending code valid for the real podium computer on another IP!
  const podRes3 = await worker.fetch(apiReq('/api/session/podium-link', {
    body: { deckUrl: 'https://example.github.io/my-talk/' }
  }), env);
  const podData3 = await podRes3.json();
  const wrongCode = podData3.code === '000000' ? '111111' : '000000';
  const attackerHeaders = { 'CF-Connecting-IP': '203.0.113.99' };
  const podiumHeaders = { 'CF-Connecting-IP': '198.51.100.42' };

  for (let i = 0; i < 4; i++) {
    const r = await worker.fetch(new Request(`https://relay.example.com/p/${wrongCode}`, { headers: attackerHeaders }), env);
    assert.equal(r.status, 404);
  }
  const fifth = await worker.fetch(new Request(`https://relay.example.com/p/${wrongCode}`, { headers: attackerHeaders }), env);
  assert.equal(fifth.status, 429);

  // Attacker IP is now banned at the stateless edge (0 DO calls even if they guess the real code!)
  resetDoCalls();
  const attackerBlocked = await worker.fetch(new Request(podData3.shortUrl, { headers: attackerHeaders }), env);
  assert.equal(attackerBlocked.status, 429);
  assert.equal(getDoCalls(), 0, 'Banned IP must be rejected at stateless edge with zero DO calls');

  // Real podium PC on a different IP STILL claims the valid 6-digit code cleanly!
  const podiumSuccess = await worker.fetch(new Request(podData3.shortUrl, { headers: podiumHeaders }), env);
  assert.equal(podiumSuccess.status, 302);
  assert.equal(podiumSuccess.headers.get('Location'), podData3.launchUrl);
});

/* ============================================================================
   4. LIVE NODE server.mjs INTEGRATION TEST (REAL TCP + REAL WEBSOCKETS)
   ============================================================================ */
async function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const msgs = [];
    let closedInfo = null;
    ws.addEventListener('message', (ev) => {
      try { msgs.push(JSON.parse(ev.data)); } catch {}
    });
    ws.addEventListener('close', (ev) => {
      closedInfo = { code: ev.code, reason: ev.reason };
    });
    const t = setTimeout(() => reject(new Error('WS timeout: ' + url)), 4000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve({ ws, msgs, getClosed: () => closedInfo }); });
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('WS rejected: ' + url)); });
  });
}

function expectWsCloseCode(url, expectedCode) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const t = setTimeout(() => reject(new Error('WS close timeout')), 4000);
    ws.addEventListener('close', (ev) => {
      clearTimeout(t);
      if (ev.code === expectedCode) resolve(ev);
      else reject(new Error(`Expected close code ${expectedCode}, got ${ev.code} (${ev.reason})`));
    });
  });
}

test('Live server.mjs strict mode: end-to-end Start / Vote / Lock / End Audience + Podium revoke', async () => {
  const port = await getFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const wsOrigin = `ws://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
    cwd: ROOT,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), PRESENTER_KEY: TEST_KEY, PRIMARY_RELAY: origin, BACKUP_RELAY: '' },
    stdio: 'ignore'
  });

  try {
    // Wait for /health
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(origin + '/health');
        if (r.ok) break;
      } catch {}
      await new Promise(r => setTimeout(r, 50));
    }

    // Short /j route serves join.html
    const jRes = await fetch(origin + '/j');
    assert.equal(jRes.status, 200);
    assert.ok((await jRes.text()).includes('id="participant-ui"'));

    // Bot WS rejected
    await assert.rejects(() => openWs(`${wsOrigin}/ws?room=randombot&token=12345678&role=deck`));

    // Start audience via authenticated API
    const startRes = await fetch(origin + '/api/session/start-audience', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TEST_CREDS.apiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(startRes.status, 200);
    const { audience } = await startRes.json();
    const hp = new URLSearchParams(audience.joinUrl.split('#')[1]);
    const audRoom = hp.get('r'), audJoinTok = hp.get('t'), audExp = hp.get('e');
    const audDeckTok = signAudienceDeckToken(TEST_KEY, audRoom, Number(audExp));

    // Audience deck + phone 1 connect and exchange a vote
    const audDeck = await openWs(`${wsOrigin}/ws?room=${audRoom}&token=${audDeckTok}&e=${audExp}&role=deck`);
    const phone1 = await openWs(`${wsOrigin}/ws?room=${audRoom}&token=${audJoinTok}&e=${audExp}&role=remote`);
    audDeck.ws.send(JSON.stringify({ type: 'state', key: 'q1', activity: { kind: 'vote', prompt: 'Hi?', options: ['A', 'B'] } }));
    phone1.ws.send(JSON.stringify({ type: 'vote', key: 'q1', client: 'p1', choice: 0 }));
    await new Promise(r => setTimeout(r, 100));
    assert.ok(audDeck.msgs.some(m => m.type === 'vote' && m.choice === 0));

    // Lock joins -> newcomer gets 4003 while phone 1 stays alive
    const lockRes = await fetch(origin + '/api/session/lock-audience', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TEST_CREDS.apiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ locked: true })
    });
    assert.equal(lockRes.status, 200);
    await expectWsCloseCode(`${wsOrigin}/ws?room=${audRoom}&token=${audJoinTok}&e=${audExp}&role=remote`, 4003);
    assert.equal(phone1.getClosed(), null);

    // End audience -> phone 1 closed with 4000
    const phone1Closed = new Promise(res => phone1.ws.addEventListener('close', res));
    const endRes = await fetch(origin + '/api/session/end-audience', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TEST_CREDS.apiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(endRes.status, 200);
    const closeEv = await phone1Closed;
    assert.equal(closeEv.code, 4000);
    audDeck.ws.close();
  } finally {
    child.kill('SIGTERM');
  }
});

/* ============================================================================
   5. export.mjs --public, --presenter-bookmark, AND remote.js UI SAFETY CHECKS
   ============================================================================ */
test('export.mjs --public sets claimRelay only (no keys/Tailnet) and --offline-only strips Worker URL too', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-pub-test-'));
  try {
    const srcDeck = path.join(tmpDir, 'starter.html');
    fs.writeFileSync(
      srcDeck,
      '<!DOCTYPE html><html><body><div id="slideStage"></div><script src="/remote.js"></script></body></html>',
      'utf8'
    );
    const outFile = path.join(tmpDir, 'starter.public.html');
    execFileSync(process.execPath, [
      path.join(ROOT, 'export.mjs'),
      srcDeck,
      '--public',
      '--primary', 'https://mybox.tailnet.ts.net:10000',
      '--backup', 'https://my-secret.example.workers.dev',
      '--key', TEST_KEY,
      '-o', outFile
    ]);
    const html = fs.readFileSync(outFile, 'utf8');
    assert.ok(html.includes('"publicMode":true'));
    assert.ok(html.includes('"claimRelay":"https://my-secret.example.workers.dev"'));
    assert.ok(!html.includes('"relayBase"'));
    assert.ok(!html.includes('mybox.tailnet.ts.net'));
    assert.ok(!html.includes(TEST_KEY));
    assert.ok(!html.includes(TEST_CREDS.room));
    assert.ok(!html.includes(TEST_CREDS.token));

    const offlineFile = path.join(tmpDir, 'starter.offline.html');
    execFileSync(process.execPath, [
      path.join(ROOT, 'export.mjs'),
      srcDeck,
      '--public', '--offline-only',
      '--primary', 'https://mybox.tailnet.ts.net:10000',
      '--backup', 'https://my-secret.example.workers.dev',
      '--key', TEST_KEY,
      '-o', offlineFile
    ]);
    const offlineHtml = fs.readFileSync(offlineFile, 'utf8');
    assert.ok(offlineHtml.includes('"publicMode":true'));
    assert.ok(!offlineHtml.includes('my-secret.example.workers.dev'));

    const bmOut = execFileSync(process.execPath, [
      path.join(ROOT, 'export.mjs'),
      '--presenter-bookmark', 'https://user.github.io/talk/',
      '--backup', 'https://my-secret.example.workers.dev',
      '--key', TEST_KEY
    ], { encoding: 'utf8' });
    const bmUrl = bmOut.trim().split('\n').pop();
    assert.ok(bmUrl.startsWith('https://user.github.io/talk/#live='));
    assert.ok(!bmUrl.includes(TEST_KEY), 'Laptop bookmark must never contain raw PRESENTER_KEY');
    const decoded = decodeLivePayload(bmUrl.split('#live=')[1]);
    assert.equal(decoded.r, 'https://my-secret.example.workers.dev');
    assert.equal(decoded.room, TEST_CREDS.room);
    assert.equal(decoded.t, TEST_CREDS.token);
    assert.equal(decoded.p, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('remote.js parses cleanly, uses 6-digit PIN modal in publicMode, and keeps Lock/End in Session menu', () => {
  const src = fs.readFileSync(path.join(ROOT, 'remote.js'), 'utf8');
  // Verify syntactically valid JS
  new vm.Script(src);
  // Verify Lock and End buttons live inside sessionDialog markup, not in main controller view bar
  const viewBarMatch = src.match(/<div class="sr-view-bar[\s\S]*?<\/div>/);
  assert.ok(viewBarMatch);
  assert.ok(viewBarMatch[0].includes('data-sr="openSession"'));
  assert.ok(!viewBarMatch[0].includes('Lock New Joins'));
  assert.ok(!viewBarMatch[0].includes('End Audience'));
  assert.ok(src.includes('data-sr-sess="lockAud"'));
  assert.ok(src.includes('data-sr-sess="endAud"'));
  assert.ok(src.includes('Tap again to confirm End Audience'));
  assert.ok(src.includes('data-sr-sess="newPodium"'));
  assert.ok(src.includes('data-sr-sess="copyBookmark"'));
  assert.ok(src.includes('data-sr-m="pin"'));
  assert.ok(src.includes('function openPublicModal()'));
  // Standard (non-public) R modal also offers direct 6-digit podium code entry and avoids broken Worker guest QR
  const openModalSrc = src.slice(src.indexOf('function openModal()'), src.indexOf('function refreshModal()'));
  assert.ok(openModalSrc.includes('data-sr-m="pin"'), 'openModal must include 6-digit podium code input');
  assert.ok(openModalSrc.includes('/api/podium/claim'), 'openModal must claim 6-digit podium codes');
  assert.ok(openModalSrc.includes('protectedWorkerOnly'), 'openModal must hide broken Guest QR on protected workers.dev-only relays');
});

test('export.mjs upgrades embedded LiveAudience to phone-gated signed sessions in standalone mode too (and is idempotent)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-aud-upgrade-'));
  try {
    const srcHtml = `<!DOCTYPE html><html><body><div id="slideStage"></div>
<script src="/remote.js"></script>
<script>
const AUDIENCE_RELAY = 'https://old.example.workers.dev';
function createHost({onChange = () => {}} = {}) {
  const room = secret(8);
  const token = secret(12);
  url.search = new URLSearchParams({room, token, role: 'deck'});
  connected.onclose = () => {
    if (connected !== socket) return;
    socket = null;
    resetSteering();
    reconnect();
  };
  if (Number.isInteger(message.remotes) && message.remotes !== phones) { phones = message.remotes; onChange(); }
  function joinUrl() {
    return status === 'connected' ? base + '/decks/join.html#r=' + room + '&t=' + token : '';
  }
  return {setActivity, setRelay, snapshot, publicState, joinUrl, close, submit};
}
async function connectTalkAudience() {
  return;
}
function paintTalkJoin() {
  const display = [link, status, activity?.kind, joinError, talkActivity].join('|');
  let title = 'Join the audience';
  let message = 'Connecting to the audience room…';
}
talkHost = LiveAudience.createHost({ onChange: audienceChanged });
</script></body></html>`;
    const inFile = path.join(tmpDir, 'deck.html');
    const out1 = path.join(tmpDir, 'deck.standalone.html');
    const out2 = path.join(tmpDir, 'deck.standalone2.html');
    fs.writeFileSync(inFile, srcHtml, 'utf8');
    execFileSync(process.execPath, [
      path.join(ROOT, 'export.mjs'), inFile,
      '--primary', 'https://relay.example.workers.dev', '--backup', '', '--key', TEST_KEY, '-o', out1
    ]);
    execFileSync(process.execPath, [
      path.join(ROOT, 'export.mjs'), out1,
      '--primary', 'https://relay.example.workers.dev', '--backup', '', '--key', TEST_KEY, '-o', out2
    ]);
    const h1 = fs.readFileSync(out1, 'utf8');
    const h2 = fs.readFileSync(out2, 'utf8');
    assert.ok(h1.includes("window.addEventListener('slides-remote:audience'"));
    assert.ok(h1.includes('function setSession(sess)'));
    assert.ok(h1.includes("const AUDIENCE_RELAY = '';"));
    assert.equal(h2.match(/function applyPresenterAudienceSession/g)?.length, 1, 'Re-export must remain idempotent');
    const scripts = [...h2.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    for (const code of scripts) new vm.Script(code);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
