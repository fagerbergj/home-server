#!/usr/bin/env python3
"""Prefix-sticky, least-in-flight HTTP reverse proxy for 2x TP=2 DP Qwen4 replicas.

Pure Python stdlib so it runs identically on host or inside the Alpine llama-swap container.
Pins brand-new session prefixes to the least-loaded replica in an LRU table so multi-turn
sessions hit the same KV prefix cache without static-hash collisions at low concurrency,
spilling to the less-loaded replica when queue imbalance >= SPILL_DIFF. Also rewrites
effort-suffixed model aliases (e.g. `qwen4-35b-xhigh`) onto the single loaded model with
`chat_template_kwargs.reasoning_effort` set when the caller did not specify one.
"""
import hashlib
import http.client
import json
import os
import signal
import sys
import threading
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LISTEN_HOST = os.environ.get("PROXY_HOST", "127.0.0.1")
LISTEN_PORT = int(os.environ.get("PROXY_PORT", "9992"))
BACKENDS = [
    (h.split(":")[0], int(h.split(":")[1]))
    for h in os.environ.get("PROXY_BACKENDS", "127.0.0.1:9997,127.0.0.1:9998").split(",")
    if h.strip()
]
SPILL_DIFF = int(os.environ.get("PROXY_SPILL_DIFF", "2"))
PREFIX_LRU_MAX = int(os.environ.get("PROXY_PREFIX_LRU_MAX", "512"))
MODEL_EFFORT_ALIASES = {
    "qwen4-35b-xhigh": ("qwen4-35b", "xhigh"),
    "qwen4-35b-high": ("qwen4-35b", "high"),
    "qwen4-35b-low": ("qwen4-35b", "low"),
}


def _rewrite_model_alias(body: bytes) -> bytes:
    """Map `<model>-<effort>` aliases onto the loaded vLLM model + default reasoning_effort."""
    if not body:
        return body
    try:
        obj = json.loads(body)
    except Exception:
        return body
    if not isinstance(obj, dict):
        return body
    alias = obj.get("model")
    if alias not in MODEL_EFFORT_ALIASES:
        return body
    target_model, effort = MODEL_EFFORT_ALIASES[alias]
    obj["model"] = target_model
    ctk = obj.get("chat_template_kwargs")
    if not isinstance(ctk, dict):
        ctk = {}
        obj["chat_template_kwargs"] = ctk
    if "reasoning_effort" not in ctk and "reasoning_effort" not in obj:
        ctk["reasoning_effort"] = effort
    return json.dumps(obj, separators=(",", ":")).encode("utf-8")

_lock = threading.Lock()
_inflight = [0] * len(BACKENDS)
_rr = 0
_prefix_map: OrderedDict[int, int] = OrderedDict()


def _msg_text(msg) -> str:
    content = msg.get("content", "") if isinstance(msg, dict) else ""
    if isinstance(content, str):
        return content[:2048]
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                parts.append(str(item.get("text", ""))[:1024])
            elif isinstance(item, dict) and item.get("type") == "image_url":
                url = str((item.get("image_url") or {}).get("url", ""))
                parts.append(hashlib.sha256(url.encode("utf-8", "ignore")).hexdigest()[:16])
        return "|".join(parts)[:2048]
    return ""


def _prefix_key(body: bytes):
    try:
        obj = json.loads(body)
    except Exception:
        return None
    if not isinstance(obj, dict):
        return None
    msgs = obj.get("messages")
    if isinstance(msgs, list) and msgs:
        # Hash up to the first 2 messages (system + initial user prompt) so every follow-up turn
        # of the same session maps deterministically to the same replica.
        seed = "\n---\n".join(_msg_text(m) for m in msgs[:2])
        if seed:
            return int.from_bytes(hashlib.blake2b(seed.encode("utf-8"), digest_size=8).digest(), "big")
    prompt = obj.get("prompt")
    if isinstance(prompt, str) and prompt:
        return int.from_bytes(hashlib.blake2b(prompt[:2048].encode("utf-8"), digest_size=8).digest(), "big")
    return None


def _pick_backend(body: bytes) -> int:
    global _rr
    key = _prefix_key(body) if body else None
    with _lock:
        if len(BACKENDS) == 1:
            _inflight[0] += 1
            return 0
        if key is None:
            idx = min(range(len(BACKENDS)), key=lambda i: (_inflight[i], (i - _rr) % len(BACKENDS)))
            _rr = (idx + 1) % len(BACKENDS)
            _inflight[idx] += 1
            return idx
        pref = _prefix_map.get(key)
        if pref is None:
            # Brand-new session prefix: assign to the least-loaded replica (round-robin tie-break)
            # and pin it in the LRU so follow-up turns hit the same KV prefix cache without
            # suffering 50% static-hash collisions at low concurrency (e.g. B=2).
            chosen = min(range(len(BACKENDS)), key=lambda i: (_inflight[i], (i - _rr) % len(BACKENDS)))
            _rr = (chosen + 1) % len(BACKENDS)
            _prefix_map[key] = chosen
            if len(_prefix_map) > PREFIX_LRU_MAX:
                _prefix_map.popitem(last=False)
        else:
            _prefix_map.move_to_end(key)
            best = min(range(len(BACKENDS)), key=lambda i: _inflight[i])
            chosen = best if (_inflight[pref] - _inflight[best]) >= SPILL_DIFF else pref
        _inflight[chosen] += 1
        return chosen


