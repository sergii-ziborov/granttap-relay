/** A coalesced, in-memory indication that a phone looked for this exact address.
 * No messages, device addresses or new timers. A restart discards pending indications.
 */
export function addressInterest({ now = Date.now, capacity = 16_384 } = {}) {
  const pending = new Map();
  const ttl = 10 * 60_000;

  function observe(ticket, key, method, status) {
    const id = [ticket.accountId, ticket.computerId, key].join('/');
    const time = now();
    if (ticket.version === 2 && method === 'GET' && (status === 200 || status === 404)) {
      pending.delete(id);
      if (pending.size >= capacity) pending.delete(pending.keys().next().value);
      pending.set(id, time);
    }
    if (ticket.version !== 1 || status !== 200 || (method !== 'PUT' && method !== 'DELETE')) return false;
    const at = pending.get(id);
    pending.delete(id);
    return method === 'PUT' && at !== undefined && time >= at && time - at < ttl;
  }

  function purge() {
    const time = now();
    for (const [key, at] of pending) if (time < at || time - at >= ttl) pending.delete(key);
  }

  return { observe, purge };
}
