"""Small stdlib CDP client used only by the Rust integration checks.

It launches a private Chromium profile and talks directly to the browser's
WebSocket; no Playwright, npm packages, or production JavaScript are involved.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path
import signal
import socket
import struct
import subprocess
import time
import urllib.parse
import urllib.request


def chromium_path(root: Path, explicit: str | None = None) -> Path | None:
    candidates = [Path(p) for p in [explicit, os.environ.get("SHEET_CHROMIUM")] if p]
    for base in [root / ".browsers", root / "dist/packaged/Sheet.app/Contents/Resources/app/.browsers"]:
        if base.is_dir():
            candidates.extend(base.glob("**/chrome-headless-shell"))
            candidates.extend(base.glob("**/Chromium.app/Contents/MacOS/Chromium"))
            candidates.extend(base.glob("**/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"))
    return next((p.resolve() for p in candidates if p.is_file() and os.access(p, os.X_OK)), None)


class WebSocket:
    def __init__(self, url: str, timeout: float = 20):
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme != "ws" or parsed.hostname not in {"127.0.0.1", "localhost"}:
            raise ValueError("The verification WebSocket must be local")
        self.sock = socket.create_connection((parsed.hostname, parsed.port or 80), timeout)
        self.sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        route = parsed.path + ("?" + parsed.query if parsed.query else "")
        request = (f"GET {route} HTTP/1.1\r\nHost: {parsed.netloc}\r\nUpgrade: websocket\r\n"
                   f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n")
        self.sock.sendall(request.encode())
        head = bytearray()
        while not head.endswith(b"\r\n\r\n"):
            head.extend(self._exact(1))
            if len(head) > 65536:
                raise RuntimeError("Oversized WebSocket handshake")
        if b" 101 " not in head.split(b"\r\n", 1)[0]:
            raise RuntimeError("CDP WebSocket rejected: " + head.decode(errors="replace"))
        expected = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest())
        headers = {line.split(b":", 1)[0].lower(): line.split(b":", 1)[1].strip()
                   for line in bytes(head).split(b"\r\n")[1:] if b":" in line}
        if headers.get(b"sec-websocket-accept") != expected:
            raise RuntimeError("Invalid WebSocket handshake hash")

    def _exact(self, count: int) -> bytes:
        chunks = bytearray()
        while len(chunks) < count:
            part = self.sock.recv(count - len(chunks))
            if not part:
                raise EOFError("CDP WebSocket closed")
            chunks.extend(part)
        return bytes(chunks)

    def send(self, payload: bytes, opcode: int = 1):
        mask = os.urandom(4)
        size = len(payload)
        head = bytes([0x80 | opcode, 0x80 | (size if size < 126 else 126 if size < 65536 else 127)])
        if size >= 126:
            head += struct.pack("!H" if size < 65536 else "!Q", size)
        self.sock.sendall(head + mask + bytes(v ^ mask[i % 4] for i, v in enumerate(payload)))

    def receive(self) -> dict:
        message = bytearray()
        while True:
            first, second = self._exact(2)
            opcode, final = first & 15, first & 128
            size = second & 127
            if size == 126:
                size = struct.unpack("!H", self._exact(2))[0]
            elif size == 127:
                size = struct.unpack("!Q", self._exact(8))[0]
            if size > 64 * 1024 * 1024:
                raise RuntimeError("Oversized CDP frame")
            mask = self._exact(4) if second & 128 else None
            payload = self._exact(size)
            if mask:
                payload = bytes(v ^ mask[i % 4] for i, v in enumerate(payload))
            if opcode == 8:
                raise EOFError("CDP WebSocket closed")
            if opcode == 9:
                self.send(payload, 10)
                continue
            if opcode == 10:
                continue
            message.extend(payload)
            if final:
                return json.loads(message)

    def close(self):
        self.sock.close()


class Browser:
    def __init__(self, executable: Path, profile: Path, log: Path):
        self.events: list[dict] = []
        self.sequence = 0
        self.session = None
        self.ws = None
        self.log = log.open("wb")
        self.process = subprocess.Popen([
            str(executable), "--headless", "--disable-gpu", "--no-first-run",
            "--no-default-browser-check", "--disable-background-networking",
            "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
            "--window-size=1512,900", f"--user-data-dir={profile}", "about:blank",
        ], stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log, start_new_session=True)
        try:
            deadline = time.monotonic() + 20
            active = profile / "DevToolsActivePort"
            while not active.is_file():
                if self.process.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError("Owned Chromium failed to start; see browser.log")
                time.sleep(.1)
            port, route = active.read_text().splitlines()[:2]
            self.ws = WebSocket(f"ws://127.0.0.1:{port}{route}")
            target = self.call("Target.createTarget", {"url": "about:blank"})["targetId"]
            self.session = self.call("Target.attachToTarget", {"targetId": target, "flatten": True})["sessionId"]
            for domain in ["Page", "Runtime", "Network", "Log"]:
                self.call(domain + ".enable")
            self.call("Emulation.setDeviceMetricsOverride", {"width": 1512, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        except BaseException:
            self.close()
            raise

    def call(self, method: str, params: dict | None = None) -> dict:
        self.sequence += 1
        message = {"id": self.sequence, "method": method, "params": params or {}}
        if self.session:
            message["sessionId"] = self.session
        self.ws.send(json.dumps(message).encode())
        while True:
            response = self.ws.receive()
            if response.get("id") == self.sequence:
                if "error" in response:
                    raise RuntimeError(f"{method}: {response['error']}")
                return response.get("result", {})
            self.events.append(response)

    def evaluate(self, expression: str):
        result = self.call("Runtime.evaluate", {"expression": expression, "returnByValue": True, "awaitPromise": True})
        if "exceptionDetails" in result:
            raise RuntimeError("Browser evaluation failed: " + json.dumps(result["exceptionDetails"]))
        return result.get("result", {}).get("value")

    def until(self, expression: str, timeout: float = 15):
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            last = self.evaluate(expression)
            if last:
                return last
            time.sleep(.1)
        raise AssertionError(f"Browser condition did not become true: {expression[:200]} (last value {last!r})")

    def click(self, selector: str):
        position = self.evaluate("(() => {const e=document.querySelector(" + json.dumps(selector) + ");if(!e)return null;const b=e.getBoundingClientRect();return b.width&&b.height?{x:b.x+b.width/2,y:b.y+b.height/2}:null})()")
        if not position:
            raise AssertionError(f"Missing or hidden clickable element {selector}")
        for kind in ["mousePressed", "mouseReleased"]:
            self.call("Input.dispatchMouseEvent", {"type": kind, "button": "left", "clickCount": 1, **position})

    def screenshot(self, path: Path):
        shot = self.call("Page.captureScreenshot", {"format": "png", "captureBeyondViewport": False})
        path.write_bytes(base64.b64decode(shot["data"]))

    def close(self):
        if self.ws:
            self.ws.close()
        if self.process.poll() is None:
            os.killpg(self.process.pid, signal.SIGTERM)
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(self.process.pid, signal.SIGKILL)
                self.process.wait()
        self.log.close()