def _release_backend(idx: int) -> None:
    with _lock:
        _inflight[idx] = max(0, _inflight[idx] - 1)


def _check_backend_health(host: str, port: int) -> bool:
    conn = http.client.HTTPConnection(host, port, timeout=3)
    try:
        conn.request("GET", "/health")
        resp = conn.getresponse()
        resp.read()
        return resp.status == 200
    except Exception:
        return False
    finally:
        conn.close()


class ProxyHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _handle_health(self):
        ok = [_check_backend_health(h, p) for h, p in BACKENDS]
        healthy = all(ok)
        payload = json.dumps({
            "status": "ok" if healthy else "loading",
            "replicas": len(BACKENDS),
            "ready": sum(1 for x in ok if x),
            "inflight": list(_inflight),
        }).encode()
        self.send_response(200 if healthy else 503)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _read_request_body(self) -> bytes:
        te = (self.headers.get("Transfer-Encoding") or "").lower()
        if "chunked" in te:
            chunks = []
            while True:
                line = self.rfile.readline()
                if not line:
                    raise ValueError("unexpected EOF reading chunk size")
                size_token = line.split(b";", 1)[0].strip()
                size = int(size_token, 16)
                if size == 0:
                    while True:
                        trailer = self.rfile.readline()
                        if not trailer or trailer in (b"\r\n", b"\n"):
                            break
                    break
                remaining = size
                while remaining > 0:
                    data = self.rfile.read(remaining)
                    if not data:
                        raise ValueError("unexpected EOF reading chunk payload")
                    chunks.append(data)
                    remaining -= len(data)
                crlf = self.rfile.readline()
                if not crlf:
                    raise ValueError("unexpected EOF reading chunk delimiter")
            return b"".join(chunks)
        length = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(length) if length > 0 else b""

    def _forward(self, method: str):
        if method == "GET" and self.path.split("?")[0] == "/health":
            self._handle_health()
            return

        try:
            body = self._read_request_body()
        except Exception as err:
            self.close_connection = True
            msg = json.dumps({"error": f"invalid request body: {err}"}).encode()
            self.send_response(400)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(msg)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(msg)
            return

        if method == "POST" and body:
            body = _rewrite_model_alias(body)

        idx = _pick_backend(body) if method == "POST" else 0
        if method != "POST":
            with _lock:
                _inflight[idx] += 1

        try:
            host, port = BACKENDS[idx]
            conn = http.client.HTTPConnection(host, port, timeout=3600)
            fwd_headers = {}
            for k, v in self.headers.items():
                lk = k.lower()
                if lk in ("host", "connection", "transfer-encoding", "keep-alive", "proxy-connection", "content-length", "expect"):
                    continue
                fwd_headers[k] = v
            fwd_headers["Host"] = f"{host}:{port}"
            if body or method in ("POST", "PUT", "PATCH"):
                fwd_headers["Content-Length"] = str(len(body))
            try:
                conn.request(method, self.path, body=body if body else None, headers=fwd_headers)
                resp = conn.getresponse()
            except Exception as err:
                conn.close()
                msg = json.dumps({"error": f"upstream {host}:{port}: {err}"}).encode()
                self.send_response(502)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(msg)))
                self.end_headers()
                self.wfile.write(msg)
                return

            try:
                self.send_response_only(resp.status, resp.reason)
                is_chunked = False
                has_length = False
                for k, v in resp.getheaders():
                    lk = k.lower()
                    if lk in ("connection", "keep-alive", "proxy-connection"):
                        continue
                    if lk == "transfer-encoding" and "chunked" in v.lower():
                        is_chunked = True
                    if lk == "content-length":
                        has_length = True
                    self.send_header(k, v)
                if not is_chunked and not has_length:
                    self.close_connection = True
                    self.send_header("Connection", "close")
                self.end_headers()

                if is_chunked:
                    while True:
                        chunk = resp.read1(8192)
                        if not chunk:
                            break
                        self.wfile.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
                        self.wfile.flush()
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                else:
                    while True:
                        chunk = resp.read(65536)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
            finally:
                conn.close()
        finally:
            _release_backend(idx)

    def do_GET(self):
        self._forward("GET")

    def do_POST(self):
        self._forward("POST")

    def do_OPTIONS(self):
        self._forward("OPTIONS")


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    srv = ReusableThreadingHTTPServer((LISTEN_HOST, LISTEN_PORT), ProxyHandler)
    stop = lambda *_a: threading.Thread(target=srv.shutdown, daemon=True).start()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print(f"[qwen4-dp-proxy] listening on {LISTEN_HOST}:{LISTEN_PORT} -> {BACKENDS} (spill_diff={SPILL_DIFF})", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
