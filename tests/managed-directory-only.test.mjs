import test from 'node:test';
import assert from 'node:assert/strict';
import { managedAdmission } from '../src/node/managed-admission.js';
import { credential, lease, room, startRelay } from './support/nodeRelay.mjs';

const query = '?room=' + room;
const endpoint = '/endpoint' + query + '&recipient=' + 'c'.repeat(64);
const phone = () => lease({ version: 2, role: 'phone' });
const record = () => ({ nonce: Buffer.alloc(24, 1).toString('base64'),
  box: Buffer.alloc(32, 2).toString('base64'), expiresAt: Date.now() + 60_000 });

async function directory(t) {
  const admitted = [];
  const relay = await startRelay(t, { managed: true, directoryOnly: true,
    legacyUntil: new Date(Date.now() + 60_000).toISOString(),
    clientAccess: { admit: async identity => {
      admitted.push(identity.category);
      return { allowed: true, category: identity.category };
    } } });
  const http = (path, method, ticket, body, auth = credential) => fetch(relay.origin + path, {
    method, headers: { authorization: 'Bearer ' + auth, ...(ticket && { 'X-GrantTap-Admission': ticket }) },
    body: body && JSON.stringify(body),
  });
  return { ...relay, admitted, http };
}

test('directory requires a signing key even without a separate admission flag', () => {
  assert.throws(() => managedAdmission({ MANAGED_DIRECTORY_ONLY: '1' }), /key/i);
});

test('directory never accepts a data socket, including with valid tickets and a migration window', async t => {
  const r = await directory(t);
  for (const ticket of [lease(), phone(), null]) assert.equal((await r.refusal({ ticket })).status, 403);
  assert.equal(r.store.authDigest(room), null);
  assert.deepEqual(r.admitted, []);
});

test('signed data and push attempts stop before quota, storage or dispatch', async t => {
  const r = await directory(t);
  assert.equal((await r.http(endpoint, 'PUT', lease(), record())).status, 200);
  r.admitted.length = 0;
  for (const [path, method] of [['/task-jobs', 'GET'], ['/task-jobs/task0001', 'PUT'],
    ['/task-jobs/task0001/claim', 'POST'], ['/task-resources/writer01', 'GET'],
    ['/task-job-writers/writer01', 'PUT'], ['/task-job-configurations/' + 'c'.repeat(64), 'GET'],
    ['/push/register', 'PUT'], ['/push/activity/update', 'POST'], ['/push/status', 'GET']]) {
    assert.equal((await r.http(path + query, method, lease())).status, 403, path);
  }
  assert.equal((await r.http('/task-jobs/task0001' + query, 'GET', lease(), null,
    'writer:writer01:' + credential)).status, 403);
  assert.deepEqual(r.admitted, []);
});

test('directory preserves pairing and signed address exchange, only a computer can publish or remove', async t => {
  const r = await directory(t);
  assert.equal((await r.http('/health', 'GET')).status, 200);
  assert.equal((await r.http('/pair/' + room, 'HEAD')).status, 404);
  const address = record();
  assert.equal((await r.http(endpoint, 'PUT', phone(), address)).status, 403);
  assert.equal((await r.http('/endpoint' + query, 'PUT', lease(), address)).status, 403);
  assert.equal(r.store.authDigest(room), null);
  assert.equal((await r.http(endpoint, 'PUT', lease(), address)).status, 200);
  assert.equal((await r.http(endpoint, 'DELETE', phone())).status, 403);
  assert.equal((await r.http(endpoint, 'GET', null)).status, 403);
  assert.equal((await r.http(endpoint, 'GET', lease({ room: 'a'.repeat(32) }))).status, 403);
  assert.equal((await r.http(endpoint, 'GET', phone(), null, 'f'.repeat(64))).status, 401);
  assert.equal((await r.http(endpoint + '&recipient=' + 'a'.repeat(64), 'GET', phone())).status, 403);
  assert.deepEqual(await (await r.http(endpoint, 'GET', phone())).json(), address);
  assert.equal((await r.http(endpoint, 'DELETE', lease())).status, 200);
  assert.equal((await r.http(endpoint, 'GET', phone())).status, 404);
});

