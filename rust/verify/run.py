#!/usr/bin/env python3
"""Exercise the Rust runtime with disposable data, HTTP, MCP, and real Chromium.

Python is a development test dependency only. The server under test must be a
native executable; this harness never starts Node or the user's desktop app.
"""
from __future__ import annotations

import argparse
import base64
import copy
from datetime import datetime, timezone
import http.client
import json
import os
from pathlib import Path
import re
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.parse

from cdp import Browser, chromium_path

ROOT = Path(__file__).resolve().parents[2]


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def node_in(file, node_id):
    def visit(value):
        if isinstance(value, dict):
            if value.get("id") == node_id:
                return value
            for child in value.get("pages", []) + value.get("children", []):
                found = visit(child)
                if found:
                    return found
        return None
    result = visit(file)
    require(result is not None, f"Node {node_id} is absent")
    return result


def image_dimensions(data):
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png", struct.unpack(">II", data[16:24])
    if data.startswith(b"\xff\xd8"):
        offset = 2
        while offset + 4 <= len(data):
            if data[offset] != 255:
                offset += 1
                continue
            marker = data[offset + 1]
            offset += 2
            if marker in {0xD8, 0xD9}:
                continue
            if marker in {0xC0, 0xC1, 0xC2, 0xC3}:
                height, width = struct.unpack(">HH", data[offset + 3:offset + 7])
                return "image/jpeg", (width, height)
            length = struct.unpack(">H", data[offset:offset + 2])[0]
            require(length >= 2, "Invalid JPEG marker")
            offset += length
    raise AssertionError("Response is not a valid PNG or JPEG image")


