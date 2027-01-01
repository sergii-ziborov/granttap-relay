# Hosted relay admission

[entrance](index.js) checks credentials before the Hostwatch quota adapter, request
bodies and room pinning. The hosted Compose file enables `MANAGED_DIRECTORY_ONLY=1`
and the nginx map defaults to `directory`. Nginx sends sign-in to the account
service. Only bounded pairing and signed per-recipient address requests reach
the directory. The container's liveness probe uses loopback. A computer can
publish or withdraw its address. Both admitted roles can look it up with
the room credential. The directory refuses all WebSocket upgrades, delegated
writers, task and push routes, even for approved devices. It starts no socket
delivery, dispatch or wake workers. Migration settings cannot widen this policy.

In transport modes nginx caps each address at four simultaneous task reads
inside the eight-request task limit. Repeated status checks for the same job
share a quota of 12 per minute with a burst allowance of ten for the first
seconds after upload. Full reads have an independent budget of 12 per minute
with a burst allowance of two for recovery. Local throttles
return HTTP 429 with a five-second retry interval. GET and HEAD requests with
a positive Content-Length or transfer coding are rejected before proxying.

## Device limits and other modes

* The account authority signs short-lived computer (v1) and controller (v2)
  tickets. Send the ticket in `X-GrantTap-Admission` alongside the room bearer.
  Its room, key digest, expiry and role are checked. Managed sockets may renew
  the same identity. Only computers receive work from the dispatch pump.
* A delegated Mesh writer needs the grant for the **target** room plus a
  computer ticket for its **source** room (`X-GrantTap-Source-Room`). The
  grant's source key must match the signed key. The resource handler checks the
  grant again when it uses it, including retained metadata restrictions.
* The account service transaction owns the limit of two active computers and two
  controllers per account. [Live grants](live-grants.js) also reject overlapping
  excess tickets on this relay. The same controller can have a different key
  for each computer. A signed later issue time allows key replacement and closes
  sockets for the prior key. Tickets issued before sign-out can remain usable
  until expiry (normally at most five minutes).
* The self-hosted Node service leaves managed admission off. The nginx template
  needs its explicit private mode when used for a self-hosted deployment.

## Rollout

1. Apply account migration 0020 and deploy the issuer. Check that each computer
   publishes a reachable encrypted address and each controller connects directly,
   including from outside the LAN. Drain or reconcile pending deliveries first.
   Clients relying on hosted sockets or a hosted queue will lose that route.
2. Configure `ADMISSION_KEY_FILE` for the root Compose file. It mounts the
   authority key read-only at `MANAGED_ADMISSION_KEY_PATH`. The directory fails
   startup without a usable key. Keep prior images and settings for rollback.
3. Install `deploy/granttap-relay-admission.map` as
   `/etc/nginx/granttap-relay-admission.map`, included once in the HTTP context.
   Keep existing site-specific TLS, monitoring, account upstream and log settings.
   Run the synthetic proxy tests and `nginx -t` before reload.
4. Verify pairing, a signed publish and lookup, and refusal of unsigned lookups,
   signed task reads and upgrades. Monitor direct delivery on the devices.

## Legacy full transport only

These settings apply only to a separate full transport with managed admission
enabled and directory mode disabled. They do not affect the hosted directory.

For a staged upgrade only, use map mode `compat` with a fixed future ISO timestamp
in `MANAGED_PAIRED_UNTIL` (maximum 31 days from startup). This supports old
clients which cannot attach a ticket to HTTP. A live, signed computer must
serve the same pinned room. A legacy phone socket also needs a matching room
secret and one of the two most recently seen phone keys from the past seven
days. A legacy writer needs a live signed source machine matching its grant.
An invalid ticket always fails. This temporary mode cannot distinguish old HTTP
clients sharing a room secret. Remove the timestamp and restore `strict` as
soon as the signed apps are installed. The server enforces the cutoff even
if the proxy still permits a request to reach it.

Integration tests live in `tests/managed-directory-only.test.mjs`, `tests/managed-entrance.test.mjs` and
`tests/managed-live-limits.test.mjs`. Use `npm run test:coverage` and
`python3 deploy/test-nginx-routes.py deploy/nginx-relay.conf`. The second
command requires nginx with TLS support or `GRANTTAP_NGINX_BIN` pointing to it.

## Address lookup during sleep

A permitted phone GET of an address, including a missing or expired record,
sets one in-memory flag for that account, computer, room and recipient.
The next successful matching computer PUT consumes the flag and returns
`X-GrantTap-Address-Lookup: 1`. The phone cannot supply content or commands.
A signed withdrawal clears the flag. After ten minutes, a process restart
or eviction from the 16,384-entry cache it disappears. This is a hint for
direct reachability probes. Only an authenticated direct message confirms
presence. An idle computer can take up to its next eight-minute sync to
notice the lookup. No extra endpoint, long poll or background socket is used.
