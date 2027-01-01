"""Exercise the real TLS proxy on loopback using only synthetic credentials."""
import http.client
import os
import pathlib
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import unittest

from proxy_read_limits import ReadLimitChecks
from proxy_fixture import start_upstream, unused_port, isolated_config


ROOM = "?room=" + "b" * 32
RECIPIENT = "d" * 64
OWNER = {"Authorization": "Bearer " + "a" * 64}
WRITER = {"Authorization": "Bearer writer:writer01:" + "c" * 64}
TICKET = {"X-GrantTap-Admission": "e" * 128 + "." + "f" * 43}
UPGRADE = {"Connection": "keep-alive, Upgrade", "Upgrade": "websocket",
           "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "MDEyMzQ1Njc4OWFiY2RlZg==",
           "X-GrantTap-Recipient-Key-Id": RECIPIENT}
PAIR = "/pair/" + "a" * 32
CONNECT = "/api/connect/requests/01234567-89ab-4cde-8f01-23456789abcd"


class Fixture:
    @classmethod
    def config(cls, binary):
        # Keep the production locations, policies, TLS, and includes intact.
        template = pathlib.Path(sys.argv[1])
        source = template.read_text()
        policy = template.with_name("granttap-relay-admission.map")
        copy = cls.root / policy.name
        admission = policy.read_text()
        if cls.mode:
            admission = re.sub(r"default (directory|compat|strict|private);", f"default {cls.mode};", admission)
        copy.write_text(admission)
        source = source.replace("/etc/nginx/" + policy.name, str(copy))
        source = re.sub(r"listen \[::\]:[^;]+;", "", source)
        source = source.replace("listen 80;", f"listen 127.0.0.1:{cls.http_port};")
        source = source.replace("listen 443 ssl", f"listen 127.0.0.1:{cls.port} ssl")
        source = source.replace("/etc/letsencrypt/live/relay.granttap.com/", str(cls.root) + "/")
        source = source.replace("/var/log/nginx/", str(cls.root) + "/")
        source = source.replace("/var/www/letsencrypt", str(cls.root))
        source = source.replace("127.0.0.1:3201", f"127.0.0.1:{cls.relay.server_port}")
        source = source.replace("127.0.0.1:3210", f"127.0.0.1:{cls.web.server_port}")
        return isolated_config(cls.root, source, binary)

    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix="granttap-proxy-test-")
        cls.addClassCleanup(temp.cleanup)
        cls.root = pathlib.Path(temp.name)
        cls.root.chmod(0o755)
        (cls.root / "logs").mkdir()
        cert = cls.root / "fullchain.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-subj", "/CN=relay.granttap.com", "-out", str(cert),
                        "-keyout", str(cls.root / "privkey.pem")], check=True, capture_output=True)
        cls.context = ssl.create_default_context(cafile=str(cert))
        cls.context.check_hostname = False  # Synthetic certificate, isolated loopback listeners.
        cls.relay = start_upstream(cls, "relay", (OWNER, WRITER), TICKET)
        cls.web = start_upstream(cls, "web", (OWNER, WRITER), TICKET)
        cls.port, cls.http_port = unused_port(), unused_port()
        binary = os.environ.get("GRANTTAP_NGINX_BIN") or shutil.which("nginx")
        if not binary:
            raise RuntimeError("A real nginx binary is required for this deployment check")
        command = [binary, "-e", "stderr", "-p", str(cls.root), "-c", str(cls.config(binary))]
        subprocess.run(command + ["-t"], check=True)
        process = subprocess.Popen(command + ["-g", "daemon off;"])
        cls.addClassCleanup(process.wait, timeout=5)
        cls.addClassCleanup(process.terminate)
        for _ in range(100):
            if process.poll() is not None:
                break
            try:
                with socket.create_connection(("127.0.0.1", cls.port), timeout=0.1):
                    return
            except OSError:
                time.sleep(0.02)
        raise RuntimeError("Isolated nginx did not become ready")

    def request(self, path, method="GET", headers=None, tls=True):
        if tls:
            conn = http.client.HTTPSConnection("127.0.0.1", self.port, context=self.context, timeout=2)
        else:
            conn = http.client.HTTPConnection("127.0.0.1", self.http_port, timeout=2)
        try:
            conn.request(method, path, headers={"Host": "relay.granttap.com", **(headers or {})})
            response = conn.getresponse()
            response.read()
            return response.status, response.headers
        except http.client.RemoteDisconnected:
            return 444, {}
        finally:
            conn.close()

    def forwarded(self, path, method="GET", headers=None, origin="relay", status=200):
        actual, response = self.request(path, method, headers)
        self.assertEqual(actual, status)
        self.assertEqual(response.get("X-Origin"), origin)
        self.assertEqual(response.get("Cache-Control"), "no-store")
        self.assertIsNone(response.get("Retry-After"))
        self.assertEqual(response.get("X-Target"), method + " " + path)
        if headers and "X-GrantTap-Admission" in headers:
            self.assertEqual(response.get("X-Received-Ticket"), "yes")
        if headers and "Authorization" in headers:
            self.assertEqual(response.get("X-Received-Credential"), "yes")

    def denied(self, path, method="GET", headers=None):
        before = self.relay.hits + self.web.hits
        status, response = self.request(path, method, headers)
        self.assertEqual(self.relay.hits + self.web.hits, before)
        self.assertIn(status, (403, 429))
        if status == 429:
            self.assertGreater(int(response.get("Retry-After", 0)), 0)
        self.assertIsNone(response.get("X-Origin"))