class Harness:
    def __init__(self, options):
        self.options = options
        self.origin = f"http://127.0.0.1:{options.port}"
        self.output = options.output.resolve()
        self.output.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix="sheet-rust-verify-")
        self.data = Path(self.temp.name) / "data"
        self.data.mkdir()
        self.results = []
        self.process = None
        self.browser = None
        self.log = None
        self.token = None
        self.file_id = None
        self.board_id = None
        self.text_id = None
        self.frame_id = None
        self.rpc_id = 0
        self.baseline_snapshot = None
        self.started = datetime.now(timezone.utc).isoformat()

    def request(self, method, route, data=None, headers=None, authenticated=False, timeout=40):
        headers = dict(headers or {})
        if authenticated:
            require(self.token is not None, "No bootstrap token available")
            headers["Authorization"] = "Bearer " + self.token
        if data is not None and not isinstance(data, (str, bytes)):
            data = json.dumps(data).encode()
            headers.setdefault("Content-Type", "application/json")
        connection = http.client.HTTPConnection("127.0.0.1", self.options.port, timeout=timeout)
        try:
            connection.request(method, route, body=data, headers=headers)
            response = connection.getresponse()
            raw = response.read()
            content_type = response.getheader("Content-Type", "")
            payload = None
            if raw and ("json" in content_type or raw[:1] in {b"{", b"["}):
                payload = json.loads(raw)
            elif "text/event-stream" in content_type:
                entries = [line[5:].strip() for line in raw.decode().splitlines() if line.startswith("data:")]
                payload = json.loads(entries[-1]) if entries else None
            return response.status, dict(response.getheaders()), raw, payload
        finally:
            connection.close()

    def json(self, method, route, data=None, authenticated=False):
        status, _, raw, value = self.request(method, route, data, authenticated=authenticated)
        require(200 <= status < 300, f"{method} {route} returned {status}: {raw[:500]!r}")
        require(value is not None, f"{route} did not return JSON")
        return value

    def bootstrap(self):
        return self.json("GET", "/api/bootstrap")

    def ui(self, op, args=None):
        return self.json("POST", "/api/ui", {"op": op, "args": args or {}}, authenticated=True)

    def rpc(self, method, params=None):
        self.rpc_id += 1
        message = {"jsonrpc": "2.0", "id": self.rpc_id, "method": method}
        if params is not None:
            message["params"] = params
        status, _, raw, result = self.request("POST", "/mcp", message, headers={"Accept": "application/json, text/event-stream"})
        require(status == 200, f"MCP {method} returned HTTP {status}: {raw[:300]!r}")
        require(isinstance(result, dict) and result.get("id") == self.rpc_id, "MCP response ID is incorrect")
        return result

    def tool_result(self, name, args=None):
        reply = self.rpc("tools/call", {"name": name, "arguments": args or {}})
        require("error" not in reply, f"MCP error: {reply.get('error')}")
        return reply["result"]

    def tool(self, name, args=None):
        result = self.tool_result(name, args)
        require(not result.get("isError"), f"{name}: {result.get('content')}")
        texts = [part["text"] for part in result.get("content", []) if part.get("type") == "text"]
        require(texts, f"{name} returned no text content")
        try:
            return json.loads(texts[-1])
        except json.JSONDecodeError:
            return texts[-1]

    def check(self, key, label, function, needs=()):
        start = time.monotonic()
        completed = {r["id"]: r["status"] for r in self.results}
        blocked = [dep for dep in needs if completed.get(dep) != "pass"]
        record = {"id": key, "check": label}
        if blocked:
            record.update(status="blocked", detail="Prerequisites did not pass: " + ", ".join(blocked))
        else:
            try:
                detail = function()
                record.update(status="pass", detail=detail or "")
            except Exception as error:
                record.update(status="fail", detail=f"{type(error).__name__}: {error}")
                (self.output / f"{key}.trace.txt").write_text(traceback.format_exc())
        record["seconds"] = round(time.monotonic() - start, 3)
        self.results.append(record)
        print(f"[{record['status'].upper():7}] {label}" + (f": {record['detail']}" if record["detail"] else ""), flush=True)
        self.write_report()

    def skipped(self, key, label, reason):
        self.results.append({"id": key, "check": label, "status": "skipped", "detail": reason, "seconds": 0})
        print(f"[SKIPPED] {label}: {reason}", flush=True)

    def write_report(self):
        counts = {status: sum(r["status"] == status for r in self.results) for status in ["pass", "fail", "blocked", "skipped"]}
        report = {"started": self.started, "server": str(self.options.server.resolve()), "assets": str(self.options.assets.resolve()),
                  "origin": self.origin, "isolatedData": str(self.data), "counts": counts,
                  "complete": bool(self.results) and counts["fail"] == counts["blocked"] == counts["skipped"] == 0,
                  "checks": self.results}
        (self.output / "report.json").write_text(json.dumps(report, indent=2) + "\n")

    def start(self):
        require(self.options.port != 4317, "Refusing to use the user's default port 4317")
        with socket.socket() as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind(("127.0.0.1", self.options.port))
            except OSError as error:
                raise AssertionError(f"Port {self.options.port} is occupied; no existing process was changed") from error
        binary = self.options.server.resolve()
        require(binary.is_file(), f"Rust server binary not built: {binary}")
        with binary.open("rb") as source:
            magic = source.read(4)
        require(magic in {b"\x7fELF", b"\xcf\xfa\xed\xfe", b"\xce\xfa\xed\xfe", b"\xca\xfe\xba\xbe"} or magic[:2] == b"MZ", "Server must be a compiled native executable")
        self.log = (self.output / "server.log").open("ab")
        environment = dict(os.environ)
        environment.pop("SHEET_DATA_DIR", None)
        environment.pop("PORT", None)
        environment.pop("SHEET_PORT", None)
        if os.name != "nt":
            environment["PATH"] = "/usr/bin:/bin"
        self.process = subprocess.Popen([str(binary), "--data-dir", str(self.data), "--assets-dir", str(self.options.assets.resolve()), "--port", str(self.options.port)],
                                        cwd=ROOT, env=environment, stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log, start_new_session=True)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            require(self.process.poll() is None, f"Rust server exited {self.process.returncode}; see server.log")
            try:
                response = self.json("GET", "/api/health")
                require(Path(response["data"]).resolve() == self.data.resolve(), "Server used a different data directory")
                require(response["pid"] == self.process.pid, "Health belongs to an unexpected process")
                require(response.get("runtime") == "rust", "Health must identify the native runtime as rust")
                return f"Native pid {self.process.pid}; private data directory"
            except (ConnectionError, OSError):
                time.sleep(.1)
        raise AssertionError("Rust server did not become ready within 30 seconds")

    def stop(self, strict=True):
        if self.process and self.process.poll() is None:
            self.process.send_signal(signal.SIGINT)
            try:
                code = self.process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                os.killpg(self.process.pid, signal.SIGKILL)
                self.process.wait()
                if strict:
                    raise AssertionError("Server did not stop after SIGINT")
            else:
                if strict:
                    require(code == 0, f"Graceful server stop returned {code}")
        if self.log:
            self.log.close()
            self.log = None

    def bootstrap_check(self):
        state = self.bootstrap()
        require(isinstance(state.get("token"), str) and len(state["token"]) >= 24, "Missing/short local bearer token")
        self.token = state["token"]
        for field in ["file", "files", "activeFileId", "openTabs", "pinnedFileIds", "history"]:
            require(field in state, f"Bootstrap omitted {field}")
        require(state["file"].get("schema") == 7, "Bootstrap is not a schema-7 design")

    def security(self):
        for route in ["/api/bootstrap", "/mcp"]:
            status, _, _, _ = self.request("POST" if route == "/mcp" else "GET", route, {} if route == "/mcp" else None, headers={"Origin": "https://evil.invalid"})
            require(status == 403, f"Foreign Origin on {route}: expected 403, received {status}")
        status, _, _, _ = self.request("GET", "/api/bootstrap", headers={"Host": "evil.invalid"})
        require(status == 403, f"DNS rebinding Host accepted ({status})")
        for headers in [{}, {"Authorization": "Bearer wrong-token"}]:
            status, _, _, _ = self.request("POST", "/api/ui", {"op": "create_file", "args": {"name": "Unauthorized"}}, headers=headers)
            require(status == 401, f"Missing/invalid token accepted ({status})")
        status, _, _, _ = self.request("GET", "/%2e%2e/MIGRATION.md")
        require(status in {400, 403, 404}, f"Static path traversal accepted ({status})")

    def mcp_contract(self):
        initialized = self.rpc("initialize", {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "rust-regression", "version": "1"}})
        require("error" not in initialized, f"Initialize failed: {initialized}")
        result = initialized.get("result", {})
        require(result.get("serverInfo", {}).get("name") == "sheet", "MCP server identity changed")
        require("tools" in result.get("capabilities", {}), "Tools capability absent")
        listed = self.rpc("tools/list").get("result", {}).get("tools", [])
        expected = json.loads((ROOT / "src/server/tool-schemas.json").read_text())
        require({t["name"] for t in listed} == {t["name"] for t in expected}, "MCP tool names differ from the existing 35-tool contract")
        require(len(listed) == len(expected) == 35, f"Expected 35 tools, received {len(listed)}")
        actual = {t["name"]: t for t in listed}
        for tool in expected:
            schema = actual[tool["name"]].get("inputSchema", {})
            require(schema == tool["inputSchema"], f"Input schema changed for {tool['name']}")
        status, _, _, _ = self.request("GET", "/mcp")
        require(status == 405, f"Stateless MCP GET should return 405, received {status}")

    def guide(self):
        content = self.tool("get_guide", {"topic": "sheet-mcp-instructions"})
        require(isinstance(content, str) and "Review Checkpoints" in content, "Existing agent guide is missing")

    def stdio(self):
        binary = self.options.mcp or self.options.server.parent / "sheet-mcp"
        require(binary.is_file(), f"Rust stdio bridge not built: {binary}")
        messages = [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "rust-stdio-regression", "version": "1"}}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "list_files", "arguments": {}}},
        ]
        environment = {**os.environ, "SHEET_URL": self.origin}
        if os.name != "nt":
            environment["PATH"] = "/usr/bin:/bin"
        process = subprocess.Popen([str(binary.resolve()), "--url", self.origin], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=environment, start_new_session=True)
        try:
            output, error = process.communicate("".join(json.dumps(m) + "\n" for m in messages), timeout=40)
            require(process.returncode == 0, f"Stdio bridge exited {process.returncode}: {error[:500]}")
            responses = [json.loads(line) for line in output.splitlines() if line.strip()]
            require([r.get("id") for r in responses] == [1, 2, 3], "Stdio output contains extra logs, missing responses, or a notification response")
            require(all("result" in r and "error" not in r for r in responses), f"Stdio protocol error: {responses}")
            require(len(responses[1]["result"].get("tools", [])) == 35, "Stdio bridge omitted tools")
            result = responses[2]["result"]
            require(not result.get("isError"), f"Stdio list_files failed: {result}")
            texts = [c["text"] for c in result.get("content", []) if c.get("type") == "text"]
            files = json.loads(texts[-1])["files"]
            require(any(f["id"] == self.file_id for f in files), "Stdio bridge did not reach the isolated workspace")
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()

    def create_fixture(self):
        created = self.tool("create_file", {"name": "Rust regression"})
        self.file_id = created.get("fileId")
        require(bool(self.file_id), f"create_file contract requires fileId: {created}")
        board = self.tool("create_artboard", {"fileId": self.file_id, "name": "Landing", "styles": {"width": "1200px", "height": "800px", "backgroundColor": "#FFFFFF", "padding": "64px", "gap": "24px"}})
        self.board_id = board["id"]
        written = self.tool("write_html", {"fileId": self.file_id, "targetNodeId": self.board_id, "mode": "insert-children",
                                             "html": '<div layer-name="Hero" style="display:flex;flex-direction:column;gap:12px"><div layer-name="Title" style="font-family:system-ui;font-size:56px;font-weight:700;color:#111111">Quiet tools</div><div layer-name="Body" style="font-size:18px;color:#555555">for loud ideas.</div></div>'})
        ids = [n["id"] for n in written["createdNodes"]]
        require(len(ids) == 3, f"Expected frame + two text layers, received {written}")
        self.frame_id, self.text_id, self.body_id = ids
        state = self.bootstrap()
        require(state["activeFileId"] == self.file_id, "Created file is not active")
        require(node_in(state["file"], self.text_id)["text"] == "Quiet tools", "Imported text changed")
        require(node_in(state["file"], self.board_id)["styles"]["backgroundColor"] == "#FFFFFF", "Dark UI changed the user's white artboard")

    def validation(self):
        before = copy.deepcopy(self.bootstrap()["file"])
        invalid = [
            ("unknown_regression_tool", {}),
            ("create_artboard", {"fileId": self.file_id, "name": "Invalid", "styles": {"width": "120px"}}),
            ("write_html", {"fileId": self.file_id, "targetNodeId": self.board_id, "mode": "invalid-mode", "html": "<div>bad</div>"}),
            ("update_styles", {"fileId": self.file_id, "updates": "not-an-array"}),
        ]
        for name, args in invalid:
            result = self.tool_result(name, args)
            require(result.get("isError") is True, f"Invalid {name} arguments did not return MCP isError")
        require(self.bootstrap()["file"] == before, "Invalid requests mutated the design")
        status, _, _, _ = self.request("POST", "/api/ui", "{", headers={"Content-Type": "application/json"}, authenticated=True)
        require(status in {400, 422}, f"Malformed JSON should return 400/422, received {status}")

    def atomicity(self):
        before = copy.deepcopy(self.bootstrap()["file"])
        result = self.tool_result("update_styles", {"fileId": self.file_id, "updates": [
            {"nodeIds": [self.text_id], "styles": {"fontSize": "99px"}},
            {"nodeIds": ["missing-regression-node"], "styles": {"color": "#FF0000"}},
        ]})
        require(result.get("isError") is True, "Missing second node did not reject the batch")
        require(self.bootstrap()["file"] == before, "Failed multi-update partially changed the document or revision")
        result = self.tool_result("move_nodes", {"fileId": self.file_id, "moves": [{"nodeId": self.frame_id, "parentId": self.text_id}]})
        require(result.get("isError") is True, "Moving a frame into its descendant was accepted")
        require(self.bootstrap()["file"] == before, "Failed cyclic move changed the document")

    def imported_content_security(self):
        attack = '<script>window.__rustVerificationAttack=1</script><div onclick="window.__rustVerificationAttack=1" style="color:red">Safe text</div><svg width="20" height="20" onload="window.__rustVerificationAttack=1"><script>window.__rustVerificationAttack=1</script><path d="M0 0L20 20" onclick="window.__rustVerificationAttack=1" href="javascript:window.__rustVerificationAttack=1"/></svg>'
        board = self.tool("create_artboard", {"fileId": self.file_id, "name": "Import security", "styles": {"width": "200px", "height": "100px"}})
        written = self.tool("write_html", {"fileId": self.file_id, "targetNodeId": board["id"], "mode": "insert-children", "html": attack})
        require(written.get("createdNodes"), "Sanitizer discarded all harmless imported content")
        file = self.bootstrap()["file"]
        subtree = json.dumps(node_in(file, board["id"]))
        require("Safe text" in subtree, "Sanitizer lost harmless text")
        require("__rustVerificationAttack" not in subtree, "Imported script/handler payload survived into saved document")
        require(not re.search(r"javascript\s*:", subtree, re.I), "Executable imported URL survived")
        before = copy.deepcopy(file)
        rejected = self.tool_result("update_styles", {"fileId": self.file_id, "updates": [{"nodeIds": [self.board_id], "styles": {"backgroundImage": "url(javascript:window.__rustVerificationAttack=1)"}}]})
        require(rejected.get("isError") is True, "Executable CSS URL was accepted")
        require(self.bootstrap()["file"] == before, "Rejected executable CSS mutated the design")

    def undo_redo(self):
        reply = self.ui("update_styles", {"fileId": self.file_id, "updates": [{"nodeIds": [self.text_id], "styles": {"fontSize": "64px"}}]})
        require("result" in reply and "snapshot" in reply, "UI response shape changed")
        require(node_in(reply["snapshot"]["file"], self.text_id)["styles"]["fontSize"] == "64px", "UI style update did not apply")
        self.ui("undo", {"fileId": self.file_id})
        require(node_in(self.bootstrap()["file"], self.text_id)["styles"]["fontSize"] == "56px", "Undo did not restore 56px")
        self.ui("redo", {"fileId": self.file_id})
        require(node_in(self.bootstrap()["file"], self.text_id)["styles"]["fontSize"] == "64px", "Redo did not restore 64px")
        self.ui("undo", {"fileId": self.file_id})

    def sse(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.options.port, timeout=8)
        try:
            connection.request("GET", "/api/events")
            response = connection.getresponse()
            require(response.status == 200 and "text/event-stream" in response.getheader("Content-Type", ""), "SSE endpoint is missing")
            def next_snapshot():
                for _ in range(100):
                    line = response.readline().decode().strip()
                    if line.startswith("data:"):
                        data = json.loads(line[5:])
                        if "file" in data:
                            return data
                raise AssertionError("SSE did not send a full snapshot")
            initial = next_snapshot()
            require(initial["file"]["id"] == self.file_id, "SSE initial file mismatch")
            self.tool("rename_nodes", {"fileId": self.file_id, "updates": [{"nodeId": self.frame_id, "name": "Live Hero"}]})
            for _ in range(20):
                updated = next_snapshot()
                if node_in(updated["file"], self.frame_id)["name"] == "Live Hero":
                    return
            raise AssertionError("Agent edit never reached the SSE stream")
        finally:
            connection.close()

    def tokens(self):
        self.tool("create_tokens", {"fileId": self.file_id, "tokens": [{"type": "color", "name": "--color-regression", "value": "#123456"}]})
        self.tool("update_styles", {"fileId": self.file_id, "updates": [{"nodeIds": [self.text_id], "styles": {"color": "var(--color-regression)"}}]})
        self.tool("set_tokens", {"fileId": self.file_id, "tokens": [{"name": "--color-regression", "newName": "--color-ink"}]})
        file = self.bootstrap()["file"]
        require(node_in(file, self.text_id)["styles"]["color"] == "var(--color-ink)", "Renaming a token did not rewrite references")
        listed = self.tool("get_tokens", {"fileId": self.file_id})
        require(any(t["name"] == "--color-ink" for t in listed.get("tokens", [])), "get_tokens omitted the renamed token")

    def file_tabs(self):
        other = self.tool("create_file", {"name": "Second Rust file"})["fileId"]
        self.ui("set_pinned", {"fileId": self.file_id, "pinned": True})
        self.ui("open_file", {"fileId": self.file_id})
        self.ui("open_file", {"fileId": self.file_id})
        state = self.bootstrap()
        require(state["openTabs"].count(self.file_id) == 1, "Opening an existing tab duplicated it")
        require(self.file_id in state["pinnedFileIds"], "Pin did not persist in workspace")
        self.ui("close_tab", {"fileId": other})
        listed = self.tool("list_files")
        require(other in [f["id"] for f in listed["files"]], "Closing a tab deleted its file")
        require(other not in self.bootstrap()["openTabs"], "Closing a tab did not close it")

    def rendered_geometry(self):
        info = self.tool("get_node_info", {"fileId": self.file_id, "nodeId": self.text_id})
        require(info.get("component") == "Text", f"Unexpected text component: {info}")
        require(isinstance(info.get("width"), (float, int)) and info["width"] > 200, f"Text has no real measured geometry: {info}")
        require(isinstance(info.get("height"), (float, int)) and info["height"] > 10, f"Text has no measured height: {info}")
        for key in ["worldX", "worldY", "x", "y"]:
            require(isinstance(info.get(key), (float, int)), f"Geometry omitted {key}")

    def screenshot(self):
        result = self.tool_result("get_screenshot", {"fileId": self.file_id, "nodeId": self.board_id})
        require(not result.get("isError"), f"Screenshot failed: {result}")
        image = next((c for c in result.get("content", []) if c.get("type") == "image"), None)
        require(image is not None, "MCP screenshot returned no image")
        raw = base64.b64decode(image["data"], validate=True)
        mime, size = image_dimensions(raw)
        (self.output / ("artboard.jpg" if mime == "image/jpeg" else "artboard.png")).write_bytes(raw)
        require(mime == image["mimeType"] == "image/jpeg", f"Screenshot format changed: {mime}, {image['mimeType']}")
        require(size == (1200, 800), f"Screenshot dimensions changed: {size}")
        require(len(raw) > 1000, "Screenshot is suspiciously empty")

    def export(self, format):
        query = urllib.parse.urlencode({"fileId": self.file_id, "nodeId": self.board_id, "format": format, "scale": "1x"})
        status, headers, raw, _ = self.request("GET", "/api/export?" + query, authenticated=True, timeout=60)
        require(status == 200, f"{format} export returned {status}: {raw[:400]!r}")
        content_type = next((v for k, v in headers.items() if k.lower() == "content-type"), "")
        if format == "png":
            require(content_type.startswith("image/png"), f"PNG MIME type: {content_type}")
            require(image_dimensions(raw) == ("image/png", (1200, 800)), "PNG dimensions or signature incorrect")
        else:
            require(content_type.startswith("application/pdf") and raw.startswith(b"%PDF-"), "PDF export is not a PDF")
            require(b"%%EOF" in raw[-1024:], "PDF export is truncated")
        (self.output / ("export." + format)).write_bytes(raw)

    def preview(self):
        query = urllib.parse.urlencode({"fileId": self.file_id})
        status, _, raw, _ = self.request("GET", "/api/file-preview?" + query, authenticated=True)
        require(status == 200, f"File preview returned {status}")
        mime, size = image_dimensions(raw)
        require(mime == "image/png" and size[0] > 0 and size[1] > 0, "File preview is not a real PNG")
        (self.output / "file-preview.png").write_bytes(raw)

    def static_ui(self):
        status, _, raw, _ = self.request("GET", "/")
        require(status == 200, f"UI document returned {status}")
        html = raw.decode()
        require(re.search(r'data-theme=["\']dark["\']', html), "HTML does not declare dark appearance before first paint")
        require("spectrum" in html.lower(), "Spectrum CSS is absent from the UI document")
        require(not re.search(r"(?:src|from)\s*=?.*?\.mjs", html), "UI still imports legacy application .mjs")
        require("sheet_ui.js" in html, "UI document does not initialize generated Rust WASM glue")
        status, headers, wasm, _ = self.request("GET", "/pkg/sheet_ui_bg.wasm")
        require(status == 200 and wasm.startswith(b"\0asm\1\0\0\0"), "Compiled Rust WASM asset is missing or invalid")
        require(any(k.lower() == "content-type" and v.startswith("application/wasm") for k, v in headers.items()), "WASM response needs application/wasm MIME type")
        status, _, glue, _ = self.request("GET", "/pkg/sheet_ui.js")
        require(status == 200 and b"wasm" in glue, "Generated WASM bindings are missing")

    def browser_start(self):
        executable = chromium_path(ROOT, self.options.chromium)
        require(executable is not None, "No Chromium found; use --chromium with a local executable")
        self.browser = Browser(executable, Path(self.temp.name) / "browser", self.output / "browser.log")
        self.browser.call("Emulation.setEmulatedMedia", {"features": [{"name": "prefers-color-scheme", "value": "light"}]})
        self.browser.call("Page.addScriptToEvaluateOnNewDocument", {"source": "try { for (const k of ['sheet-theme','sheet-ui-theme','theme']) localStorage.setItem(k,'light'); } catch (_) {}"})
        self.browser.call("Page.navigate", {"url": self.origin + "/?file=" + self.file_id})
        self.browser.until("document.readyState==='complete' && !!document.querySelector('[data-id=\"" + self.board_id + "\"]')", timeout=25)
        require(self.browser.evaluate("document.documentElement.dataset.theme") == "dark", "Light stored preference changed dark-only appearance")
        require("dark" in self.browser.evaluate("getComputedStyle(document.documentElement).colorScheme"), "Root color-scheme does not stay dark")
        resources = self.browser.evaluate("performance.getEntriesByType('resource').map(r=>r.name)")
        require(any("sheet_ui_bg.wasm" in u for u in resources), "No compiled WASM was loaded")
        require(not any(re.search(r"/app/.*\.mjs", u) for u in resources), "Legacy JavaScript editor was loaded")
        board_color = self.browser.evaluate("getComputedStyle(document.querySelector('[data-id=\"" + self.board_id + "\"]')).backgroundColor")
        require(board_color == "rgb(255, 255, 255)", f"Dark UI modified the white design artboard ({board_color})")
        self.browser.screenshot(self.output / "rust-editor.png")

    def browser_live(self):
        self.tool("set_text_content", {"fileId": self.file_id, "updates": [{"nodeId": self.text_id, "textContent": "Live Rust canvas"}]})
        self.browser.until("document.querySelector('[data-id=\"" + self.text_id + "\"]')?.textContent==='Live Rust canvas'")
        self.browser.until("!!document.querySelector('.board.working')")
        self.tool("finish_working_on_nodes", {"fileId": self.file_id})
        self.browser.until("!document.querySelector('.board.working')")

    def browser_inspector(self):
        for node_id in [self.board_id, self.frame_id]:
            row = '#layers [data-layer="' + node_id + '"]'
            if self.browser.evaluate("document.querySelector(" + json.dumps(row) + ")?.getAttribute('aria-expanded')==='false'"):
                self.browser.click(row + " .twisty")
        selector = '#layers [data-layer="' + self.text_id + '"]'
        self.browser.click(selector)
        field = '#inspector input[data-inspector-key="fontSize"], #inspector input[data-key="fontSize"]'
        self.browser.until("!!document.querySelector(" + json.dumps(field) + ")")
        self.browser.evaluate("(() => { const e=document.querySelector(" + json.dumps(field) + ");e.focus();e.select(); })()")
        self.browser.call("Input.insertText", {"text": "68"})
        for kind in ["keyDown", "keyUp"]:
            self.browser.call("Input.dispatchKeyEvent", {"type": kind, "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13})
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if node_in(self.bootstrap()["file"], self.text_id)["styles"].get("fontSize") == "68px":
                break
            time.sleep(.1)
        else:
            raise AssertionError("Rust inspector input did not update the server")
        self.browser.until("document.querySelector('[data-id=\"" + self.text_id + "\"]')?.style.fontSize==='68px'")
        self.browser.evaluate("document.activeElement?.blur()")
        modifiers = 4 if sys.platform == "darwin" else 2
        self.browser.call("Input.dispatchKeyEvent", {"type": "keyDown", "key": "z", "code": "KeyZ", "modifiers": modifiers, "windowsVirtualKeyCode": 90})
        self.browser.call("Input.dispatchKeyEvent", {"type": "keyUp", "key": "z", "code": "KeyZ", "modifiers": modifiers, "windowsVirtualKeyCode": 90})
        self.browser.until("document.querySelector('[data-id=\"" + self.text_id + "\"]')?.style.fontSize==='56px'")

    def browser_errors(self):
        self.browser.evaluate("true")
        errors = []
        for event in self.browser.events:
            if event.get("method") == "Runtime.exceptionThrown":
                errors.append(event.get("params", {}).get("exceptionDetails"))
            elif event.get("method") == "Log.entryAdded" and event.get("params", {}).get("entry", {}).get("level") == "error":
                errors.append(event["params"]["entry"])
        (self.output / "browser-errors.json").write_text(json.dumps(errors, indent=2))
        require(not errors, f"Browser reported {len(errors)} errors; see browser-errors.json")
        require(not self.browser.evaluate("Boolean(window.__rustVerificationAttack)"), "Imported test payload executed in the editor")

    def no_node(self):
        listing = subprocess.check_output(["ps", "-axo", "pid=,ppid=,comm="], text=True)
        processes = []
        for row in listing.splitlines():
            parts = row.strip().split(None, 2)
            if len(parts) == 3:
                processes.append((int(parts[0]), int(parts[1]), parts[2]))
        owned = {self.process.pid}
        while True:
            expanded = owned | {pid for pid, parent, _ in processes if parent in owned}
            if expanded == owned:
                break
            owned = expanded
        forbidden = [(pid, command) for pid, _, command in processes if pid in owned and re.search(r"(?:^|/)(?:node|electron)(?:$|\s|/)", command, re.I)]
        require(not forbidden, f"Rust runtime spawned Node/Electron: {forbidden}")

    def persisted(self):
        self.tool("finish_working_on_nodes", {"fileId": self.file_id})
        self.ui("open_file", {"fileId": self.file_id})
        before = self.bootstrap()
        self.stop()
        saved = [json.loads(path.read_text()) for path in (self.data / "Designs").glob("*.json")]
        document = next((f for f in saved if f.get("id") == self.file_id), None)
        require(document is not None and document.get("schema") == 7, "Schema-7 file was not saved")
        require(document == before["file"], "Saved design differs from the last API snapshot")
        require(len([f for f in saved if f.get("id") == self.file_id]) == 1, "Duplicate saved files for one design ID")
        self.start()
        after = self.bootstrap()
        self.token = after["token"]
        require(after["file"] == before["file"], "Restart changed the saved document")
        for field in ["activeFileId", "openTabs", "pinnedFileIds"]:
            require(after[field] == before[field], f"Restart changed {field}")
        self.stop()

    def run(self):
        c = self.check
        c("startup", "Native Rust startup on isolated port/data", self.start)
        c("bootstrap", "Bootstrap preserves schema-7 workspace contract", self.bootstrap_check, ["startup"])
        c("security", "Host, Origin, bearer token and static traversal protection", self.security, ["bootstrap"])
        c("mcp", "MCP initialization and exact 35 tool schemas", self.mcp_contract, ["startup"])
        c("guide", "Agent instructions retain review checkpoints", self.guide, ["mcp"])
        c("fixture", "MCP creates files, artboards and editable HTML layers", self.create_fixture, ["bootstrap", "mcp"])
        c("stdio", "Native stdio bridge initialize, notification, list and call", self.stdio, ["fixture"])
        c("validation", "Invalid arguments and malformed JSON reject without mutation", self.validation, ["fixture"])
        c("atomicity", "Failed batches and cyclic moves remain atomic", self.atomicity, ["fixture"])
        c("import_security", "Imported scripts, handlers and executable URLs are inert", self.imported_content_security, ["fixture"])
        c("undo", "UI mutation, undo and redo preserve values", self.undo_redo, ["fixture"])
        c("sse", "SSE emits full snapshots and live MCP changes", self.sse, ["fixture"])
        c("tokens", "Token rename rewrites references and MCP reads tokens", self.tokens, ["fixture"])
        c("files", "Tabs, pins and file-list round trip", self.file_tabs, ["fixture"])
        c("geometry", "Renderer returns measured text geometry", self.rendered_geometry, ["fixture"])
        c("screenshot", "MCP returns real 1200×800 JPEG screenshot", self.screenshot, ["fixture"])
        c("png", "HTTP export produces 1200×800 PNG", lambda: self.export("png"), ["fixture"])
        c("pdf", "HTTP export produces a complete PDF", lambda: self.export("pdf"), ["fixture"])
        c("preview", "Dashboard preview returns a real PNG", self.preview, ["fixture"])
        if self.options.api_only:
            self.skipped("static", "UI loads generated WASM and dark Spectrum assets", "Explicit --api-only; compiled UI remains unverified")
            self.skipped("browser", "WASM initialization and dark-only runtime", "Explicit --api-only; UI remains unverified")
            self.skipped("browser_live", "Agent edits reach the WASM editor", "Explicit --api-only")
            self.skipped("browser_inspector", "WASM inspector edits and keyboard undo", "Explicit --api-only")
            self.skipped("browser_errors", "No browser runtime errors", "Explicit --api-only")
        else:
            c("static", "UI loads generated WASM and dark Spectrum assets", self.static_ui, ["startup"])
            c("browser", "WASM initialization stays dark under light OS/preference", self.browser_start, ["fixture", "static"])
            c("browser_live", "Agent edits reach the WASM editor", self.browser_live, ["browser"])
            c("browser_inspector", "WASM inspector edits and keyboard undo", self.browser_inspector, ["browser"])
            c("browser_errors", "No browser runtime errors", self.browser_errors, ["browser"])
        c("native_only", "Rust server has no Node/Electron child runtime", self.no_node, ["startup"])
        if self.browser:
            self.browser.close()
            self.browser = None
        c("persistence", "Graceful stop and restart preserve files, tabs and pins", self.persisted, ["fixture"])

    def close(self):
        if self.browser:
            self.browser.close()
        self.stop(strict=False)
        self.temp.cleanup()
        self.write_report()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", type=Path, default=ROOT / "rust/target/debug/sheet-server")
    parser.add_argument("--mcp", type=Path, help="Native sheet-mcp binary (defaults to the server's directory)")
    parser.add_argument("--assets", type=Path, default=ROOT / "rust/ui/dist")
    parser.add_argument("--port", type=int, default=4397)
    parser.add_argument("--chromium", help="Path to an existing Chromium executable")
    parser.add_argument("--api-only", action="store_true", help="Exercise API/rendering; mark browser checks skipped, never passed")
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parent / "out" / datetime.now().strftime("%Y%m%d-%H%M%S"))
    options = parser.parse_args()
    harness = Harness(options)
    try:
        harness.run()
    finally:
        harness.close()
    counts = {status: sum(r["status"] == status for r in harness.results) for status in ["pass", "fail", "blocked", "skipped"]}
    print(json.dumps(counts) + "\nReport: " + str(harness.output / "report.json"))
    return 1 if counts["fail"] or counts["blocked"] else 2 if counts["skipped"] else 0


if __name__ == "__main__":
    sys.exit(main())
