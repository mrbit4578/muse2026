#!/usr/bin/env python3
"""Chrome-fingerprinted HTTPS/WebSocket bridge for tier 1 of the Muse router.

Muse's edge resets plain TLS and rejects non-browser fingerprints, so the three
auth calls and the gateway WebSocket must go out through curl_cffi with
impersonate="chrome" (same tool the reference client uses).

Protocol with the Node side, one JSON object per line:
  stdin  {"cookie": "...", "apiBase": "https://muse.ai"}          (mode: auth)
  stdout {"ok": true, "accessToken": "...", "vmId": "...", "hatchToken": "..."}
  stdout {"ok": false, "code": "...", "status": 403, "message": "..."}

  stdin  {"url": "wss://hatch.metaaivm.com/v1/noise?..."}          (mode: ws)
  stdout {"type": "open"} | {"type": "message", "data": "<base64>"}
  stdout {"type": "close", "reason": "..."} | {"type": "error", "message": "..."}
  stdin  {"type": "send", "data": "<base64>"} | {"type": "close"}

Missing curl_cffi is reported as BRIDGE_UNAVAILABLE with the pip command.
"""
import base64
import json
import os
import sys
import threading

API_BASE = os.environ.get("MUSE_API_BASE_URL", "https://muse.ai").rstrip("/")
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36"
)


def emit(payload):
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def fail(code, message, status=None):
    emit({"ok": False, "code": code, "status": status, "message": message})
    sys.exit(2)


def read_json_line():
    line = sys.stdin.readline()
    if not line:
        fail("BRIDGE_BAD_INPUT", "Bridge nhận EOF trước khi có dữ liệu")
    try:
        return json.loads(line)
    except ValueError:
        fail("BRIDGE_BAD_INPUT", "Bridge nhận JSON không hợp lệ")


def hatch_headers(cookie, access_token=None):
    headers = {
        "User-Agent": USER_AGENT,
        "Referer": "https://muse.ai/",
        "Origin": "https://muse.ai",
        "Sec-Fetch-Site": "same-origin",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
        "Accept": "application/json",
        "Content-Type": "application/json",
        "Cookie": cookie,
    }
    if access_token:
        headers["Authorization"] = f"Bearer {access_token}"
    return headers


def run_auth():
    from curl_cffi import requests as rq

    # trust_env=False: never route Muse traffic through an ambient proxy.
    session = rq.Session(impersonate="chrome", trust_env=False)
    info = read_json_line()
    cookie = info.get("cookie") or ""
    if not cookie:
        fail("MUSE_NO_COOKIES", "Account không có cookie")
    base = (info.get("apiBase") or API_BASE).rstrip("/")
    # Plain-http endpoints (local tests) speak HTTP/1.1; TLS endpoints negotiate h2.
    if base.startswith("http://"):
        from curl_cffi.const import CurlHttpVersion
        transport = {"http_version": CurlHttpVersion.V1_1}
    else:
        transport = {}

    step = "auth/check"
    try:
        response = session.post(
            f"{base}/api/auth/check",
            headers=hatch_headers(cookie),
            data=b"",
            timeout=20,
            **transport,
        )
    except Exception as exc:  # network/TLS layer
        fail("MUSE_AUTH_UNREACHABLE", f"{step} không gọi được (curl_cffi): {exc}")
    if response.status_code != 200:
        fail("MUSE_AUTH_FAILED", f"{step} trả HTTP {response.status_code} — {response.text[:160]}",
             response.status_code)
    access_token = (response.json() or {}).get("access_token")
    if not access_token:
        fail("MUSE_AUTH_NO_TOKEN", "auth/check không trả access_token (cookie hết hạn?)")

    step = "api/session"
    try:
        response = session.get(
            f"{base}/api/session",
            headers=hatch_headers(cookie),
            timeout=20,
            **transport,
        )
    except Exception as exc:
        fail("MUSE_AUTH_UNREACHABLE", f"{step} không gọi được (curl_cffi): {exc}")
    if response.status_code != 200:
        fail("MUSE_AUTH_FAILED", f"{step} trả HTTP {response.status_code}", response.status_code)
    session_info = response.json() or {}
    vm_id = session_info.get("vm_id") or session_info.get("vmId") or session_info.get("vm_name")
    if not vm_id:
        fail("MUSE_NO_VM", "api/session không trả vm_id (VM đang tắt?)")

    step = "hatch/token"
    try:
        response = session.post(
            f"{base}/api/hatch/token",
            headers=hatch_headers(cookie, access_token),
            json={"vmAddress": f"wss://{vm_id}.metaaivm.com/", "vmName": vm_id},
            timeout=20,
            **transport,
        )
    except Exception as exc:
        fail("MUSE_AUTH_UNREACHABLE", f"{step} không gọi được (curl_cffi): {exc}")
    if response.status_code != 200:
        fail("MUSE_AUTH_FAILED", f"{step} trả HTTP {response.status_code} — {response.text[:160]}",
             response.status_code)
    hatch_token = (response.json() or {}).get("token")
    if not hatch_token:
        fail("MUSE_NO_HATCH_TOKEN", "hatch/token không trả token")

    emit({
        "ok": True,
        "accessToken": access_token,
        "vmId": vm_id,
        "hatchToken": hatch_token,
        "impersonate": "chrome",
    })


