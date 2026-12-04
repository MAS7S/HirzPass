import argparse
import json
import os
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser()
parser.add_argument("--host", default="127.0.0.1")
parser.add_argument("--port", type=int, default=int(os.getenv("PORT", "3000")))
parser.add_argument("--strictPort", action="store_true", help=argparse.SUPPRESS)
args = parser.parse_args()
if not (root / "dist" / "index.html").is_file():
    parser.error("Build the site with npm run build first.")

headers = json.loads((root / "firebase.json").read_text())["hosting"]["headers"][0]["headers"]


class HostingHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        for item in headers:
            self.send_header(item["key"], item["value"])
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


handler = partial(HostingHandler, directory=root / "dist")
with ThreadingHTTPServer((args.host, args.port), handler) as server:
    print(f"Local: http://{args.host}:{args.port}/", flush=True)
    server.serve_forever()
