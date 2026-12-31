"""Open Burn After Viewing on this computer. Standard library only.

The app is only the files in static/, so any web host can serve it instead.

  python3 app.py [--host 0.0.0.0] [--port 8000] [--no-browser]
"""
import argparse
import socket
import threading
import webbrowser
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

STATIC = Path(__file__).resolve().parent / "static"


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".woff2": "font/woff2",
        ".webp": "image/webp",
    }

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, *args):
        pass


def wifi_address():
    """This computer's address on the local network, or None. Nothing is sent."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        try:
            probe.connect(("10.255.255.255", 1))
            return probe.getsockname()[0]
        except OSError:
            return None


def main():
    parser = argparse.ArgumentParser(description="See an image as a matte photo print, and set it on fire.")
    parser.add_argument("--host", default="127.0.0.1",
                        help="use 0.0.0.0 to open it from other devices on your network")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--no-browser", action="store_true", help="don't open a browser tab")
    args = parser.parse_args()

    try:
        server = ThreadingHTTPServer((args.host, args.port), partial(Handler, directory=str(STATIC)))
    except OSError as error:
        raise SystemExit(f"Can't use {args.host}:{args.port} ({error.strerror}). Try --port {args.port + 1}.")

    everywhere = args.host == "0.0.0.0"
    url = f"http://{'127.0.0.1' if everywhere else args.host}:{args.port}"
    print(f"Burn After Viewing is running at {url} (Ctrl+C to stop)")
    if everywhere and (address := wifi_address()):
        print(f"On your phone, on the same Wi-Fi: http://{address}:{args.port}")
    if not args.no_browser:
        threading.Timer(0.3, webbrowser.open, [url]).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
