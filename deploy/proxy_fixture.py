"""A loopback upstream for the synthetic TLS route checks."""
import http.server
import socket
import subprocess
import threading


class Upstream(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        self.server.hits += 1
        if self.headers.get("X-Fixture-Hold") == "1" and self.server.hold:
            entered, release = self.server.hold
            entered.put(self.command)
            release.wait(timeout=5)
        if self.headers.get("X-Fixture-Stream") == "1":
            self.send_response(200)
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            self.wfile.write(b"5\r\nring\n\r\n")
            self.wfile.flush()
            self.server.stream.wait(timeout=5)
            self.wfile.write(b"0\r\n\r\n")
            return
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


def start_upstream(fixture, name, credentials, ticket):
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    server.name, server.hits = name, 0
    server.stream = threading.Event()
    server.credentials, server.ticket = credentials, ticket
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    fixture.addClassCleanup(server.server_close)
    fixture.addClassCleanup(server.shutdown)
    return server


def isolated_config(root, source, binary):
    # Packaged nginx builds can otherwise create files outside the test prefix.
    config = root / "nginx.conf"
    flags = subprocess.run([binary, "-V"], check=True, capture_output=True, text=True).stderr
    paths = "".join(f"{name}_temp_path {root}/{name};\n"
                    for name in ("client_body", "proxy", "fastcgi", "uwsgi", "scgi")
                    if f"--without-http_{name}_module" not in flags)
    config.write_text(f"pid {root}/nginx.pid;\nerror_log {root}/error.log;\n"
                      "events {}\nhttp {\naccess_log off;\n"
                      + paths + source + "\n}\n")
    return config
