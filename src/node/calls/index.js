import { sendJson, readJson } from '../http-payloads.js';
import { validBase64, validRoom } from '../../relay/relayValidation.js';
import { validRecipientKeyId } from '../../relay/recipientRouting.js';
import { authorize, bearer } from '../admission/index.js';

const BODY_LIMIT = 4_096;
const MAX_LIFE_MS = 60_000;

/** A sealed call is a device's addresses for one connection attempt. It is never a message: 2 KB at most. */
export function validCall(body, now = Date.now()) {
  return body && typeof body === 'object' && !Array.isArray(body)
    && Object.keys(body).sort().join() === 'box,expiresAt,nonce'
    && validBase64(body.nonce, 32, 32) && validBase64(body.box, 24, 2_732)
    && Number.isSafeInteger(body.expiresAt) && body.expiresAt > now && body.expiresAt <= now + MAX_LIFE_MS;
}

/**
 * Rings a computer: it holds one quiet response open, and a device's sealed addresses are written to it at
 * once. Nothing is stored: a call for a computer that is not listening is answered 404 and forgotten.
 */
export function callLines({ heartbeatMs = 45_000, lifeMs = 10 * 60_000, perMinute = 12, capacity = 20_000 } = {}) {
  const lines = new Map();
  const recent = new Map();

  function listen(room, response) {
    const earlier = lines.get(room);
    if (!earlier && lines.size >= capacity) return false;
    earlier?.end();
    response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff' });
    response.write('\n');
    const beat = setInterval(() => response.write('\n'), heartbeatMs);
    // Slightly different lives keep a restart from turning into a synchronized crowd.
    const life = setTimeout(() => response.end(), lifeMs * (0.8 + Math.random() * 0.2));
    beat.unref();
    life.unref();
    lines.set(room, response);
    response.once('close', () => {
      clearInterval(beat);
      clearTimeout(life);
      if (lines.get(room) === response) lines.delete(room);
    });
    return true;
  }

  function allowed(room, now) {
    const calls = (recent.get(room) ?? []).filter(at => now - at < 60_000);
    if (calls.length >= perMinute) return false;
    recent.set(room, [...calls, now]);
    return true;
  }

  function ring(room, recipient, call) {
    const line = lines.get(room);
    if (!line || line.writableEnded || line.destroyed) return 404;
    if (!allowed(room, Date.now())) return 429;
    line.write(`${JSON.stringify({ recipient, ...call })}\n`);
    return 200;
  }

  function purge() {
    const now = Date.now();
    for (const [room, calls] of recent) if (calls.every(at => now - at >= 60_000)) recent.delete(room);
  }

  function close() { for (const line of lines.values()) line.end(); }
  return { listen, ring, purge, close, get size() { return lines.size; } };
}

export const isCallPath = pathname => pathname === '/endpoint/call' || pathname === '/endpoint/calls';

/** A computer's ticket may only listen; a device's ticket may only ring. Both prove the room's credential. */
export function callRequestShape(method, url, ticket) {
  if (!ticket || !validRoom(url.searchParams.get('room'))) return false;
  if (url.pathname === '/endpoint/calls') return method === 'GET' && url.searchParams.size === 1 && ticket.version === 1;
  return method === 'PUT' && url.searchParams.size === 2 && ticket.version === 2
    && validRecipientKeyId(url.searchParams.get('recipient'));
}

export async function handleCall({ request, response, url, ticket, store, calls }) {
  if (!callRequestShape(request.method, url, ticket)) return sendJson(response, 403, { error: 'Request refused' });
  const room = url.searchParams.get('room');
  if (!authorize(store, room, bearer(request), false)) return sendJson(response, 401, { error: 'invalid room credential' });
  if (request.method === 'GET') {
    return calls.listen(room, response) ? undefined : sendJson(response, 503, { error: 'busy' });
  }
  const body = await readJson(request, BODY_LIMIT);
  if (!validCall(body)) return sendJson(response, 400, { error: 'bounded sealed call required' });
  const status = calls.ring(room, url.searchParams.get('recipient'), body);
  return sendJson(response, status, status === 200 ? { ok: true }
    : { error: status === 404 ? 'computer is not listening' : 'too many calls' });
}