def run_ws():
    from curl_cffi import requests as rq
    from curl_cffi.requests import CurlWsFlag

    info = read_json_line()
    url = info.get("url")
    if not url:
        fail("BRIDGE_BAD_INPUT", "Thiếu url WebSocket")
    session = rq.Session(impersonate="chrome", trust_env=False)
    try:
        ws = session.ws_connect(url, timeout=30)
    except Exception as exc:
        emit({"type": "error", "message": f"Không mở được WebSocket qua curl_cffi: {exc}"})
        sys.exit(2)

    emit({"type": "open"})

    def reader():
        try:
            while True:
                data, flags = ws.recv()
                if flags & int(CurlWsFlag.CLOSE):
                    emit({"type": "close", "reason": "server closed"})
                    return
                emit({"type": "message", "data": base64.b64encode(bytes(data)).decode()})
        except Exception as exc:
            emit({"type": "close", "reason": str(exc)[:200]})

    threading.Thread(target=reader, daemon=True).start()

    for line in sys.stdin:
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if message.get("type") == "send":
            try:
                ws.send(base64.b64decode(message.get("data") or ""))
            except Exception as exc:
                emit({"type": "error", "message": f"Gửi frame thất bại: {exc}"})
                break
        elif message.get("type") == "close":
            break
    try:
        ws.close()
    except Exception:
        pass


def run_wake():
    """Ask muse.ai to wake the personal VM — same Chrome fingerprint as the auth calls."""
    from curl_cffi import requests as rq

    session = rq.Session(impersonate="chrome", trust_env=False)
    info = read_json_line()
    base = (info.get("apiBase") or API_BASE).rstrip("/")
    cookie = info.get("cookie") or ""
    vm_id = info.get("vmId") or ""
    access_token = info.get("accessToken") or ""
    if not cookie or not vm_id or not access_token:
        fail("BRIDGE_BAD_INPUT", "wake cần cookie, vmId và accessToken")
    if base.startswith("http://"):
        from curl_cffi.const import CurlHttpVersion
        transport = {"http_version": CurlHttpVersion.V1_1}
    else:
        transport = {}
    try:
        response = session.post(
            f"{base}/api/hatch/vm/wake",
            headers=hatch_headers(cookie, access_token),
            json={"vm_id": vm_id, "retry_count": int(info.get("retryCount") or 0)},
            timeout=20,
            **transport,
        )
    except Exception as exc:
        fail("MUSE_AUTH_UNREACHABLE", f"hatch/vm/wake không gọi được (curl_cffi): {exc}")
    emit({"ok": True, "status": response.status_code, "body": response.text[:300]})


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in ("auth", "ws", "wake"):
        fail("BRIDGE_BAD_INPUT", "Dùng: muse_auth_bridge.py auth|ws|wake")
    try:
        import curl_cffi  # noqa: F401
    except Exception:
        fail(
            "BRIDGE_UNAVAILABLE",
            "Thiếu Python package curl_cffi — cài bằng: pip install curl_cffi",
        )
    if sys.argv[1] == "auth":
        run_auth()
    elif sys.argv[1] == "wake":
        run_wake()
    else:
        run_ws()


if __name__ == "__main__":
    main()
