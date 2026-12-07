import { ROOM_JOB_LIMIT } from './policy.js';

const REOFFER_AFTER_MS = 15_000;
const OFFER_HISTORY_LIMIT = ROOM_JOB_LIMIT * 2;

function forgetElapsedOffers(offered, now) {
  for (const [id, time] of offered) {
    if (now - time >= REOFFER_AFTER_MS) offered.delete(id);
  }
}

/** Repeated offers are harmless: only a durable receiver claim permits execution. */
export async function offerTaskJobs({ store, room, recipientKeyId, send, offered = new Map(), now = Date.now() }) {
  if (!recipientKeyId) return;
  if (offered.size >= OFFER_HISTORY_LIMIT) forgetElapsedOffers(offered, now);
  let jobs = await store.due(room, recipientKeyId, now, [...offered.keys()]);
  if (jobs.length === 0) {
    // Give every due job an offer before retrying the head. With one offer per tick,
    // an unclaimed head would otherwise take every retry slot in a longer queue.
    const previous = offered.size;
    forgetElapsedOffers(offered, now);
    if (offered.size === previous) return;
    jobs = await store.due(room, recipientKeyId, now, [...offered.keys()]);
  }
  for (const job of jobs) {
    if (offered.has(job.id) || send(JSON.stringify({ type: 'relay.task-job', job })) === false) continue;
    offered.set(job.id, now);
  }
}

export function nodeTaskDispatchPump(store, sockets) {
  const offered = new WeakMap();
  return async () => {
    for (const [room, peers] of sockets) for (const peer of peers) {
      const state = peer.relayState;
      if (peer.readyState !== 1 || state?.role !== 'machine' || !state.taskDispatch) continue;
      const cache = offered.get(peer) ?? new Map();
      offered.set(peer, cache);
      await offerTaskJobs({ store, room, recipientKeyId: state.recipientKeyId, offered: cache,
        send: raw => { if (peer.readyState !== 1) return false; peer.send(raw); } });
    }
  };
}
