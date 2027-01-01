import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { credential, envelope, lease, room, startRelay, waitUntil } from './support/nodeRelay.mjs';

async function setup(t, legacyUntil) {
  const calls = [];
  const relay = await startRelay(t, { managed: true, legacyUntil,
    clientAccess: { admit: async identity => {
      calls.push(identity.category);
      return { allowed: true, category: identity.category };
    } } });
  const http = (path, ticket, auth = credential, method = 'GET') => fetch(relay.origin + path, {
    method, headers: { authorization: 'Bearer ' + auth, ...(ticket ? { 'X-GrantTap-Admission': ticket } : {}) },
  });
  return { ...relay, calls, http };
}

test('unsigned or inconsistent managed upgrades stop before pinning, client quotas or socket admission', async t => {
  const r = await setup(t);
  assert.equal((await r.refusal()).status, 403);
  assert.equal((await r.refusal({ key: 'a'.repeat(64), ticket: lease() })).status, 403);
  assert.equal(r.store.authDigest(room), null);
  assert.equal(r.calls.length, 0);
});

test('HTTP rejects missing, invalid and wrong-room authority before access, body or registration', async t => {
  const r = await setup(t);
  for (const [path, method] of [['/push/register','PUT'], ['/push/status','GET'], ['/task-jobs','GET'],
    ['/endpoint','PUT'], ['/task-job-configurations/' + 'a'.repeat(64),'GET']]) {
    for (const token of [null,'bad',lease({ room: 'f'.repeat(32) })]) {
      const response = await r.http(path + '?room=' + room, token, credential, method);
      assert.equal(response.status, 403);
    }
  }
  assert.equal((await r.http('/task-jobs?room=' + room, null, 'writer:known-job:' + credential)).status, 403);
  assert.equal((await r.http('/task-jobs?room=' + room + '&room=' + room, lease())).status, 400);
  assert.equal(r.store.authDigest(room), null);
  assert.equal(r.calls.length, 0);
  assert.equal((await r.http('/health')).status, 200);
  assert.equal((await r.http('/pair/' + room, null, credential, 'HEAD')).status, 404);
});

test('both admitted roles read metadata with the paired secret, denied credentials never reach policy', async t => {
  const r = await setup(t);
  const path = '/task-jobs?room=' + room;
  await r.connect({ ticket: lease() });
  r.calls.length = 0;
  assert.equal((await r.http(path, lease(), '0'.repeat(64))).status, 401);
  assert.equal((await r.http(path, null)).status, 403);
  assert.deepEqual(r.calls, []);
  for (const ticket of [lease(), lease({ version: 2, role: 'phone', source: 'beta' })]) {
    assert.equal((await r.http(path, ticket)).status, 200);
  }
  assert.deepEqual(r.calls, ['registered','beta']);
});

test('bounded migration permits only a known paired phone on a room served by a verified computer', async t => {
  const r = await setup(t, new Date(Date.now() + 600000).toISOString());
  const key = createHash('sha256').update('paired fixture').digest('hex');
  assert.equal((await r.refusal({ key })).status, 403);
  const machine = await r.connect({ ticket: lease() });
  machine.send(envelope('machine','phone'));
  await waitUntil(() => r.store.authDigest(room) !== null);
  assert.equal((await r.refusal({ key })).status, 403);
  r.store.presence.note(room,'phone',key);
  const phone = await r.connect({ key });
  phone.send(envelope('phone','machine'));
  await waitUntil(() => machine.received.length > 0);
  assert.equal((await r.http('/task-jobs?room=' + room, null)).status, 200);
  assert.equal((await r.http('/task-jobs?room=' + room, 'bad')).status, 403);
  machine.terminate();
  await new Promise(resolve => machine.once('close', resolve));

  assert.equal((await r.http('/task-jobs?room=' + room, null)).status, 403);
});

test('delegated writes need the source computer admission and its specific writer grant', async t => {
  const r = await setup(t);
  const source = 'd'.repeat(32), id = 'writer01';
  const digest = input => createHash('sha256').update(input).digest('hex');
  await r.store.taskDispatch.writers.put(room, id, { tokenHash: digest(credential),
    sourceKeyId: digest(Buffer.alloc(32, 4)), recipientKeyId: digest('target'), scopeHash: digest('scope'),
    expiresAt: Date.now() + 60000 });
  const request = (ticket, from = source, path = '/task-resources/' + id) =>
    fetch(r.origin + path + '?room=' + room, { headers: { authorization: 'Bearer writer:' + id + ':' + credential,
      ...(from ? { 'X-GrantTap-Source-Room': from } : {}), ...(ticket ? { 'X-GrantTap-Admission': ticket } : {}) } });
  const valid = lease({ room: source, source: 'purchase' });
  assert.equal((await request(null, null)).status, 403);
  assert.equal((await request(valid, null)).status, 403);
  assert.equal((await request(valid, room)).status, 403);
  assert.equal((await request(lease({ room: source, version: 2, role: 'phone' }))).status, 403);
  assert.equal((await request(lease({ room: source, publicKey: Buffer.alloc(32, 2).toString('base64') }))).status, 403);
  assert.equal((await request(valid, source, '/task-job-writers/' + id)).status, 401);
  assert.equal((await request(valid, source, '/task-resources/writer02')).status, 401);
  assert.deepEqual(r.calls, []);
  assert.equal((await request(valid)).status, 404);
  assert.equal((await request(valid, source, '/task-jobs/job11111')).status, 404);
  assert.deepEqual(r.calls, ['subscriber', 'subscriber']);
  await r.store.taskDispatch.writers.revoke(room, id);
  assert.equal((await request(valid)).status, 401);
});
