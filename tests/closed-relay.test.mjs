import assert from "node:assert/strict";
import test from "node:test";
import { credential, room, startRelay } from "./support/nodeRelay.mjs";

test("a closed relay keeps its rooms and refuses a room it does not know", async (t) => {
  const env = {};
  const relay = await startRelay(t, { envOverrides: env });
  await relay.connect();
  relay.store.closedToNewRooms = true;
  await relay.connect();

  const closed = await startRelay(t, { envOverrides: { RELAY_NEW_ROOMS: "0" } });
  assert.equal((await closed.refusal()).status, 401);
  assert.equal(closed.store.authDigest(room), null, "a refused stranger leaves nothing behind");
  const put = await fetch(`${closed.origin}/endpoint?room=${room}&recipient=${"a".repeat(64)}`, {
    method: "PUT", headers: { Authorization: `Bearer ${credential}` }, body: JSON.stringify({
      nonce: Buffer.alloc(24, 3).toString("base64"), box: Buffer.alloc(64, 4).toString("base64"), expiresAt: Date.now() + 60_000 }) });
  assert.equal(put.status, 401);
});

test("health names the running version", async (t) => {
  const relay = await startRelay(t);
  const health = await (await fetch(`${relay.origin}/health`)).json();
  assert.equal(health.ok, true);
  assert.match(health.version, /^\d+\.\d+\.\d+$/);
});
