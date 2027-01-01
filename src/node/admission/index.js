import { createHash, timingSafeEqual } from 'node:crypto';
import { liveGrants } from './live-grants.js';
import { validRoom, validRoomCredential } from '../../relay/relayValidation.js';
import { callRequestShape, isCallPath } from '../calls/index.js';
import { validRecipientKeyId } from '../../relay/recipientRouting.js';

export function bearer(request) {
  const value = request.headers.authorization;
  return typeof value === 'string' && value.startsWith('Bearer ') ? value.slice(7) : '';
}

function matches(credential, expected) {
  const digest = createHash('sha256').update(credential).digest();
  const pinned = Buffer.from(expected, 'hex');
  return pinned.length === digest.length && timingSafeEqual(digest, pinned);
}

export function authorize(store, room, credential, pin = true) {
  if (!validRoomCredential(credential)) return false;
  let expected = store.authDigest(room);
  if (!expected && pin) expected = store.pinAuth(room, createHash('sha256').update(credential).digest('hex'));
  return !!expected && matches(credential, expected);
}

export function authorizeUpgrade(store, room, credential) {
  if (!validRoomCredential(credential)) return false;
  const current = store.authDigest(room);
  return !current || matches(credential, current);
}

const pair = /^\/pair\/[a-f0-9]{32}$/;
const writerRoute = /^\/(task-jobs|task-resources)\/([A-Za-z0-9][A-Za-z0-9_-]{7,119})$/;
const refused = status => ({ status, error: status === 403 ? 'Managed admission required' : 'Request refused' });
const KEY = 'x-granttap-recipient-key-id';
const TICKET = 'x-granttap-admission';

export function recipientFor(ticket) {
  return createHash('sha256').update(Buffer.from(ticket.publicKey, 'base64')).digest('hex');
}

// The hosted directory never delegates to the data routes, even during migration.
function directoryRequest(request, url, admission, store) {
  const { pathname, searchParams } = url;
  const { method } = request;
  if (pathname === '/health' && method === 'GET' && !url.search
    && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)) return {};
  if (pair.test(pathname) && !url.search && ['HEAD', 'GET', 'PUT', 'POST'].includes(method)) return {};
  const room = searchParams.get('room');
  if (isCallPath(pathname)) {
    const caller = validRoom(room) ? admission(request.headers[TICKET], room) : null;
    if (!callRequestShape(method, url, caller)) return refused(403);
    return authorize(store, room, bearer(request), false) ? { ticket: caller } : refused(401);
  }
  if (pathname !== '/endpoint' || !['GET', 'PUT', 'DELETE'].includes(method)
    || searchParams.size !== 2 || !validRoom(room)
    || !validRecipientKeyId(searchParams.get('recipient'))) return refused(403);
  const ticket = admission(request.headers[TICKET], room);
  if (!ticket || (method !== 'GET' && ticket.version !== 1)) return refused(403);
  const credential = bearer(request);
  const valid = method === 'PUT' ? authorizeUpgrade(store, room, credential)
    : authorize(store, room, credential, false);
  return valid ? { ticket } : refused(401);
}

/** A writer holds a narrow, independently revocable delegation. Route authorization runs again on use. */
async function delegated(store, url, room, credential, method) {
  const match = writerRoute.exec(url.pathname);
  if (!match || !['GET', 'PUT', 'DELETE'].includes(method)) return false;
  const resources = match[1] === 'task-resources';
  if (resources && method !== 'GET') return false;
  const retained = !resources && method === 'GET' && url.searchParams.get('metadata') === '1';
  const writer = await store.taskDispatch.writers.authorize(room, credential, Date.now(), retained);
  return writer && (!resources || match[2] === writer.id) ? writer : undefined;
}

