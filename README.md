# moneylover-mcp

An unofficial Model Context Protocol (MCP) server for MoneyLover, exposed over stdio for MCP-compatible clients.

MoneyLover provides no official public API. This server uses the unofficial mobile (Android/revoapi) API as the primary backend, with the unofficial web API as fallback. Either may cease to function if MoneyLover changes it.

## Features

- Wallet, category, and transaction retrieval.
- Transaction creation and deletion, verified by reading back after each sync push.
- Token caching with automatic refresh on expiry, when environment credentials are supplied.

## Tools

| Tool | Description |
| --- | --- |
| `login` | Authenticate and cache an access token. |
| `get_user_info` | Retrieve the authenticated user profile. |
| `get_wallets` | List wallets. |
| `get_categories` | List categories for a wallet. |
| `get_transactions` | List transactions for a wallet over a date range. |
| `add_transaction` | Create a transaction in a wallet. |
| `delete_transaction` | Delete a transaction by id (mobile backend). |

## Usage

```bash
npm install
npm start
```

```json
{
  "mcpServers": {
    "moneylover": {
      "command": "node",
      "args": ["/path/to/moneylover-mcp/src/server.js"],
      "env": {
        "EMAIL": "you@example.com",
        "PASSWORD": "your-password",
        "MONEYLOVER_MOBILE_CLIENT": "<android-app-oauth-client>",
        "MONEYLOVER_MOBILE_SECRET": "<android-app-oauth-secret>"
      }
    }
  }
}
```

A `token` argument to any tool overrides environment authentication and
uses the web backend, since a caller-supplied token is a web token.

Backend order is mobile first, web as fallback. The mobile backend needs
the Android app's OAuth client/secret pair, hardcoded in every copy of
the app and deliberately not stored in this repo; supply it via
`MONEYLOVER_MOBILE_CLIENT` / `MONEYLOVER_MOBILE_SECRET` in the host
environment or the project `.env` used by the refresh scripts. Without
that pair the server uses the web backend only. Mobile and web tokens
are cached separately (`<base64url(email)>.revo.json` and
`<base64url(email)>.json`) because each backend rejects the other's token.

## Refreshing an expired token

The server only auto-refreshes on error 717 / `token_device_not_found`.
If calls start failing with error 706 (`Not authorized`), fetch a fresh
token with the standalone script (Python 3, standard library only; the
password is prompted with `getpass` and never stored):

```bash
python3 scripts/refresh_token.py --email you@example.com
```

For the mobile backend, which stays up when the web backend is down:

```bash
python3 scripts/refresh_token_revo.py --email you@example.com
```

It runs the same two-step login as the server, verifies the token with
`wallet/list`, and caches it at `~/.moneylover-mcp/<base64url(email)>.json`
(directory `0700`, file `0600`). Its tests are mocked and need no network:

```bash
python3 test/refresh_token.test.py
```

## Security

- Only MoneyLover hosts are contacted: `https://revoapi.moneylover.me/api`, `https://web.moneylover.me/api` and `https://oauth.moneylover.me`.
- Runtime dependencies are limited to `@modelcontextprotocol/sdk` and `zod`.
- Access tokens are cached as plaintext JSON in `~/.moneylover-mcp/<base64url(email)>.json` (directory `0700`, file `0600`). Delete that directory to revoke stored sessions.
- No `.env` file is loaded. Credentials are taken only from the host environment or explicit tool arguments.

## Development

```bash
npm test
```

## License

MIT. This project is not affiliated with, endorsed by, or connected to MoneyLover.
