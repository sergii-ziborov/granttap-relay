# Run your own GrantTap relay

Your computers and phones then meet on your server, and nothing goes through
GrantTap's relay. No GrantTap account is needed, and the limit of GrantTap's own
test server (2 devices and 2 computers per account) does not apply. Everything stays end-to-end
encrypted either way: a relay cannot read your chats.

You need a server with Docker, ports 80 and 443 open, and a domain name that
points at it.

## 1. Start the relay

```bash
git clone https://github.com/sergii-ziborov/granttap-relay.git
cd granttap-relay/selfhost
echo "RELAY_DOMAIN=relay.example.com" > .env
docker compose up -d
```

The HTTPS certificate is issued and renewed by itself. Check it:

```bash
curl https://relay.example.com/health
```

The answer starts with `{"ok":true` and names the version that runs.

To build the image from this source instead of downloading it, run
`docker compose up -d --build`.

## 2. Point GrantTap at it

On every computer (`granttap-mcp` 0.8.257 or later):

```bash
granttap relay set wss://relay.example.com
```

Then on every phone, either:

- open **Devices → the computer → Details → Relay** and enter the same
  address, or
- run `granttap phone reconnect` on the computer and scan the QR
  (`granttap phone add` for a phone that was never paired).

`granttap relay` shows the current relay. `granttap relay default` goes back to
GrantTap's.

All computers and phones that are paired together must use the same relay.

## What is different from GrantTap's server

- **Your relay carries the messages.** GrantTap's server only signs devices in and
  keeps the computer's sealed address; phones then connect to the computer
  directly. Through your relay a phone reaches the computer from any network, and
  a message for a computer that is off waits for it.

- **A closed app is not woken**, the same as with GrantTap's server. Messages wait
  in your relay and arrive when you open GrantTap.
- **Anyone who knows the address can use it as a relay.** They cannot see or
  join your rooms: each room is locked to its own 256-bit credential on first
  use. To keep strangers out, close the relay when your computers are connected:
  add `RELAY_NEW_ROOMS=0` to `.env` and run `docker compose up -d`. Computers that
  are connected stay, and more phones can still join them. Set it back to `1`
  for a moment when you connect another computer or reset one.
- **You look after it.** Update with
  `git pull && docker compose pull && docker compose up -d`. Its data is in the
  `relay-data` volume: undelivered encrypted messages and hashes of room
  credentials. If it is lost, paired devices keep working; only messages that
  were still waiting are gone.

## Without a rented server

- **At home:** the compose setup above also runs on a home computer. Point a
  domain at your home address and forward ports 80 and 443 on the router to it.
- **Without Docker:** Node.js 22 or later, `npm ci --omit=dev`, then
  `HOST=127.0.0.1 DATABASE_PATH=./relay.sqlite3 npm start`, with any HTTPS
  reverse proxy that passes WebSocket upgrades in front.

An address must be `wss://` with a certificate the phone trusts; a self-signed
one is refused.

## Settings

| Variable | Meaning |
| --- | --- |
| `RELAY_DOMAIN` | The name that points at this server. Required. |
| `RELAY_VERSION` | Image version, for example `0.3.0`. Default `latest`. |
| `RELAY_NEW_ROOMS` | `0` refuses computers that are not connected yet. Default `1`. |

Use is covered by the [license](../LICENSE): free for you or your organisation
together with GrantTap, not for resale.