/** Managed traffic is rejected before the quota adapter, payload parsing or first-use writes. */
export function entrance({ admission, store, sockets, env }) {
  const grants = liveGrants();
  const directoryOnly = env.MANAGED_DIRECTORY_ONLY === '1';
  // A migration window must be set explicitly. Old app builds have a room secret but no account ticket.
  const cutoff = Date.parse(env.MANAGED_PAIRED_UNTIL ?? '');
  const migration = Number.isFinite(cutoff) && cutoff <= Date.now() + 31 * 86400_000 ? cutoff : 0;
  const sponsored = room => migration > Date.now() && [...(sockets.get(room) ?? [])].some(ws =>
    ws.readyState === 1 && ws.relayState.ticket?.version === 1 && ws.relayState.ticket.expiresAt > Date.now());

  // For a bounded rollout only, index live signed computers for existing Mesh writers.
  const machines = new Map();
  function trackMachine(ws) {
    if (migration <= Date.now() || ws.relayState.ticket?.version !== 1) return;
    const id = ws.relayState.recipientKeyId;
    const peers = machines.get(id) ?? new Set();
    peers.add(ws);
    machines.set(id, peers);
    ws.once('close', () => {
      peers.delete(ws);
      if (peers.size === 0) machines.delete(id);
    });
  }

  async function writerAccess(request, url, room, credential) {
    const source = request.headers['x-granttap-source-room'];
    const raw = request.headers[TICKET];
    const ticket = validRoom(source) ? admission(raw, source) : null;
    if (ticket?.version !== 1 && (raw !== undefined || source !== undefined || migration <= Date.now())) {
      return refused(403);
    }
    const grant = await delegated(store, url, room, credential, request.method);
    if (!grant) return refused(401);
    if (ticket) return recipientFor(ticket) === grant.sourceKeyId ? { ticket } : refused(403);
    const sourceSocket = [...(machines.get(grant.sourceKeyId) ?? [])].find(ws =>
      ws.readyState === 1 && ws.relayState.ticket.expiresAt > Date.now());
    return sourceSocket ? { ticket: sourceSocket.relayState.ticket } : refused(403);
  }

  function legacyPhone(room, recipient) {
    if (!sponsored(room) || !validRecipientKeyId(recipient)) return false;
    const entries = store.presence.rows(room).filter(row =>
      row.role === 'phone' && row.lastSeenAt > Date.now() - 7 * 86400_000);
    return entries.sort((a, b) => b.lastSeenAt - a.lastSeenAt).slice(0, 2).some(row => row.id === recipient);
  }

  function upgrade(request, url, room, ticket) {
    if (!admission) return true;
    if (!url || url.searchParams.getAll('room').length !== 1 || !validRoom(room)) return false;
    const recipient = request.headers[KEY];
    if (ticket) return (recipient === undefined || recipient === recipientFor(ticket)) && grants.allows(ticket);
    return request.headers[TICKET] === undefined && url.pathname === '/ws'
      && legacyPhone(room, recipient) && authorize(store, room, bearer(request), false);
  }

  async function http(request, url) {
    if (!url) return refused(400);
    const path = url.pathname;
    if (directoryOnly) return directoryRequest(request, url, admission, store);
    if (!admission || (path === '/health' && request.method === 'GET') || pair.test(path)) return {};
    const room = url.searchParams.get('room');
    if (!validRoom(room) || url.searchParams.getAll('room').length !== 1) return refused(400);
    const credential = bearer(request);
    const raw = request.headers[TICKET];
    if (credential.startsWith('writer:')) return writerAccess(request, url, room, credential);
    const ticket = admission(raw, room);
    if (!ticket) {
      if (raw !== undefined || !sponsored(room)) return refused(403);
      return authorize(store, room, credential, false) ? {} : refused(401);
    }
    const first = (path === '/endpoint' && request.method === 'PUT')
      || (path === '/push/register' && ['PUT', 'POST'].includes(request.method));
    const valid = first ? authorizeUpgrade(store, room, credential) : authorize(store, room, credential, false);
    return valid ? { ticket } : refused(401);
  }
  return { upgrade, http, legacyPhone, trackMachine, grants };
}
