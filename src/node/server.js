import { closeNodeSocket } from "../roomPresence/index.js";
import { readJson, sendJson, requestUrl } from "./http-payloads.js";
import { authorize, bearer, entrance } from "./admission/index.js";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { apnsConfigured } from "../relay/apnsWake.js";
import { validBase64 } from "../relay/relayValidation.js";
import { RelayStore } from "./store.js";
import { ENDPOINT_BODY_LIMIT, endpointResponse, endpointStorageKey } from "../relay/endpointDirectory.js";
import { managedAdmission } from "./managed-admission.js";
import { addressInterest } from './admission/address-interest.js';
import { callLines, handleCall, isCallPath } from './calls/index.js';
import { refuseUpgrade } from './upgrade-gate.js';
import { installUpgrade } from "./admission/upgrade.js";
import { nodeAPNsRequest, configuredPushEnvironment, handlePushRegistration, sendWakePush } from "./pushDelivery/index.js";
import { nodeTaskDispatchPump } from "../taskDispatch/socket-offers.js";
import { taskDispatchResponse } from "../taskDispatch/index.js";
import { CoolDownRegistry } from "../relay/coolDown.js";
import { createRelayLog } from "../relay/relayLog.js";
import { heartbeatIntervalFrom, markAlive, startHeartbeat } from "./heartbeat.js";
import { handleSocketMessage, MAX_WEBSOCKET_MESSAGE_BYTES } from "./socket-messages.js";
import { createSocketDelivery } from './socketDelivery/index.js';
import { createRelayCapacity } from './capacity/index.js';
import { clientAccessFromEnv } from './hostwatch-client.mjs';
import { clientIdentity, setClientDecision } from './client-access.js';
import { TaskActivityEndpoint, sendTaskActivityAPNs } from "../taskActivities/index.js";
import { WakeDelivery } from '../relay/wakeDelivery.js';

const { version } = createRequire(import.meta.url)("../../package.json");
const MAX_HTTP_BODY_BYTES = 40_000;
const PAIR_TTL_MS = 15 * 60 * 1000;

