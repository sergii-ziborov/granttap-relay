# Hosted relay admission

[entrance](index.js) checks credentials before the Hostwatch quota adapter, request
bodies, room pinning, WebSocket upgrades and task dispatch. The public Node
exceptions are the bounded pairing mailbox and the liveness probe. Nginx sends
the narrowly matched sign-in routes to the account service. The relay keeps
account tokens and receipts out of its protocol.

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

1. On the account service apply migration 0020 and deploy the issuer before
   requiring tickets from the phone. Update the computer and phone clients.
2. Install `deploy/granttap-relay-admission.map` as
   `/etc/nginx/granttap-relay-admission.map`, included once in the HTTP context.
   Keep existing site-specific TLS, monitoring, account upstream and log settings.
   The default map mode is `strict`. Run the synthetic proxy tests, then
   `nginx -t` against the final configuration before reload.
3. Set `MANAGED_ADMISSION_REQUIRED=1` and point `MANAGED_ADMISSION_KEY_PATH`
   to the authority key file. A missing key aborts managed startup. Verify a
   signed computer and phone, renewal, task status, delivery and denial of an
   unsigned request. Keep pre-deployment service images and configuration for rollback.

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

Integration tests live in `tests/managed-entrance.test.mjs` and
`tests/managed-live-limits.test.mjs`. Use `npm run test:coverage` and
`python3 deploy/test-nginx-routes.py deploy/nginx-relay.conf`. The second
command requires nginx with TLS support or `GRANTTAP_NGINX_BIN` pointing to it.
