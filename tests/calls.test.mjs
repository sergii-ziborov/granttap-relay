import test from 'node:test';
import assert from 'node:assert/strict';
import { credential, lease, room, startRelay, waitUntil } from './support/nodeRelay.mjs';

const recipient = 'c'.repeat(64);
const phone = () => lease({ version: 2, role: 'phone' });
const call = (over = {}) => ({ nonce: Buffer.alloc(24, 1).toString('base64'),
  box: Buffer.alloc(200, 2).toString('base64'), expiresAt: Date.now() + 20_000, ...over });

for (const directoryOnly of [true, false]) {
  const open = async (t, calls) => {
    const relay = await startRelay(t, { managed: true, directoryOnly, calls });
    const http = (path, method, ticket, body, auth = credential) => fetch(relay.origin + path, { method,
      headers: { authorization: 'Bearer ' + auth, ...(ticket && { 'X-GrantTap-Admission': ticket }) },
      body: body && JSON.stringify(body) });
    const ring = (body = call(), ticket = phone(), auth) =>
      http(`/endpoint/call?room=${room}&recipient=${recipient}`, 'PUT', ticket, body, auth);
    const listen = (ticket = lease(), auth) => http(`/endpoint/calls?room=${room}`, 'GET', ticket, undefined, auth);
    // The computer announces its address first; that pins the room's credential.
    assert.equal((await http(`/endpoint?room=${room}&recipient=${recipient}`, 'PUT', lease(),
      call({ expiresAt: Date.now() + 60_000 }))).status, 200);
    return { ring, listen };
  };
  const mode = directoryOnly ? 'directory' : 'transport';

  test(`${mode}: a sealed call reaches the listening computer at once and is not kept`, async t => {
    const r = await open(t);
    assert.equal((await r.ring()).status, 404);
    const response = await r.listen();
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    let text = '';
    const pump = (async () => { for (;;) { const part = await reader.read(); if (part.done) return; text += Buffer.from(part.value); } })();
    const sent = call();
    assert.equal((await r.ring(sent)).status, 200);
    await waitUntil(() => text.includes('}'));
    assert.deepEqual(JSON.parse(text.trim()), { recipient, ...sent });
    const second = await r.listen();
    await pump; // the newer listener replaced this one
    assert.equal(text.trim().split('\n').length, 1);
    await second.body.cancel();
  });

  test(`${mode}: only a computer listens, only a device rings, and only with the room credential`, async t => {
    const r = await open(t);
    assert.equal((await r.listen(phone())).status, 403);
    assert.equal((await r.listen(null)).status, 403);
    assert.equal((await r.listen(lease(), 'f'.repeat(64))).status, 401);
    const line = await r.listen();
    assert.equal((await r.ring(call(), lease())).status, 403);
    assert.equal((await r.ring(call(), phone(), 'f'.repeat(64))).status, 401);
    for (const bad of [{}, call({ expiresAt: Date.now() + 90_000 }), call({ expiresAt: 1 }), call({ text: 'hi' }),
      call({ box: Buffer.alloc(3_000).toString('base64') })]) assert.equal((await r.ring(bad)).status, 400);
    await line.body.cancel();
  });

  test(`${mode}: calls are bounded and a quiet line ends by itself`, async t => {
    const r = await open(t, { perMinute: 2, lifeMs: 300, heartbeatMs: 40 });
    const line = await r.listen();
    assert.deepEqual([(await r.ring()).status, (await r.ring()).status, (await r.ring()).status], [200, 200, 429]);
    const text = await line.text();
    assert.ok(text.split('\n').length > 4, 'empty lines keep the connection alive');
    assert.equal((await r.ring()).status, 404);
  });
}
