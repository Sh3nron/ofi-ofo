"""Exercise the companion with local HTTPS and no physical workstation."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import ssl
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "companion"))
from desktop import Gateway, GatewayError, share, validate_command


LEASE = "L" * 24
ACTION = "A" * 24


class DesktopProtocolTests(unittest.TestCase):
    def test_tls_and_local_takeover(self):
        stopped = threading.Event()
        applied = []
        notices = []
        requests = []

        class Desktop:
            def check(self):
                pass

            def geometry(self):
                return (100, 100)

            def perform(self, command, position, check):
                check()
                applied.append(command)

            def close(self):
                pass

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                operation = self.path.rsplit("/", 1)[-1]
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append((operation, payload, self.headers["Authorization"]))
                if operation == "start":
                    result = {"leaseId": LEASE}
                elif operation == "poll":
                    if applied:
                        # Stop locally while the second response is in flight.
                        stopped.set()
                    result = {"id": ACTION, "executeWithinMs": 1500, "command": {"action": "key", "key": "tab"}}
                else:
                    result = {"ok": True}
                encoded = json.dumps(result).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

        with TemporaryDirectory(prefix="ofi-desktop-companion-") as directory:
            cert, key = Path(directory) / "cert.pem", Path(directory) / "key.pem"
            subprocess.run([
                "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                "-keyout", str(key), "-out", str(cert), "-subj", "/CN=ofi-desktop-test",
                "-addext", "subjectAltName=IP:127.0.0.1",
            ], check=True, capture_output=True)
            with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
                tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                tls.load_cert_chain(cert, key)
                server.socket = tls.wrap_socket(server.socket, server_side=True)
                thread = threading.Thread(target=server.serve_forever)
                thread.start()
                try:
                    origin = f"https://127.0.0.1:{server.server_port}"
                    with self.assertRaises(GatewayError):
                        Gateway(origin, "secret").post("start", {})
                    gateway = Gateway(origin, "secret", ssl.create_default_context(cafile=str(cert)))
                    share(gateway, "key_" + "x" * 12, "control", stopped,
                          time.monotonic() + 8, notices.append, Desktop)
                finally:
                    server.shutdown()
                    thread.join()
        self.assertEqual(applied, [{"action": "key", "key": "tab"}])
        self.assertEqual([name for name, _, _ in requests], ["start", "poll", "result", "poll", "release"])
        self.assertTrue(all(token == "Bearer secret" for _, _, token in requests))
        self.assertEqual(notices, ["active", "Local desktop share ended."])

    def test_closed_commands_and_view_only(self):
        invalid = [
            {"action": "snapshot", "command": "open a shell"},
            {"action": "type", "text": "hello\n"},
            {"action": "key", "key": "ctrl"},
            {"action": "move", "frameId": ACTION, "x": True, "y": 0},
            {"action": "click", "frameId": ACTION, "x": 4096, "y": 0, "button": "left"},
        ]
        for command in invalid:
            with self.subTest(command=command), self.assertRaises(GatewayError):
                validate_command(command, "control")
        with self.assertRaises(GatewayError):
            validate_command({"action": "key", "key": "tab"}, "view")
        validate_command({"action": "snapshot"}, "view")


if __name__ == "__main__":
    unittest.main()