class Directory(Fixture, unittest.TestCase):
    mode = None  # Exercise the exact shipped policy.

    def test_pairing_and_recipient_directory(self):
        self.forwarded(PAIR, "PUT")
        self.forwarded("/connect?request=synthetic", origin="web")
        self.forwarded(CONNECT + "/decision", "POST", origin="web")
        self.denied("/health")
        self.denied(CONNECT + "/invalid", "POST")
        endpoint = "/endpoint" + ROOM + "&recipient=" + RECIPIENT
        for method in ("GET", "PUT", "DELETE"):
            self.forwarded(endpoint, method, {**OWNER, **TICKET})
        self.denied("/endpoint" + ROOM, headers={**OWNER, **TICKET})
        self.denied(endpoint + "&recipient=" + RECIPIENT, headers={**OWNER, **TICKET})
        self.denied(endpoint + "&metadata=1", headers={**OWNER, **TICKET})
        for headers in ({}, OWNER, TICKET, {**WRITER, **TICKET}, {**OWNER, "X-GrantTap-Admission": "bad"}):
            self.denied(endpoint, headers=headers)

    def test_calls_and_the_outside_address(self):
        owner = {**OWNER, **TICKET}
        self.forwarded("/endpoint/calls" + ROOM, headers=owner)
        self.forwarded("/endpoint/call" + ROOM + "&recipient=" + RECIPIENT, "PUT", owner)
        for path, method, headers in (("/endpoint/calls" + ROOM, "GET", OWNER), ("/endpoint/calls" + ROOM, "PUT", owner),
                                      ("/endpoint/call" + ROOM, "PUT", owner),
                                      ("/endpoint/call" + ROOM + "&recipient=" + RECIPIENT, "GET", owner)):
            self.denied(path, method, headers)
        conn = http.client.HTTPConnection("127.0.0.1", self.http_port, timeout=2)
        try:
            conn.connect()
            port = conn.sock.getsockname()[1]
            conn.request("GET", "/seen", headers={"Host": "relay.granttap.com"})
            self.assertEqual(conn.getresponse().read().decode(), f"127.0.0.1 {port}\n")
        finally:
            conn.close()

    def test_a_call_leaves_while_the_line_stays_open(self):
        conn = http.client.HTTPSConnection("127.0.0.1", self.port, context=self.context, timeout=2)
        try:
            conn.request("GET", "/endpoint/calls" + ROOM, headers={"Host": "relay.granttap.com", **OWNER, **TICKET,
                                                                   "X-Fixture-Stream": "1"})
            self.assertEqual(conn.getresponse().readline(), b"ring\n")
            self.assertFalse(self.relay.stream.is_set())
        finally:
            self.relay.stream.set()
            conn.close()

    def test_signed_traffic_stays_off_upstreams(self):
        owner = {**OWNER, **TICKET}
        writer = {**WRITER, **TICKET, "X-GrantTap-Source-Room": "c" * 32}
        for path in ("/", "/ws"):
            self.denied(path + ROOM, headers={**owner, **UPGRADE})
        for path in ("/task-jobs", "/task-jobs/task0001", "/push/status", "/task-resources/writer01"):
            self.denied(path + ROOM, headers=owner)
        self.denied("/task-jobs/task0001" + ROOM, "PUT", writer)
        self.denied("/task-job-configurations/" + RECIPIENT + ROOM, "PUT", owner)
        self.denied("/task-job-writers/writer01" + ROOM, "PUT", owner)
        self.denied("/push/register" + ROOM, "POST", owner)


