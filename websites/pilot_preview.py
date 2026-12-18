"""Serve one built guest page on loopback; opt in for a fixed demo venue intake."""

import argparse
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

TARGETS = {"chooser": 8765, "beer-bar": 8766, "restaurant": 8767}
INTAKE = {"restaurant": 8700, "beer-bar": 8701}
ASSETS = {"/": ("index.html", "text/html; charset=utf-8"),
          "/index.html": ("index.html", "text/html; charset=utf-8"),
          "/site.css": ("site.css", "text/css; charset=utf-8"),
          "/request.mjs": ("request.mjs", "text/javascript; charset=utf-8")}
MAX_BODY = 8192


def handler(root, target, allow_intake):
    class Preview(BaseHTTPRequestHandler):
        def log_message(self, _format, *args):
            pass

        def send_bytes(self, status, content_type, body):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            asset = ASSETS.get(urlsplit(self.path).path)
            if asset is None:
                self.send_error(404)
                return
            name, content_type = asset
            file = root / target / name
            if not file.is_file():
                self.send_error(404)
                return
            self.send_bytes(200, content_type, file.read_bytes())

        def do_POST(self):
            if not allow_intake or target not in INTAKE or self.path != "/api/booking-request":
                self.send_error(404)
                return
            if self.headers.get_content_type() != "application/json":
                self.send_error(415)
                return
            try:
                length = int(self.headers.get("Content-Length", ""))
            except ValueError:
                length = -1
            if not 0 < length <= MAX_BODY:
                self.send_error(413)
                return
            conn = http.client.HTTPConnection("127.0.0.1", INTAKE[target], timeout=5)
            try:
                conn.request(
                    "POST", "/api/booking-request", body=self.rfile.read(length),
                    headers={"Content-Type": "application/json"},
                )
                response = conn.getresponse()
                status = response.status if response.status in {201, 409, 422, 429, 503} else 503
                body = response.read(MAX_BODY + 1)
                if len(body) > MAX_BODY:
                    raise ValueError("Oversized pilot response")
            except (OSError, http.client.HTTPException, ValueError):
                status, body = 503, '{"detail":"Тестовый приём недоступен"}'.encode()
            finally:
                conn.close()
            self.send_bytes(status, "application/json; charset=utf-8", body)

    return Preview


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--target", choices=TARGETS, required=True)
    parser.add_argument("--enable-local-intake", action="store_true")
    args = parser.parse_args()
    if args.enable_local_intake and args.target not in INTAKE:
        parser.error("The chooser never accepts requests")
    with ThreadingHTTPServer(
        ("127.0.0.1", TARGETS[args.target]),
        handler(args.root.resolve(), args.target, args.enable_local_intake),
    ) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
