/**
 * The account authority allocates the durable slots. During an overlapping
 * ticket lifetime, keep one current key per device and route on this relay.
 * The same phone can use a distinct pairing key for each of its computers.
 */
function subject(ticket) {
  return ticket.version === 2 ? ticket.controllerId ?? ticket.publicKey : undefined;
}

function slot(ticket) {
  return ticket.version === 1 ? 'machine:' + ticket.computerId
    : 'phone:' + subject(ticket) + ':' + ticket.computerId;
}

function sameKey(a, b) {
  return a.publicKey === b.publicKey && a.room === b.room;
}

function fits(entries, ticket) {
  const machines = new Set([ticket.computerId]);
  const controllers = new Set([subject(ticket)]);
  for (const entry of entries.values()) {
    machines.add(entry.computerId);
    controllers.add(entry.controller);
  }
  controllers.delete(undefined);
  if (machines.size > 2 || controllers.size > 2) return false;
  const previous = entries.get(slot(ticket));
  if (!previous || sameKey(previous, ticket)) return true;
  // A key change requires a newer issue time from the authority. A longer
  // expiry alone does not prove that an earlier pairing has been replaced.
  return ticket.issuedAt !== undefined && ticket.issuedAt > previous.issuedAt;
}

export function liveGrants() {
  const accounts = new Map();

  function current(accountId, now) {
    const entries = accounts.get(accountId);
    if (!entries) return new Map();
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(id);
    }
    if (entries.size === 0) accounts.delete(accountId);
    return entries;
  }

  function allows(ticket) {
    const now = Date.now();
    return ticket.expiresAt > now && fits(current(ticket.accountId, now), ticket);
  }

  function accept(ticket, ws) {
    if (!allows(ticket)) return false;
    const entries = accounts.get(ticket.accountId) ?? new Map();
    const id = slot(ticket);
    let entry = entries.get(id);
    if (!entry || !sameKey(entry, ticket)) {
      for (const peer of entry?.peers ?? []) peer.close(4403, 'device-key-replaced');
      entry = { publicKey: ticket.publicKey, room: ticket.room, computerId: ticket.computerId,
        controller: subject(ticket), issuedAt: 0, expiresAt: 0, peers: new Set() };
      entries.set(id, entry);
      accounts.set(ticket.accountId, entries);
    }
    entry.issuedAt = Math.max(entry.issuedAt, ticket.issuedAt ?? 0);
    entry.expiresAt = Math.max(entry.expiresAt, ticket.expiresAt);
    if (ws && !entry.peers.has(ws)) {
      entry.peers.add(ws);
      ws.once('close', () => entry.peers.delete(ws));
    }
    return true;
  }

  function purge() {
    const now = Date.now();
    for (const account of accounts.keys()) current(account, now);
  }
  return { allows, accept, purge };
}
