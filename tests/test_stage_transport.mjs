// Run with node --test tests/test_stage_transport.mjs (Node 24+).
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import net from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { registerHooks } from 'node:module';
import { deriveKeyCredentials, renderServiceWorker } from '../pwa.mjs';

const script = new URL('../remote.js', import.meta.url);
registerHooks({
  load(url, context, next) {
    if (url !== script.href && !url.endsWith('.html')) return next(url, context);
    return { shortCircuit: true, format: 'module', source: 'export default ""' };
  }
});
const { SlideRoom } = await import('../cloudflare-worker/worker.js');

test('room forwards state before the atomic snapshot settles and keeps keepalives private', async () => {
  const gate = Promise.withResolvers();
  const writes = [], output = [], replies = [];
  const remote = { send: s => output.push(s) };
  const deck = {
    send: s => replies.push(s),
    deserializeAttachment: () => ({ role: 'deck', deckId: 'test' })
  };
  const room = new SlideRoom({
    getTags: ws => ws === deck ? ['deck'] : ['remote'],
    getWebSockets: tag => tag === 'remote' ? [remote] : [deck],
    storage: { put(batch) { writes.push(batch); return gate.promise; } }
  }, {});
  const persist = room.webSocketMessage(deck, JSON.stringify({ type: 'state', index: 2 }));
  assert.equal(output.length, 1);
  assert.deepEqual(writes, [{ 'state:test': output[0], lastState: output[0] }]);
  await room.webSocketMessage(deck, 'ping');
  await room.webSocketMessage(deck, '{"type":"ping","ts":42}');
  assert.deepEqual(replies, ['pong', '{"type":"pong","ts":42}']);
  assert.equal(output.length, 1);
  assert.equal(writes.length, 1);
  gate.resolve();
  await persist;
});

function shellWorker(fetch, cache, options) {
  const handlers = new Map();
  const caches = {
    open: async () => cache,
    match: req => cache.match(req),
    keys: async () => ['unrelated', 'slides-remote-pwa-v4', 'slides-remote-pwa-v5'],
    delete: async key => cache.deleted.push(key)
  };
  vm.runInNewContext(renderServiceWorker(options), {
    self: { location: new URL('https://stage.test'), clients: { claim() {} },
      addEventListener: (event, fn) => handlers.set(event, fn) }, caches, fetch, URL
  });
  return (kind, req) => {
    const result = {};
    handlers.get(kind)({ request: req, respondWith(p) { result.response = p; },
      waitUntil(p) { result.done = p; } });
    return result;
  };
}

test('shell serves cache before revalidation, updates offline fallback, and isolates private routes', async () => {
  const network = Promise.withResolvers();
  let hits = 0, cached = new Response('v1');
  const cache = { deleted: [], match: async () => cached.clone(), put: async (_, res) => { cached = res; } };
  const dispatch = shellWorker(() => { hits++; return network.promise; }, cache);
  const req = new Request('https://stage.test/app');
  const { response, done } = dispatch('fetch', req);
  assert.equal(await (await response).text(), 'v1');
  network.resolve(new Response('v2'));
  await done;
  const offline = shellWorker(() => Promise.reject(Error('offline')), cache);
  const next = offline('fetch', req);
  assert.equal(await (await next.response).text(), 'v2');
  await next.done;
  for (const privateReq of [
    new Request(req.url + '?k=secret'), new Request('https://stage.test/api/session/status'),
    new Request('https://stage.test/p/654321'), new Request('https://stage.test/remote?r=r&t=t'),
    new Request('https://backup.test/app'), new Request(req, { method: 'POST' }),
    new Request(req, { headers: { Authorization: 'Bearer test' } })
  ]) assert.deepEqual(dispatch('fetch', privateReq), {});
  assert.equal(hits, 1);
  await dispatch('activate').done;
  assert.deepEqual(cache.deleted, ['slides-remote-pwa-v4']);
  const privateScript = new Request('https://stage.test/remote.js');
  const strict = shellWorker(() => assert.fail('private script intercepted'), cache, { cacheRemoteScript: false });
  assert.deepEqual(strict('fetch', privateScript), {});
  const privateResponse = shellWorker(async () => new Response('private', {
    headers: { 'Cache-Control': 'private, no-store' }
  }), cache);
  await privateResponse('fetch', privateScript).done;
  assert.equal(await cached.text(), 'v2');
});

test('live Node relay replaces a stale deck, targets commands, and answers pings only to sender', { timeout: 10000 }, async t => {
  const reservation = net.createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const key = 'synthetic_transport_test_key';
  const { room, token } = deriveKeyCredentials(key);
  const child = spawn(process.execPath, [new URL('../server.mjs', import.meta.url).pathname], {
    env: { PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(port), PRESENTER_KEY: key },
    stdio: 'ignore'
  });
  t.after(() => child.kill());
  for (let i = 0; i < 100; i++) {
    if (await fetch(origin + '/health').then(r => r.ok, () => false)) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const controllerPage = await (await fetch(origin + '/app')).text();
  assert.ok(controllerPage.includes('global.SlideRemote = {'));
  assert.ok(!controllerPage.includes(token));
  assert.match((await fetch(origin + '/remote.js')).headers.get('Cache-Control'), /private/);

  async function connect(role, id) {
    const socket = new WebSocket(origin.replace('http', 'ws') + '/ws?' +
      new URLSearchParams({ room, token, role, deckId: id }));
    const messages = [];
    socket.addEventListener('message', ev => messages.push(ev.data));
    await once(socket, 'open');
    t.after(() => socket.close());
    return { socket, messages };
  }
  const first = await connect('deck', 'one');
  const closed = once(first.socket, 'close');
  const replacement = await connect('deck', 'one');
  assert.equal((await closed)[0].code, 4001);
  const other = await connect('deck', 'two');
  const phone = await connect('remote', '');
  phone.socket.send('ping');
  phone.socket.send('{"type":"ping","ts":23}');
  phone.socket.send('{"type":"nav","action":"next","targetDeckId":"one","cmdId":1}');
  // The next echo is a barrier for frames from the same sender.
  phone.socket.send('ping');
  for (let i = 0; i < 100 && !(phone.messages.filter(m => m === 'pong').length === 2 && replacement.messages.some(m => m.includes('"cmdId"'))); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(phone.messages.includes('pong'));
  assert.ok(phone.messages.includes('{"type":"pong","ts":23}'));
  assert.equal(replacement.messages.filter(m => m.includes('"cmdId"')).length, 1);
  assert.ok(!other.messages.some(m => m.includes('"cmdId"')));
  for (const peer of [other, replacement]) assert.ok(!peer.messages.some(m => m.includes('ping') || m.includes('pong')));
});
