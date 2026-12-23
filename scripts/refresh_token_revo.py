#!/usr/bin/env python3
"""Refresh a MoneyLover token through the mobile (revoapi) backend.

Why this exists: the web backend (``web.moneylover.me/api``) can be down
(HTTP 502 from Cloudflare) while the mobile backend
(``revoapi.moneylover.me``, used by the Android/iOS apps) stays up.
``refresh_token.py`` cannot mint a token then, because its first step
(``POST /api/user/login-url``) lives on the web backend.

The mobile login flow, reverse-engineered from the apps' traffic:

1. ``POST https://oauth.moneylover.me/request-token`` with
   ``Authorization: Basic base64(<client>:<secret>)`` -> ``request_token``.
   ``<client>``/``<secret>`` are the Android app's own OAuth credentials,
   hardcoded in every copy of the app. They are deliberately NOT stored
   in this repo: supply them via ``MONEYLOVER_MOBILE_CLIENT`` /
   ``MONEYLOVER_MOBILE_SECRET`` (environment or the project ``.env``).
2. ``POST https://oauth.moneylover.me/token`` with
   ``Authorization: Bearer <request_token>`` and a JSON body
   ``{"email": ..., "password": ..., "grant_type": "password"}``
   -> ``access_token`` + ``refresh_token`` (7-day access token).
3. Verify with ``POST https://revoapi.moneylover.me/api/sync/pull/account``
   using ``Authorization: Bearer <access_token>`` plus the app headers
   ``client``, ``apiversion: 4``, ``dataformat: json``, ``platform: 1``
   and ``appversion: <versionCode>``. The mobile backend is sync-based:
   there is no ``/user/info`` or ``/wallet/list`` on it.

Tokens are cached in ``~/.moneylover-mcp/<base64url(email)>.revo.json``
(mode 600), separate from the web token cache because each backend
rejects the other's token. The refresh token rotates on use, so both
tokens are persisted. The password comes from ``PASSWORD`` in the
project ``.env`` / environment, else an interactive prompt; it is only
sent to ``oauth.moneylover.me`` over HTTPS and never printed or cached.

Usage::

    MONEYLOVER_MOBILE_CLIENT=... MONEYLOVER_MOBILE_SECRET=... \
        python3 scripts/refresh_token_revo.py --email you@example.com

Exit code 0 means a fresh mobile token was cached and verified.
"""

from __future__ import annotations

import argparse
import base64
import getpass
import http.client
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

OAUTH_URL = "https://oauth.moneylover.me"
REVO_BASE_URL = "https://revoapi.moneylover.me/api"
CACHE_DIR = Path.home() / ".moneylover-mcp"

DEFAULT_HEADERS = {
    # The oauth host sits behind Cloudflare bot rules; a browser-like or
    # python-urllib signature gets error 1010. The app itself is OkHttp.
    "User-Agent": "okhttp/4.12.0",
    "Accept": "application/json",
    "Accept-Encoding": "identity",
    "Connection": "close",
}


def _load_dotenv() -> None:
    candidates = [
        Path(__file__).resolve().parent.parent / ".env",
        Path.cwd() / ".env",
    ]
    seen: set[Path] = set()
    for path in candidates:
        if path in seen:
            continue
        seen.add(path)
        try:
            text = path.read_text(encoding="utf-8")
        except OSError:
            continue
        for line in text.splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            key = key.strip()
            value = value.strip().strip("\"'")
            if key and key not in os.environ:
                os.environ[key] = value
        return


def cache_path(email: str) -> Path:
    name = base64.urlsafe_b64encode(email.encode("utf-8")).rstrip(b"=").decode("ascii")
    return CACHE_DIR / f"{name}.revo.json"


def _post_json(url: str, *, headers=None, data: bytes | None = None) -> dict:
    merged = dict(DEFAULT_HEADERS)
    merged.update(headers or {})
    req = urllib.request.Request(url, data=data, headers=merged, method="POST")
    last_error = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                text = resp.read().decode("utf-8")
                return json.loads(text) if text else {}
        except urllib.error.HTTPError as exc:
            try:
                detail = exc.read().decode("utf-8", "replace")
            except Exception:
                detail = ""
            raise RuntimeError(f"HTTP {exc.code} from {url}: {detail[:300]}") from exc
        except (urllib.error.URLError, ConnectionError, OSError,
                http.client.IncompleteRead, http.client.HTTPException) as exc:
            last_error = exc
            if attempt < 2:
                time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"request to {url} failed after 3 attempts: {last_error}") from last_error