export function createRelayServer(options = {}) {
  const config = options.env ?? process.env;
  const directoryOnly = config.MANAGED_DIRECTORY_ONLY === '1';
  const env = directoryOnly ? config : configuredPushEnvironment(config);
  const admission = managedAdmission(env);
  const store = options.store ?? new RelayStore(options.databasePath ?? process.env.DATABASE_PATH ?? "/data/relay.sqlite3");
  store.closedToNewRooms = env.RELAY_NEW_ROOMS === '0';
  const clientAccess = options.clientAccess ?? clientAccessFromEnv(env);
  const baseLog = options.log ?? createRelayLog({ write: (line) => process.stdout.write(`${line}\n`) });

  const sockets = new Map();
  const gate = entrance({ admission, store, sockets, env });
  if (directoryOnly) return directoryService({ gate, clientAccess, env, store, calls: callLines(options.calls) }, options.cleanupIntervalMs);
  let capacity;
  const log = (event, fields) => { capacity?.log(event); return baseLog(event, fields); };
  const delivery = createSocketDelivery({ log });
  const activities = new TaskActivityEndpoint({ registry: store.taskActivities,
    configured: environment => apnsConfigured(env, environment),
    send: async (device, update, now) => {
      const result = await sendTaskActivityAPNs({ env, device, update, now,
        request: options.pushRequest ?? nodeAPNsRequest });
      log('relay.apns', { reason: result.ok ? 'activity-accepted' : result.stale ? 'stale-token' : 'activity-rejected' });
      return result;
    } });
  capacity = createRelayCapacity({store,sockets,delivery,env});
  store.metrics = capacity;
  const policy = { coolDowns: options.coolDowns ?? new CoolDownRegistry(), log };
  const offerJobs = nodeTaskDispatchPump(store.taskDispatch, sockets);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WEBSOCKET_MESSAGE_BYTES });
  const calls = callLines(options.calls);
  const server = httpService({ gate, clientAccess, env, store, activities, capacity, calls });

  installUpgrade(server, { wss, capacity, policy, admission, gate, clientAccess, env, sockets, store });

  const wakes = new WakeDelivery({ read: room => store.wakeState(room),
    write: (room, state) => store.saveWakeState(room, state),
    send: room => sendWakePush(store, room, env, options.pushRequest ?? nodeAPNsRequest, log),
    notify: reason => log('relay.wake', { reason }) });
  const wake = (room, envelope) => { void wakes.request(room, envelope).catch(() => log('relay.wake', { reason: 'storage-unavailable' })); };
  let wakePump;
  const pumpWakes = () => wakePump ??= (async () => {
    for (const room of store.dueWakeRooms()) await wakes.drain(room);
  })().catch(() => log('relay.wake', { reason: 'storage-unavailable' })).finally(() => { wakePump = null; });
  wss.on("connection", (ws) => {
    ws.on("pong", () => markAlive(ws));
    ws.on("ping", () => markAlive(ws));
    ws.on("message", (value, binary) => {
      markAlive(ws);
      if (binary) return;
      handleSocketMessage(ws, value.toString(), { store, sockets, admission, wake, delivery });
    });
    ws.on("close", () => closeNodeSocket(ws, sockets, store, delivery));
    ws.on("error", () => closeNodeSocket(ws, sockets, store, delivery));
  });

  const stopHeartbeat = startHeartbeat(sockets, { log,
    intervalMs: options.heartbeatIntervalMs ?? heartbeatIntervalFrom(env.RELAY_HEARTBEAT_MS) });
  const dispatchTimer = setInterval(() => { void offerJobs().catch(() => {}); }, options.taskDispatchIntervalMs ?? 1000);
  dispatchTimer.unref();
  const cleanup = setInterval(() => {
    gate.grants.purge();
    calls.purge();
    store.purgeExpiredPairings();
    void pumpWakes();
  }, options.cleanupIntervalMs ?? 60_000);
  server.once('listening', () => { void pumpWakes(); });
  cleanup.unref();
  server.on("close", () => {
    clearInterval(cleanup);
    clearInterval(dispatchTimer);
    stopHeartbeat();
    for (const ws of wss.clients) {
      closeNodeSocket(ws, sockets, store, delivery);
      ws.terminate();
    }
    capacity.close();
    clientAccess?.close?.();
    wss.close();
    store.close();
  });
  server.shutdown = async () => {
    // Let healthy clients receive a restart close, then release their private
    // quota leases before the new instance accepts reconnects.
    const force = setTimeout(() => { for (const peers of sockets.values()) for (const ws of peers) ws.terminate(); }, 1000);
    force.unref();
    for (const peers of sockets.values()) for (const ws of peers) ws.close(1001, 'service-restart');
    calls.close();
    await new Promise(resolve => server.close(resolve));
    clearTimeout(force);
    await clientAccess?.close?.();
  };
  return server;
}

function httpService({ gate, clientAccess, env, store, activities, capacity, interest, calls }) {
  return createServer((request, response) => {
    response.once('finish', () => { if (response.statusCode === 429) capacity?.record('limited429'); });
    void (async () => {
      const url = requestUrl(request);
      const { ticket, status, error } = await gate.http(request, url);
      if (status) return sendJson(response, status, { error });
      if (ticket && !gate.grants.allows(ticket)) return sendJson(response, 403, { error: "Admission refused" });
      if (clientAccess && url?.pathname !== '/health') {
        // A signed room-bound admission proves quota identity. The endpoint
        // still verifies its own room/writer credential before any data access.
        const d = await clientAccess.admit(clientIdentity(ticket, request, env));
        setClientDecision(response, d);
        if (!d.allowed) { response.setHeader('Retry-After', String(d.retryAfter || 5)); return sendJson(response, 429, { error: 'Client allowance reached', reason: d.reason }); }
      }
      if (ticket && !gate.grants.accept(ticket)) return sendJson(response, 403, { error: "Admission refused" });
      if (isCallPath(url.pathname)) return await handleCall({ request, response, url, ticket, store, calls });
      return routeHttp(request, response, store, env, activities, interest, ticket);
    })().catch(() => sendJson(response, 500, { error: "internal error" }));
  });
}

// Do not start any delivery, dispatch, presence or push workers on the public directory.
function directoryService(context, cleanupIntervalMs = 60_000) {
  const { gate, store, clientAccess, calls } = context;
  const interest = addressInterest();
  const server = httpService({ ...context, interest });
  server.on('upgrade', (_request, socket) => {
    refuseUpgrade(socket, { status: 403, reason: 'directory-only' });
  });
  const cleanup = setInterval(() => {
    gate.grants.purge();
    interest.purge();
    calls.purge();
    store.purgeExpiredPairings();
  }, cleanupIntervalMs);
  cleanup.unref();
  let closing;
  server.once('close', () => {
    clearInterval(cleanup);
    store.close();
    closing = clientAccess?.close?.();
  });
  server.shutdown = async () => {
    calls.close();
    await new Promise(resolve => server.close(resolve));
    await closing;
  };
  return server;
}