class Compat(ReadLimitChecks, Fixture, unittest.TestCase):
    mode = "compat"

    def test_push_and_endpoint(self):
        for method, name in [("PUT", "register"), ("POST", "register"), ("DELETE", "register"),
                             ("GET", "status"), ("PUT", "activity/register"),
                             ("POST", "activity/register"), ("DELETE", "activity/register"),
                             ("GET", "activity/subscriptions"), ("POST", "activity/update")]:
            self.forwarded("/push/" + name + ROOM, method, OWNER)
        self.forwarded("/endpoint" + ROOM + "&recipient=" + RECIPIENT, "PUT", OWNER)
        self.forwarded("/endpoint?recipient=" + RECIPIENT + "&" + ROOM[1:], headers=OWNER)
        self.forwarded("/endpoint" + ROOM, "DELETE", OWNER)

    def test_authentication_exceptions_only(self):
        for method in ("GET", "HEAD", "PUT", "POST"):
            self.forwarded(PAIR, method)
        self.denied(PAIR, "DELETE")
        self.denied(PAIR + ROOM)
        self.denied(PAIR, headers=UPGRADE)
        self.forwarded("/connect?request=synthetic", origin="web")
        for method in ("GET", "PUT"):
            self.forwarded(CONNECT, method, origin="web")
        for action in ("decision", "redirect", "passkey", "password", "add-passkey-options",
                       "add-passkey", "add-password"):
            self.forwarded(CONNECT + "/" + action, "POST", origin="web")
        self.denied(CONNECT + "/unknown", "POST")
        self.denied(CONNECT + "/decision")
        self.denied("/connect", "DELETE")

    def test_acme(self):
        path = "/.well-known/acme-challenge/granttap-test"
        token = self.root / path[1:]
        token.parent.mkdir(parents=True)
        token.write_text("synthetic")
        self.assertEqual(self.request(path, tls=False)[0], 200)
        self.assertEqual(self.request("/health", tls=False)[0], 308)

    def test_health_and_rate_limit(self):
        self.denied("/health" + ROOM)
        self.denied("/health", "POST")
        self.denied("/health", headers=UPGRADE)
        self.forwarded("/health")
        replies = [self.request("/health") for _ in range(20)]
        throttled = [headers for status, headers in replies if status == 429]
        self.assertTrue(throttled)
        for headers in throttled:
            self.assertIsNone(headers.get("X-Origin"))
            self.assertGreater(int(headers.get("Retry-After", 0)), 0)

    def test_missing_malformed_or_ambiguous(self):
        for path in ("/push/status", "/push/status?room=bad", "/push/status" + ROOM + "&" + ROOM[1:],
                     "/push/status" + ROOM + "&metadata=1", "/endpoint" + ROOM + "&recipient=bad",
                     "/push/activity/update" + ROOM, "/push/register" + ROOM, "/unknown",
                     "/push/%73tatus" + ROOM, "/push//status" + ROOM, "/push/../push/status" + ROOM):
            self.denied(path, headers=OWNER)
        for extra in ({}, WRITER, {"Authorization": "Bearer wrong"}, {**OWNER, **UPGRADE},
                      {**OWNER, "X-GrantTap-Admission": "malformed"}):
            self.denied("/push/status" + ROOM, headers=extra)

    def test_sockets(self):
        client = {**OWNER, **UPGRADE}
        self.forwarded("/ws" + ROOM, headers=client, status=101)
        self.forwarded("/" + ROOM, headers={**client, **TICKET}, status=101)
        self.denied("/" + ROOM, headers=client)
        self.denied("/ws" + ROOM, "POST", client)
        self.denied("/ws", headers=client)
        for extra in (OWNER, UPGRADE, {**client, "Upgrade": "other"}, {**client, "Connection": "close"},
                      {**client, "Sec-WebSocket-Version": "12"}, {**client, "Sec-WebSocket-Key": "bad"},
                      {**client, "X-GrantTap-Recipient-Key-Id": ""}, {**client, "X-GrantTap-Admission": "bad"}):
            self.denied("/ws" + ROOM, headers=extra)

    def test_throttled_refusals_do_not_consume_api_or_websocket_quota(self):
        before = self.relay.hits + self.web.hits
        replies = [self.request("/push/status" + ROOM) for _ in range(20)]
        self.assertEqual(self.relay.hits + self.web.hits, before)
        self.assertIn(429, [status for status, _ in replies])
        self.forwarded("/push/status" + ROOM, headers=OWNER)
        self.forwarded("/ws" + ROOM, headers={**OWNER, **UPGRADE}, status=101)

    def test_repeated_metadata_reads_cannot_starve_task_delivery(self):
        job = "/task-jobs/repeated01"
        query = ROOM + "&metadata=1"
        for _ in range(11):
            self.forwarded(job + query, headers=OWNER)
        before = self.relay.hits
        status, response = self.request(job + "?metadata=1&" + ROOM[1:], headers=OWNER)
        self.assertEqual(status, 429)
        self.assertEqual(response.get("Retry-After"), "5")
        self.assertEqual(before, self.relay.hits)
        self.forwarded(job + "/claim" + query, "POST", OWNER)
        self.forwarded(job + query, "DELETE", OWNER)
        self.forwarded("/task-jobs/repeated02" + query, headers=OWNER)
        self.forwarded(job + query, headers={**OWNER, **TICKET})
        self.forwarded(job + "?room=" + "c" * 32 + "&metadata=1", headers=OWNER)

    def test_task_routes(self):
        query = ROOM + "&metadata=1"
        for method, path in [("GET", "jobs"), ("GET", "jobs/task0001"), ("PUT", "jobs/task0001/release"),
                             ("POST", "jobs/task0001/claim"), ("POST", "jobs/task0001/finish"),
                             ("PUT", "job-configurations/" + RECIPIENT), ("PUT", "job-writers/writer01"),
                             ("DELETE", "job-writers/writer01"), ("PUT", "resources/writer01")]:
            self.forwarded("/task-" + path + query, method, OWNER)
        self.denied("/task-jobs/task0001/claim" + ROOM, "PUT", OWNER)
        self.denied("/task-job-configurations/short_id" + ROOM, "PUT", OWNER)


