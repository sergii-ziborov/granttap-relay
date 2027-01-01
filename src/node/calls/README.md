# Calls

Helps a device and a computer connect to each other straight through their routers. A home router refuses a
connection from outside, but passes one that both sides open at the same moment from the ports they named.

- `GET /endpoint/calls?room=…` (computer): one quiet response, kept open for about ten minutes with an empty line
  every 45 seconds. A newer one replaces it.
- `PUT /endpoint/call?room=…&recipient=…` (device): a sealed call, at most 2 KB and valid for a minute at most. It is
  written to the open response at once: `{ recipient, nonce, box, expiresAt }`. `404` means the computer is not
  listening, `429` more than twelve calls a minute.
- `GET http://relay.granttap.com/seen` (nginx alone): the address and port the request came from.

Both calls need the room credential and a signed ticket: a computer's ticket can only listen, a device's can only
ring. The box holds addresses and a port, sealed for the computer. Nothing is stored or logged, and no message,
chat or connection passes through here.

Each open response takes two nginx connections; `worker_connections` must cover twice the number of computers.
Tests: `tests/calls.test.mjs`, `deploy/test-nginx-routes.py`.
