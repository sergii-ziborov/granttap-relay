"""A loopback upstream for the synthetic TLS route checks."""
import http.server
import socket


class Upstream(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        self.server.hits += 1
        status = 101 if self.headers.get("Upgrade") == "websocket" else 200
        self.send_response(status)
        self.send_header("X-Origin", self.server.name)
        if all(self.headers.get(k) == v for k, v in self.server.ticket.items()):
            self.send_header("X-Received-Ticket", "yes")
        if any(self.headers.get("Authorization") == h["Authorization"] for h in self.server.credentials):
            self.send_header("X-Received-Credential", "yes")
        self.send_header("X-Target", self.command + " " + self.path)
        if status == 101:
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "Upgrade")
            self.close_connection = True
        self.send_header("Content-Length", "0")
        self.end_headers()

    do_HEAD = do_GET
    do_PUT = do_GET
    do_DELETE = do_GET
    do_POST = do_GET

    def log_message(self, *_args):
        pass


def unused_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]