class Strict(Fixture, unittest.TestCase):
    mode = "strict"

    def test_ticket_required_on_both_roles_and_http(self):
        for path, headers in [("/ws", {**OWNER, **UPGRADE}), ("/", {**OWNER, **UPGRADE}),
                              ("/push/status", OWNER), ("/endpoint", OWNER), ("/task-jobs", OWNER)]:
            self.denied(path + ROOM, headers=headers)
            self.forwarded(path + ROOM, headers={**headers, **TICKET}, status=101 if "Upgrade" in headers else 200)
        self.forwarded(PAIR)
        self.forwarded(CONNECT, origin="web")

    def test_writer_scope(self):
        signed = {**WRITER, **TICKET, "X-GrantTap-Source-Room": "c" * 32}
        self.denied("/task-jobs/task0001" + ROOM, headers=WRITER)
        self.denied("/task-jobs/task0001" + ROOM, headers={**WRITER, **TICKET})
        for method in ("GET", "PUT", "DELETE"):
            self.forwarded("/task-jobs/task0001" + ROOM, method, signed)
        self.forwarded("/task-resources/writer01" + ROOM, headers=signed)
        self.denied("/task-jobs" + ROOM, headers=signed)
        self.denied("/task-jobs/task0001/claim" + ROOM, "POST", signed)
        self.denied("/task-job-writers/writer01" + ROOM, "PUT", signed)
        self.denied("/task-resources/writer01" + ROOM, "PUT", signed)


class Private(Fixture, unittest.TestCase):
    mode = "private"

    def test_self_hosted_uses_pairing_without_managed_lease(self):
        for path in ("/", "/ws"):
            self.forwarded(path + ROOM, headers={**OWNER, **UPGRADE}, status=101)
            self.denied(path + ROOM, headers=UPGRADE)
        self.forwarded("/push/status" + ROOM, headers=OWNER)
        self.denied("/push/status" + ROOM)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 deploy/test-nginx-routes.py deploy/nginx-relay.conf")
    unittest.main(argv=[sys.argv[0]], verbosity=2)
