import { acceptsWebSocketPath, validRoom } from '../../relay/relayValidation.js';
import { ingressCapabilities } from '../../ingressFlow/index.js';
import { requestUrl } from '../http-payloads.js';
import { managedCooldownIdentity } from '../managed-admission.js';
import { armManagedExpiry } from '../managed-connection.js';
import { refuseUpgrade, upgradeRefusal } from '../upgrade-gate.js';
import { clientIdentity, trackClientConnection } from '../client-access.js';
import { authorize, authorizeUpgrade, bearer, recipientFor } from './index.js';

const MAX_ROOM_SOCKETS = 32;

function armConnection(ws, gate) {
  const { ticket, room, recipientKeyId } = ws.relayState;
  if (ticket) {
    if (!gate.grants.accept(ticket, ws)) return ws.close(4403, "admission-refused");
    ws.relayState.acceptRenewal = next => gate.grants.accept(next, ws);
    armManagedExpiry(ws, ticket);
    gate.trackMachine(ws);
    ws.on("close", () => clearTimeout(ws.relayState.admissionTimer));
  }
  else {
    const limit = setInterval(() => {
      if (!gate.legacyPhone(room, recipientKeyId)) {
        ws.close(4403, "admission-required");
      }
    }, 30_000);
    limit.unref();
    ws.once("close", () => clearInterval(limit));
  }
  return true;
}

function admittedPeer({ ws, request, ticket, recipientKeyId, room, decision },
  { wss, capacity, policy, admission, gate, clientAccess, env, sockets }) {
  const relayControl = request.headers["x-granttap-recipient-routing"] === "1";
  const capacityClosed = capacity.connected(ticket);
  ws.once('close', () => {
    capacity.record('connectionsClosed');
    if (ws.relayState?.capacityPolicyClose) capacity.record('policyCloses');
    capacityClosed?.();
  });
  ws.relayState = { room, role: null, identity: managedCooldownIdentity(ticket), commercial: !!admission, ticket, policy, relayControl,
    ingressFlow: relayControl && request.headers['x-granttap-ingress-flow'] === '1',
    windowStartedAt: Date.now(), windowMessages: 0, recipientKeyId, awaitingPong: false,
    presenceEnabled: request.headers["x-granttap-presence"] === "1",
    taskDispatch: (!admission || ticket?.version === 1) && request.headers["x-granttap-task-dispatch"] === "1" };
  if (admission && !armConnection(ws, gate)) return;
  trackClientConnection(ws, clientAccess, request, env, decision);
  const roomSockets = sockets.get(room) ?? new Set();
  roomSockets.add(ws);
  sockets.set(room, roomSockets);
  wss.emit("connection", ws);
  if (relayControl) {
    ws.send(JSON.stringify({ type: "relay.capabilities", recipientRouting: true, taskDispatch: true,
      retainedState: true, retainedStateGroups: true, ...ingressCapabilities(ws.relayState.ingressFlow) }));
  }
}

/** Verify identity before consulting quotas, and recheck once asynchronous admission completes. */
export function installUpgrade(server, { wss, capacity, policy, admission, gate, clientAccess, env, sockets, store }) {
  const { log } = policy;
  wss.on('headers', (headers, request) => {
    const d = request.clientAccessDecision;
    if (d) headers.push(`X-Hostwatch-Client-Category: ${d.category}`, 'X-Hostwatch-Client-Limit: none');
  });

  server.on("upgrade", (request, socket, head) => { void (async () => {
    capacity.record('connectionAttempts');
    const url = requestUrl(request);
    const room = url?.searchParams.get("room");
    const ticketHeader = request.headers["x-granttap-admission"];
    const ticket = admission ? admission(ticketHeader, room) : null;
    const recipientKeyId = request.headers["x-granttap-recipient-key-id"] ?? (ticket && recipientFor(ticket)) ?? undefined;
    if (admission && !gate.upgrade(request, url, room, ticket)) {
      capacity.record("connectionsRefused");
      refuseUpgrade(socket, { status: 403, reason: "admission-required" });
      return;
    }
    const credential = bearer(request);
    const authorized = Boolean(url && acceptsWebSocketPath(url.pathname) && validRoom(room)
      && authorizeUpgrade(store, room, credential));
    const refusal = upgradeRefusal({ authorized, admissionRequired: Boolean(admission), ticketHeader, ticket, verifiedLegacy: !!admission && !ticket,
      recipientKeyId, room, roomSize: sockets.get(room)?.size ?? 0, maxRoomSockets: MAX_ROOM_SOCKETS,
      coolDowns: policy.coolDowns });
    if (refusal) {
      capacity.record('connectionsRefused');
      if (refusal.status === 429) capacity.record('limited429');
      log("relay.upgrade_refused", { room, status: refusal.status, reason: refusal.reason, retryAfter: refusal.retryAfter });
      const category = ticket ? clientIdentity(ticket, request, env).category : 'anonymous';
      refuseUpgrade(socket, { ...refusal, category, limitReason: refusal.reason === 'cool-down' ? 'relay-cooldown' : refusal.reason === 'room-full' ? 'relay-room-capacity' : undefined });
      return;
    }
    // A valid room credential proves pairing, not a subscription or account.
    const identity = clientIdentity(ticket, request, env);
    if (!ticket) identity.identityKind = 'paired-device';
    const decision = clientAccess ? await clientAccess.admit(identity, 'connect') : null;
    if (decision && !decision.allowed) {
      capacity.record('connectionsRefused');
      capacity.record('limited429');
      refuseUpgrade(socket, { status: 429, reason: decision.reason, retryAfter: decision.retryAfter || 5, category: decision.category });
      return;
    }
    request.clientAccessDecision = decision;
    const release = () => {
      if (decision?.leaseId) void clientAccess.admit(identity, 'release', decision.leaseId);
    };
    if (socket.destroyed) return release();
    // Admission is asynchronous: another connection may have filled this room.
    if ((sockets.get(room)?.size ?? 0) >= MAX_ROOM_SOCKETS) {
      release();
      refuseUpgrade(socket, { status: 429, reason: 'room-full', retryAfter: 5, category: decision?.category, limitReason: 'relay-room-capacity' });
      return;
    }
    if ((ticket && ticket.expiresAt <= Date.now()) || !gate.upgrade(request, url, room, ticket)
      || !authorize(store, room, credential, !admission || !!ticket)) {
      release();
      refuseUpgrade(socket, { status: 401, reason: 'unauthorized' });
      return;
    }
    wss.handleUpgrade(request, socket, head, ws => {
      admittedPeer({ ws, request, ticket, recipientKeyId, room, decision },
        { wss, capacity, policy, admission, gate, clientAccess, env, sockets });
    });
  })().catch(() => socket.destroy()); });
}
