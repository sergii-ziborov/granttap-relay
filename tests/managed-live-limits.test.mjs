import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { credential, lease, room, startRelay } from './support/nodeRelay.mjs';

function machine(id) {
  return lease({ publicKey: Buffer.alloc(32, id).toString('base64'),
    computerId: id + '2345678-1234-4123-8123-123456789012' });
}
function phone(id, seed = id, issuedAt = Date.now() - 5_000) {
  return lease({ version: 2, role: 'phone', publicKey: Buffer.alloc(32, seed).toString('base64'),
    controllerId: String(id).repeat(64), issuedAt });
}
function status(relay, ticket) {
  return fetch(relay.origin + '/task-jobs?room=' + room, {
    headers: { authorization: 'Bearer ' + credential, 'X-GrantTap-Admission': ticket },
  }).then(response => response.status);
}

test('managed relay enforces two active computers and two distinct controllers even with overlapping leases', async t => {
  const relay = await startRelay(t, { managed: true });
  for (const ticket of [machine(2), machine(3), phone(4), phone(5)]) await relay.connect({ ticket });
  for (const ticket of [machine(6), phone(7)]) {
    assert.equal(await status(relay, ticket), 403);
    assert.equal((await relay.refusal({ ticket })).status, 403);
  }
  assert.equal(await status(relay, phone(4)), 200);
  assert.equal(await status(relay, machine(2)), 200);
});

test('a new controller key replaces only its prior key and blocks stale tickets on both transports', async t => {
  const relay = await startRelay(t, { managed: true });
  const old = phone(4);
  const first = await relay.connect({ ticket: old });
  const other = await relay.connect({ ticket: phone(5) });
  const ended = once(first, 'close', { signal: AbortSignal.timeout(3000) });
  const rotated = phone(4, 8, Date.now());
  const current = await relay.connect({ ticket: rotated });
  assert.equal((await ended)[0], 4403);
  assert.equal((await relay.refusal({ ticket: old })).status, 403);
  assert.equal(await status(relay, old), 403);
  assert.equal(await status(relay, rotated), 200);
  assert.equal(other.readyState, 1);
  assert.equal(current.readyState, 1);
});