async function routeHttp(request, response, store, env, activities, interest, ticket) {
  const url = requestUrl(request);
  if (!url) return sendJson(response, 400, { error: "bad request" });
  if (url.pathname === "/health" && request.method === "GET") {
    return sendJson(response, 200, { ok: true, version,
      ...(env.RELAY_INSTANCE_ID ? { instanceId: env.RELAY_INSTANCE_ID } : {}) });
  }
  if (url.pathname === "/task-jobs" || url.pathname.startsWith("/task-jobs/") || url.pathname.startsWith("/task-job-writers/") || url.pathname.startsWith("/task-resources/") || url.pathname.startsWith("/task-job-configurations/")) {
    const room = url.searchParams.get("room");
    const result = await taskDispatchResponse({ method: request.method, pathname: url.pathname, room,
      authorize: () => authorize(store, room, bearer(request), false), credential: bearer(request),
      read: limit => readJson(request, limit), store: store.taskDispatch,
      metadataOnly: url.searchParams.get("metadata") === "1" });
    return sendJson(response, result.status, result.body);
  }
  const mailbox = /^\/pair\/([a-f0-9]{32})$/.exec(url.pathname)?.[1];
  if (mailbox) return handlePairing(request, response, store, mailbox);
  if (url.pathname === "/endpoint") {
    const room = url.searchParams.get("room");
    const key = endpointStorageKey(room, url.searchParams.get("recipient"));
    if (!key) return sendJson(response, 400, { error: "invalid endpoint recipient" });
    const result = await endpointResponse({ method: request.method, room,
      authorize: (pin) => authorize(store, room, bearer(request), pin),
      read: () => readJson(request, ENDPOINT_BODY_LIMIT), store: {
        put: (record) => store.putEndpoint(key, record), get: () => store.endpoint(key),
        delete: () => store.deleteEndpoint(key),
      } });
    if (interest?.observe(ticket, key, request.method, result.status)) {
      response.setHeader('X-GrantTap-Address-Lookup', '1');
    }
    return sendJson(response, result.status, result.body);
  }
  if (url.pathname.startsWith('/push/activity/')) {
    const room = url.searchParams.get('room');
    const result = await activities.handle({ path: url.pathname, method: request.method, room,
      authorize: () => authorize(store, room, bearer(request), false), read: limit => readJson(request, limit) });
    return sendJson(response, result.status, result.body);
  }
  if (url.pathname === "/push/register" || url.pathname === "/push/status") {
    return handlePushRegistration({ request, response, store, env, url,
      authorize: (room, pin) => authorize(store, room, bearer(request), pin) });
  }
  return sendJson(response, 404, { error: "not found" });
}

async function handlePairing(request, response, store, mailbox) {
  if (request.method === "HEAD") {
    response.writeHead(store.peekPairing(mailbox) ? 200 : 404);
    response.end();
    return;
  }
  if (request.method === "GET") {
    const item = store.takePairing(mailbox);
    return item ? sendJson(response, 200, item)
      : sendJson(response, 404, { error: "unknown or expired mailbox" });
  }
  if (request.method !== "PUT" && request.method !== "POST") {
    return sendJson(response, 405, { error: "method not allowed" });
  }
  const body = await readJson(request, MAX_HTTP_BODY_BYTES);
  if (!body || !validBase64(body.nonce, 32, 32) || !validBase64(body.box, 24, 32_768)) {
    return sendJson(response, 400, { error: "canonical bounded base64 nonce and box required" });
  }
  const stored = store.putPairing(mailbox, body, Date.now() + PAIR_TTL_MS);
  return stored ? sendJson(response, 200, { ok: true, expiresInSec: PAIR_TTL_MS / 1000 })
    : sendJson(response, 409, { error: "mailbox already occupied" });
}

const isEntryPoint = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntryPoint) {
  const port = Number(process.env.PORT ?? 3201);
  const server = createRelayServer();
  server.listen(port, process.env.HOST ?? "0.0.0.0", () => {
    process.stdout.write(`GrantTap relay listening on port ${port}\n`);
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void server.shutdown().finally(() => process.exit(0)); });
}
