# GrantTap Relay

[![license](https://img.shields.io/badge/license-commercial%20source-blue.svg)](LICENSE)
[![CI](https://github.com/sergii-ziborov/granttap-relay/actions/workflows/ci.yml/badge.svg)](https://github.com/sergii-ziborov/granttap-relay/actions/workflows/ci.yml)

This repository provides a hosted directory for sign-in, pairing and encrypted
address discovery, plus a full transport for private servers. In the directory
configuration, phones and computers exchange task data over a separate direct
connection. Each computer must advertise a reachable endpoint. Apple Watch
uses its paired iPhone.

GrantTap Relay is part of
[GrantTap](https://granttap.com), the live control center for the coding agents
on your computer: approve, answer and steer Claude Code, Codex, Cursor, Grok
Build, Google Antigravity and Kimi Code from your phone. GrantTap is one purchase on the
[App Store](https://apps.apple.com/app/id6809739366) for iPhone, iPad, Mac and
Apple Watch.

<a href="https://apps.apple.com/app/id6809739366"><img src="https://toolbox.marketingtools.apple.com/api/v2/badges/download-on-the-app-store/black/en-us" alt="Download GrantTap on the App Store" height="40"></a>

[Website](https://granttap.com) · [Your own server, step by step](https://granttap.com/server) ·
[Guide](https://granttap.com/guide) · [GrantTap MCP](https://github.com/sergii-ziborov/granttap-mcp) ·
[Self-hosting](selfhost/README.md) · [Security policy](SECURITY.md)

## Run your own relay

**GrantTap does not depend on our server.** Your agents run on your computers and
your chats are kept on your devices. This relay is the authorization server that
lets them find and trust each other, and you can run it yourself at any time:
pairings, keys and history stay as they are.

| | GrantTap's server | Your own server |
| --- | --- | --- |
| Setup | none | Docker and a domain name |
| Devices with the app | up to 2 per account (a paired Apple Watch is not counted) | not limited by an account |
| Computers with agents | up to 2 per account | not limited by an account |
| Account | GrantTap account | none, a QR code pairs |
| Task transport | direct connection to the computer | your server |
| Wakes a closed app | no | no |

To run your own, on a server with Docker and a domain name:

```bash
git clone https://github.com/sergii-ziborov/granttap-relay.git
cd granttap-relay/selfhost
echo "RELAY_DOMAIN=relay.example.com" > .env
docker compose up -d
```

Then add it to GrantTap MCP: run `granttap relay set wss://relay.example.com` on
each computer, and enter the same address on the phone in **Devices → the
computer → Details → Relay**. The [self-hosting guide](selfhost/README.md) has
the details, the differences, and a way without a public server. It is free for
you or your organisation under the [license](LICENSE).

## How the pieces fit

- **[GrantTap app](https://github.com/sergii-ziborov/granttap)** — where the person sees
  the work and decides: iPhone, iPad and Mac on the App Store, Apple Watch through
  iPhone.
- **[GrantTap MCP](https://github.com/sergii-ziborov/granttap-mcp)** — the
  runtime on the coding computer (`npm install -g granttap-mcp`, then
  `granttap setup`). It reads the agents' sessions, enforces approvals in their
  hooks and encrypts everything it sends through the relay.
- **GrantTap Relay** (this repository) — joins the two without an inbound port,
  holds ciphertext while a device sleeps and wakes the phone. It never holds a
  decryption key.

## What's new in the relay

- **A relay of your own can close its door (0.3.0).** With `RELAY_NEW_ROOMS=0` it
  keeps the computers it knows and takes no strangers; `/health` names the
  version that runs.
- **Encrypted task Live Activities.** Room-authenticated routes register a
  phone's Live Activity and send its updates through APNs as a nonce and an
  encrypted box; registrations expire within eight hours, at most eight per
  room, and the production proxy template routes them.
- **Silent, durable wakes.** A wake is a background push with no alert, sound or
  task content, deduplicated per delivery and coalesced within a minute.
- **Retained encrypted read state.** A returning phone gets its chat list, Mesh
  and recent chat heads back while its computer is offline, from a bounded
  cache of ciphertext kept at most seven days.
- **Recipient routing.** Updated clients address ciphertext to the intended
  controller, without changing room authorization or encryption.
- **Bounded ingress.** Ingress reads are negotiated, and legitimate replay
  acknowledgements are bounded apart from unsolicited traffic, without
  weakening the relay's rate limits.

The relay can run as a Cloudflare Worker with Durable Objects or as the included
Node service with SQLite. Both runtimes route authenticated WebSockets by
opaque room, retain bounded ciphertext for offline delivery, and can send a
silent, task-content-free APNs wake so an iPhone reconnects and decrypts
locally.

| Tasks on iPhone | A command waits on Apple Watch |
| :---: | :---: |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/tasks-dark.webp"><img src="docs/images/tasks-light.webp" width="240" alt="GrantTap Tasks on iPhone"></picture> | <img src="docs/images/watch.webp" width="200" alt="Deny or Allow a command on Apple Watch"> |

These are screens of GrantTap 1.0.15 with sample work. They show no user data.

## Why the relay exists

```text
Coding computer / local runtime  <=>  ciphertext relay  <=>  iPhone / iPad
                                       |                     |
                                       +---- APNs wake ------+---- Apple Watch via iPhone
```

Computers and phones are commonly behind NAT, change networks, sleep, or lose
connectivity. A direct socket is therefore not a dependable remote-control
path, and it cannot deliver while the other peer is offline. The relay supplies
only rendezvous, bounded retry, and wake-up delivery. Apple Watch communicates
through its paired iPhone; it does not connect to this Worker directly.

This repository is deliberately a small infrastructure component, not the
GrantTap application backend. Its product surface is stable by design, while
maintenance continues for transport compatibility, security, reliability, and
Cloudflare runtime changes. Provider adapters and local agent control live in
[granttap-mcp](https://github.com/sergii-ziborov/granttap-mcp); the Mac, iPhone,
iPad, and Watch experiences live in GrantTap.

The Worker does not provide:

- model or coding-agent execution;
- a plaintext Task, session, prompt, or conversation database;
- a credential vault;
- a browser UI, passkey account service, or browser key storage;
- access to a computer filesystem or shell.

## What the relay can and cannot see

The relay is content-blind, not metadata-blind. It can see routing metadata:
room, sender/recipient roles, IP addresses,
timing, expiry, message sizes, and—when background delivery or a task Live
Activity is enabled—an APNs token plus its sandbox/production environment. It
receives `nonce` and `box` as opaque ciphertext. The APNs wake contains no
command, prompt, path, session title, or message text.

The relay cannot decrypt commands, questions, agent messages, user replies, or
approval decisions. Device and per-task secret keys are created locally and
never sent to this worker. Pairing hand-off uses a random 128-bit mailbox id
that is independent from the 256-bit transfer key kept in the QR/manual token.
The worker receives the mailbox and ciphertext, but never the transfer key.
Mailboxes expire after 15 minutes and are single-use.

The same opaque mailbox primitive can carry a bundle of one-time controller
links from a trusted iPhone or iPad to a second phone. The first phone obtains
a separate controller credential from each Live computer, encrypts those links
locally, and shows a QR whose transfer key stays on the phones. The relay does
not learn which computers are linked, and it does not grant Project Mesh
membership. Offline computers cannot issue a new controller credential until
they reconnect.

Project Mesh does not add a coordination database or plaintext API. Project
snapshots, Task Capsules, handoff receipts, resource claims, dependencies, and
agent-to-agent questions travel only inside the same opaque encrypted envelope
format. Project keys and Task keys are granted by authorized endpoints; the
Worker sees only the existing bounded routing metadata and ciphertext.

The Personal relay has no plaintext browser approval or vault endpoint. The
official browser client uses the account service for purchase verification
and a room- and controller-bound relay lease. Its encryption keys stay in browser
storage, accessible to website code in that origin; the native apps provide
stronger key isolation. The WebSocket and Durable Object path carries
authenticated ciphertext. An APNs wake carries only `content-available` and a
neutral wake flag, never the encrypted envelope or its task metadata; a task
Live Activity update carries only a nonce and an encrypted box that the phone
decrypts. One task key cannot decrypt a second task; a
device can open that second task only if its independent key was explicitly
granted to that device.

The complete production worker is intentionally small and public so this
boundary can be audited instead of trusted as a marketing claim.

The current source is published under the [GrantTap Commercial Source License](LICENSE).
Anyone who uses GrantTap may run it for their own or their organisation's
devices, free of charge. Offering it as a service to others, or redistributing
it, needs a separate commercial grant. Copies released earlier under MIT keep their original MIT permissions.

## Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Liveness check |
| `wss://host/?room=<room>` | Hibernating WebSocket for one pairing room |
| `PUT /pair/<MAILBOX_ID>` | Park an already encrypted pairing blob; no key is sent |
| `GET /pair/<MAILBOX_ID>` | Consume that ciphertext once |
| `PUT /push/register?room=<room>` | Register an APNs token with the room credential |
| `DELETE /push/register?room=<room>` | Remove that APNs token |
| `GET /push/status?room=<room>` | Report provider configuration and registered device count |

Queued messages are capped per recipient, by total stored bytes, and expired before delivery. New
clients attach an opaque delivery id; the relay retains that ciphertext until
the receiving client confirms that it decrypted the envelope. The queue does
not treat a WebSocket write as proof of delivery. Cloudflare limits one
Durable Object key/value to 2 MB, so encrypted frames above the relay's 1.8 MB
retry budget are delivered only to an already connected peer and are not stored
for offline retry. Client attachment limits keep complete task frames under the
separate 32 MiB WebSocket receive limit.

The APNs wake is a silent background push: `content-available: 1` and
`granttapWake: true`, push type `background`, priority 5, with no alert, sound
or badge. It contains no task kind, request id, delivery id, prompt, command,
session title, or path. It asks iOS to let the app pull and decrypt the queued
E2EE envelope; only the app, after decrypting, decides whether to show a
notification. Wakes are deduplicated per delivery and coalesced within a minute;
see [background wake delivery](src/relay/README.md#background-wake-delivery).
Apple does not guarantee background execution timing and may throttle these
pushes, so queue retrieval is best-effort—not a promise of instant delivery.

A task Live Activity update is sent to APNs with push type `liveactivity`. Its
content state is only a NaCl nonce and box that the phone decrypts, with a short
stale date. See [task Live Activities](src/taskActivities/README.md).

A Cloudflare account takeover or Durable Object database export therefore
reveals only ciphertext plus operational metadata (opaque room/mailbox ids,
routing roles, IPs, timing/expiry, sizes, APNs token/environment, and the
neutral wake flag). There is no
decryption key in Worker code, bindings, storage, logs, or encrypted Worker
secrets. APNs provider credentials can sign notifications but cannot decrypt
GrantTap traffic.

## Run locally

Requires Node.js 22 or newer (the minimum supported by the pinned Wrangler line).

```bash
git clone https://github.com/sergii-ziborov/granttap-relay.git
cd granttap-relay
npm install
npm test
npm run dev
```

Wrangler uses the same Workers runtime locally, including the Durable Object
bindings declared in `wrangler.toml`. To run the Node and SQLite version, use
`npm start`; it listens on port 3201 and stores data at `DATABASE_PATH`
(default `/data/relay.sqlite3`).

## Deploy the Node service behind your own proxy

For a server of your own, start with the [self-hosting guide](selfhost/README.md).
This section describes the hosted directory configuration. The root Compose service binds only to `127.0.0.1:3201`; terminate TLS
and enforce connection and request limits in the reverse proxy. Create the
server-only `.env` from `.env.example`, point `ADMISSION_KEY_FILE` to the
account issuer's key file and create `/srv/data/granttap` for uid 1000. Follow
the [migration checks](src/node/admission/README.md) before starting the service.

```bash
docker compose up -d --build
```

`deploy/nginx-relay.conf` uses `deploy/granttap-relay-admission.map`. Install the
map in `/etc/nginx/` before checking the configuration. The default mode is
`directory` for the hosted service. Only sign-in, pairing and authenticated
address discovery pass the public proxy. The health probe runs inside the
container. Choose `private` in the map for a self-hosted full transport.

For full transports, the proxy rejects invalid request shapes before Node and throttles
repeated status reads per address, room, job and credential class. A burst of
three reads can pass immediately, then one every five seconds. Mutations are
independent of the read limit. Rejections return HTTP 429 and Retry-After.
Its authenticated push routes include Live Activity registration, subscription
discovery and updates. Before installing a changed template, exercise the real
nginx binary against isolated ports and a synthetic upstream:
`python3 deploy/test-nginx-routes.py deploy/nginx-relay.conf`.
This check covers HTTP methods, room queries, existing routes and rejected
unauthenticated or unknown paths without changing the running server.
The Node service pings sockets every 30 s and drops peers that stop answering,
well inside the template's `proxy_read_timeout 300s`; set `RELAY_HEARTBEAT_MS`
(1000–120000, or `0` to disable) to change that. Policy closes use documented
close codes, and a client that keeps reconnecting after one is refused with
`429` and `Retry-After` for a short, growing cool-down. The service writes
rate-limited JSON diagnostic lines with an 8-character room prefix, role, code
and reason only. See [connection policy](src/relay/README.md#connection-policy).
`deploy/backup-granttap-relay*` provides a daily online SQLite backup with an
integrity check and 14-day retention.

When moving an existing Cloudflare deployment to this service, keep already
installed clients online without continuing Durable Object storage writes by
setting `LEGACY_PROXY_ORIGIN` on the old Worker to the private HTTPS origin and
deploying the same code. The Worker then accepts only the documented relay
routes and forwards them to the private service; its Durable Object bindings
remain attached for rollback but are not called by public requests.

## Deploy to your Cloudflare account

```bash
npx wrangler login
npm run deploy
```

WebSocket relay and offline queues work without application secrets. Background
APNs delivery requires an Apple Push Notification authentication key. Store the
following as encrypted Cloudflare Worker secrets:

```bash
npx wrangler secret put APNS_TEAM_ID
npx wrangler secret put APNS_KEY_ID
npx wrangler secret put APNS_PRIVATE_KEY
```

`APNS_PRIVATE_KEY` is the complete `.p8` content. After deployment, use the
emitted secure WebSocket URL as the relay URL in your GrantTap pairing. Without
all three secrets, `/push/status` honestly reports `enabled: false`; foreground
WebSocket delivery and durable queues keep working.

For the Node/Hetzner server, mount signing files and use
`APNS_PRIVATE_KEY_PATH` with `APNS_KEY_ENVIRONMENT=production`, plus
`APNS_SANDBOX_KEY_ID` and `APNS_SANDBOX_PRIVATE_KEY_PATH` for development.
The Node sender uses TLS HTTP/2, an eight-second deadline and bounded responses.
New topic-specific Apple keys are limited to one environment; scope them to
`com.ziborov.granttap`. Existing legacy keys that support both environments
remain compatible. See [Node push delivery](src/node/pushDelivery/README.md).

Every WebSocket and push endpoint also requires the pairing's random 256-bit
room credential. First use pins only its SHA-256 digest inside that room's
Durable Object; legacy pairings that predate this credential must re-pair.

Never put APNs credentials in `wrangler.toml`, `.env`, a GitHub Actions
variable, or a committed `.dev.vars` file.

For local development, copy `.dev.vars.example` to `.dev.vars`. Git ignores
`.dev.vars`, every `.env*` file except the empty example, private keys,
certificates, and common credential files.

GitHub secret scanning and push protection are enabled for this repository.
Report a suspected leak privately through the repository's
[Security advisories](https://github.com/sergii-ziborov/granttap-relay/security/advisories/new)
instead of opening a public issue.

The checked-in `wrangler.toml` uses the worker name `granttap-relay`. Change
the name if that worker name already exists in your account. If you alter
Durable Object class names, add a new migration instead of rewriting the
existing `v1` migration.

## Related

- MCP bridge: [sergii-ziborov/granttap-mcp](https://github.com/sergii-ziborov/granttap-mcp)
- npm package: [granttap-mcp](https://www.npmjs.com/package/granttap-mcp)
- Product: [granttap.com](https://granttap.com)
- Privacy: [granttap.com/privacy](https://granttap.com/privacy)
- Support: [granttap.com/support](https://granttap.com/support)
- Security policy: [SECURITY.md](SECURITY.md)

GrantTap is not affiliated with Anthropic, OpenAI, Apple, or Cloudflare.

## Connection modes

Running this relay for personal or internal use needs no purchase or
subscription; see [LICENSE](LICENSE). The Mac
app can install a pinned relay revision through its separate MCP, start and stop
it in Settings → Device network. Node 22+ is required. The local process binds
only to loopback; supply a reachable TLS proxy or VPN. It does not configure NAT
or install an APNs signing key. Restart it after a reboot when needed.

The hosted directory uses
`/endpoint` only for authenticated address discovery. Clients send chat traffic
to the configured endpoint. PUT/GET/DELETE require the room credential, with a
64-character SHA-256 recipient identifier. The directory accepts only sealed
nonce/box/expiry records (12 KB maximum), never plaintext endpoints. Up to 32
records per room expire within 15 minutes; SQLite cleanup and Worker alarms
remove expired ciphertext. This service does not contact advertised addresses.
Self-hosted mode uses your endpoint for both pairing and delivery, without the
managed directory. All computers in a paired room must use the same endpoint.

The root Compose deployment sets `MANAGED_DIRECTORY_ONLY=1`. The directory
verifies short-lived computer or controller tickets in `X-GrantTap-Admission`
and the room credential. Only computers can publish or withdraw addresses.
Each account can have two active computers and two controlling devices.
See [admission and staged rollout](src/node/admission/README.md).

## Ciphertext recipient routing on full transports

Updated controllers send their public key’s SHA-256 digest in the authenticated
WebSocket upgrade. A publisher requests `X-GrantTap-Recipient-Routing: 1` and
uses addressed envelopes only after the relay advertises support. This limits
live and retained ciphertext to its intended controller without changing room
authorization or encryption. Earlier clients and relays remain compatible.
The routing digest is not a credential; clients still authenticate every payload.

Latest encrypted read state is retained separately from command delivery. See [retained state](src/retainedState/README.md), [room presence](src/roomPresence/README.md), and [durable queue](src/taskDispatch/README.md). A returning phone can restore cached catalogs, Mesh and chat heads while its computer is offline.

Policy closure is idempotent for each Node socket: buffered frames from a closing
connection are ignored and cannot add reconnect cooldown strikes. A later
connection that violates policy still receives the normal escalating cooldown.