def mobile_headers(client: str, token: str | None = None) -> dict:
    # Header values the Android app sends on every request
    # (db/sync/item/j.createRequest in the APK): apiversion 4,
    # platform 1 = Android, appversion = versionCode.
    headers = {
        "client": client,
        "apiversion": "4",
        "dataformat": "json",
        "platform": "1",
        "appversion": "7150",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def fetch_tokens(email: str, password: str, client: str, secret: str) -> dict:
    basic = base64.b64encode(f"{client}:{secret}".encode("utf-8")).decode("ascii")
    payload = _post_json(
        f"{OAUTH_URL}/request-token",
        headers={**mobile_headers(client), "Authorization": f"Basic {basic}",
                 "Content-Type": "application/json"},
        data=b"{}",
    )
    request_token = payload.get("request_token") or (payload.get("data") or {}).get("request_token")
    if not request_token:
        code = payload.get("code") or payload.get("message") or payload
        raise RuntimeError(f"request-token failed: {code}")

    # The app posts only email/password; adding grant_type makes the
    # server reject the exchange with OauthErrorClientSecretNotValidate.
    body = json.dumps({"email": email, "password": password}).encode("utf-8")
    token_payload = _post_json(
        f"{OAUTH_URL}/token",
        headers={
            **mobile_headers(client),
            "Authorization": f"Bearer {request_token}",
            "Content-Type": "application/json",
        },
        data=body,
    )
    if not token_payload.get("access_token"):
        code = token_payload.get("code") or token_payload.get("message") or "no access_token"
        raise RuntimeError(f"token exchange failed: {code}")
    return token_payload


def verify_token(client: str, token: str) -> None:
    # The mobile backend has no /user/info or /wallet/list; it is
    # sync-based. Pulling the account list is the cheapest proof the
    # token works.
    payload = _post_json(
        f"{REVO_BASE_URL}/sync/pull/account",
        headers={**mobile_headers(client, token), "Content-Type": "application/json"},
        data=b"{}",
    )
    error = payload.get("error", payload.get("e", 0))
    if error or payload.get("status") is False:
        raise RuntimeError(
            f"revoapi sync/pull/account rejected the token: "
            f"{payload.get('message') or payload}"
        )


def save_tokens(email: str, payload: dict) -> Path:
    path = cache_path(email)
    CACHE_DIR.mkdir(mode=0o700, exist_ok=True)
    os.chmod(CACHE_DIR, 0o700)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(
        json.dumps(
            {
                "token": payload["access_token"],
                "refreshToken": payload.get("refresh_token"),
                "updatedAt": datetime.now(timezone.utc).isoformat(),
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    os.chmod(path, 0o600)
    return path


def main(argv: list[str] | None = None) -> int:
    _load_dotenv()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--email", default=os.environ.get("MONEYLOVER_EMAIL"),
                        help="MoneyLover account email (or MONEYLOVER_EMAIL)")
    args = parser.parse_args(argv)
    email = (args.email or "").strip()
    if not email:
        parser.error("email is required: pass --email or set MONEYLOVER_EMAIL")
    client = os.environ.get("MONEYLOVER_MOBILE_CLIENT", "").strip()
    secret = os.environ.get("MONEYLOVER_MOBILE_SECRET", "").strip()
    if not client or not secret:
        print(
            "error: MONEYLOVER_MOBILE_CLIENT / MONEYLOVER_MOBILE_SECRET are not set. "
            "They are the Android app's OAuth credentials, hardcoded in the APK; "
            "extract the pair passed as HTTP Basic to oauth.moneylover.me/request-token "
            "and put them in the environment or the project .env (never commit them).",
            file=sys.stderr,
        )
        return 2
    password = os.environ.get("PASSWORD") or getpass.getpass("MoneyLover password: ")
    if not password:
        print("error: empty password", file=sys.stderr)
        return 1
    try:
        payload = fetch_tokens(email, password, client, secret)
        verify_token(client, payload["access_token"])
        path = save_tokens(email, payload)
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    print(f"Mobile token cached and verified via revoapi: {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