test('a directory can start with no usable push certificates and close without opening delivery', async t => {
  const r = await startRelay(t, { managed: true, directoryOnly: true, envOverrides: {
    APNS_PRIVATE_KEY_PATH: '/nonexistent/granttap-directory-disabled.pem',
  } });
  assert.equal((await fetch(r.origin + '/health')).status, 200);
});

test('HTTP address discovery enforces two computers and two controllers without any sockets', async t => {
  const r = await directory(t);
  const computer = id => lease({ computerId: id + '2345678-1234-4123-8123-123456789012',
    publicKey: Buffer.alloc(32, id).toString('base64') });
  const controller = id => lease({ version: 2, role: 'phone', controllerId: String(id).repeat(64),
    publicKey: Buffer.alloc(32, id).toString('base64') });
  for (const id of [2, 3]) assert.equal((await r.http(endpoint, 'PUT', computer(id), record())).status, 200);
  for (const id of [4, 5]) assert.equal((await r.http(endpoint, 'GET', controller(id))).status, 200);
  r.admitted.length = 0;
  assert.equal((await r.http(endpoint, 'PUT', computer(6), record())).status, 403);
  assert.equal((await r.http(endpoint, 'GET', controller(7))).status, 403);
  assert.deepEqual(r.admitted, []);
  assert.equal((await r.http(endpoint, 'GET', controller(4))).status, 200);
});

test('the next matching signed address renewal reports a phone lookup once, never as a data message', async t => {
  const r = await directory(t);
  const put = (path = endpoint, body = record()) => r.http(path, 'PUT', lease(), body);
  const hint = response => response.headers.get('X-GrantTap-Address-Lookup');
  assert.equal(hint(await put()), null);
  assert.equal((await r.http(endpoint, 'GET', null)).status, 403);
  assert.equal((await r.http(endpoint, 'GET', phone(), null, 'f'.repeat(64))).status, 401);
  assert.equal((await r.http(endpoint, 'GET', lease())).status, 200);
  assert.equal(hint(await put()), null);
  for (let n = 0; n < 3; n++) assert.equal((await r.http(endpoint, 'GET', phone())).status, 200);
  assert.equal(hint(await put('/endpoint' + query + '&recipient=' + 'd'.repeat(64))), null);
  assert.equal(hint(await put(endpoint, {})), null);
  assert.equal(hint(await put()), '1');
  assert.equal(hint(await put()), null);
  assert.equal((await r.http(endpoint, 'DELETE', lease())).status, 200);
  assert.equal((await r.http(endpoint, 'GET', phone())).status, 404);
  assert.equal(hint(await put()), '1');
});

test('a lookup cannot wake another account or computer publishing to the same recipient', async t => {
  const r = await directory(t);
  const put = ticket => r.http(endpoint, 'PUT', ticket, record());
  await put(lease());
  await r.http(endpoint, 'GET', phone());
  for (const override of [{ accountId: '42345678-1234-4123-8123-123456789012' },
    { computerId: '52345678-1234-4123-8123-123456789012' }]) {
    assert.equal((await put(lease(override))).headers.get('X-GrantTap-Address-Lookup'), null);
  }
  assert.equal((await put(lease())).headers.get('X-GrantTap-Address-Lookup'), '1');
});

test('address interest is bounded, expires and clears when the computer withdraws the address', async () => {
  const { addressInterest } = await import('../src/node/admission/address-interest.js');
  let now = 10_000;
  const hints = addressInterest({ capacity: 2, now: () => now });
  const scope = { accountId: 'account', computerId: 'computer' };
  const read = key => hints.observe({ ...scope, version: 2 }, key, 'GET', 404);
  const sync = key => hints.observe({ ...scope, version: 1 }, key, 'PUT', 200);
  read('first'); read('second'); read('third');
  assert.equal(sync('first'), false);
  assert.equal(sync('second'), true);
  now += 8 * 60_000;
  hints.purge();
  assert.equal(sync('third'), true);
  read('old');
  now += 10 * 60_000;
  assert.equal(sync('old'), false);
  read('withdrawn');
  hints.observe({ ...scope, version: 1 }, 'withdrawn', 'DELETE', 200);
  assert.equal(sync('withdrawn'), false);
  read('rollback');
  now--;
  hints.purge();
  assert.equal(sync('rollback'), false);
});
