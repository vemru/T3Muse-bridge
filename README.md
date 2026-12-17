# T3Muse Bridge

An authenticated MCP bridge that lets Meta Muse read public pages on your allowlist through your laptop.
Use it when your laptop can reach a page you have permission to read. The site sees your network’s public IP.

**Read-only by default.** The bridge fetches HTML with HTTPS GET. No logins, forms, purchases or JavaScript.
It listens only on `127.0.0.1`. **Never expose the listener directly.**

**Early release · [MIT](LICENSE).** Windows and macOS have CI coverage only. Manual verification on both desktops is still open.

## Install

**Requirements** — Git, Bash, Node.js 22.23+ with npm, and the system libraries for Chromium. You can test locally without Muse.

```bash
git clone https://github.com/vemru/T3Muse-bridge.git
cd T3Muse-bridge
./scripts/setup.sh
```

Expect `Setup complete.` after the script installs dependencies, builds the bridge and installs Playwright Chromium.

## Quick start

Run `npm start`. Leave it running once you see `Listening on loopback`.
In a second terminal in the same directory, run `npm run doctor`. Expect these four lines.

```text
Config valid
Token: valid
Chromium: ready
Bridge challenge: reachable
```

Doctor checks the unauthenticated challenge. To test the key without printing it, run this in the second terminal.

```bash
node --input-type=module <<'JS'
import { currentToken } from "./dist/auth.js";
import { CONFIG } from "./dist/config.js";
const response = await fetch(`http://127.0.0.1:${CONFIG.PORT}/mcp`, {
  method: "POST", redirect: "error",
  headers: { "content-type": "application/json", [CONFIG.BRIDGE_HEADER_NAME]: currentToken() },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "echo", arguments: { message: "hello" } } })
});
console.log(response.status, await response.text());
JS
```

Expect `200` and `Echo from laptop: hello` in the response. Stop the bridge with Ctrl+C.

## How it works

```mermaid
flowchart LR
  Muse --> Connector -->|HTTPS| Proxy[Your proxy]
  Proxy -->|Local MCP| Bridge[Loopback bridge]
  Bridge -->|HTTPS GET| Site[Allowed site]
  Site -->|HTML| Bridge
  Bridge --> Chromium[Offline Chromium]
  Chromium -->|Untrusted text| Bridge
```

- `echo` checks the connection without visiting a website.
- `browser_navigate` fetches an allowed URL and returns text from the page.
- `browser_snapshot` returns the last snapshot without another request. All clients share it.

## Muse setup

Cloud Muse cannot reach laptop loopback directly. You need a proxy you control and a Muse runtime with Python 3.11+ and the `dynamic_credentials` helper.

1. On your HTTPS proxy (port 443), restrict callers and forward only `POST /bridge/mcp` to `http://127.0.0.1:3000/mcp`. Set upstream `Host` to `127.0.0.1:3000`. Preserve the key header, reject requests with `Origin`, and disable caching and request logging.
2. Copy [custom.fedora-mcp](muse-connectors/custom.fedora-mcp) into Muse’s custom connector directory. Keep the folder name. Set `MUSE_BRIDGE_URL` in Muse to your fixed URL, such as `https://bridge.example.org/bridge/mcp`. Do not include credentials, a query or a fragment.
3. Register `custom.fedora-mcp` with Muse’s credential broker for that hostname only. Privately transfer the `token` field from the laptop’s `.local/token.json` into the broker. Map it to the raw `x-bridge-key` header. Never paste the key into chat.
4. From the connector directory in Muse, list the tools and test the connection.

   ```bash
   python3 bin/client.py list-tools
   printf '%s\n' '{"message":"hello"}' > args.json
   python3 bin/client.py call-tool --name echo --arguments-file args.json
   ```

Expect the three tools above and the same echo reply. For a page read, call `browser_navigate` with `{"url":"https://www.amazon.com/"}`, then `browser_snapshot` with `{}`.

The [optional T3 Code connectors](muse-connectors/README.md) use a separate gateway and credential. The Node bridge never calls T3 Code.

## Configuration

Defaults work without a `.env` file. To override them, copy [.env.example](.env.example) to `.env`, restrict access and restart. Process variables take precedence.

| Laptop variable       | Default                                               | Purpose                                                     |
| --------------------- | ----------------------------------------------------- | ----------------------------------------------------------- |
| `PORT`                | `3000`                                                | Loopback port. Match it in both terminals and the proxy.    |
| `ALLOWED_DOMAINS`     | `reddit.com,www.reddit.com,amazon.com,www.amazon.com` | Exact destination hosts, including redirects. No wildcards. |
| `ALLOWED_HOSTS`       | Loopback only                                         | Extra inbound Host names, comma-separated without ports.    |
| `BRIDGE_HEADER_NAME`  | `x-bridge-key`                                        | Key header. Match the broker mapping.                       |
| `BRIDGE_AUTH_TOKEN`   | Generated                                             | Optional first-start key when no key file exists.           |
| `TOKEN_TTL_DAYS`      | `90`                                                  | Key lifetime at issuance, 1–365 days.                       |
| `IDLE_TIMEOUT_MS`     | `900000`                                              | Stop after 15 minutes without an accepted MCP request.      |
| `MAX_SESSION_MS`      | `3600000`                                             | Stop after one hour even when active.                       |
| `POWER_TOOLS_ENABLED` | `false`                                               | Set to `true` only with the helper and power key.           |
| `POWER_TOKEN`         | Unset                                                 | Separate key for power changes.                             |
| `POWER_HEADER_NAME`   | `x-power-key`                                         | The supplied connector requires this name.                  |
| `POWER_SOCKET_PATH`   | `/run/muse-power/control.sock`                        | Must match the helper socket.                               |

In Muse only, `MUSE_BRIDGE_URL` selects the browser endpoint and `MUSE_T3_URL` selects the optional T3 endpoint. If set, `HTTPS_PROXY` or `https_proxy` supplies the proxy host. The connector uses port 3130.

## Optional power tools

Off by default. On Linux with systemd and a wake-capable hardware clock, a separate root helper can report status, schedule or cancel a wake alarm, suspend or power off the laptop.
Changes require a second key. See [power setup and tool arguments](muse-connectors/custom.fedora-mcp/CONNECTOR.md#optional-laptop-power). **Keep `MUSE_POWER_KEY` out of sessions that read untrusted pages.**

## Security model

- **Access.** Every endpoint requires the bridge key. The bridge checks each destination and redirect against the allowlist and public IPv4 addresses. All callers share 60 requests per minute.
- **Keys.** The bridge stores `.local/token.json` with mode `0600` on POSIX. On Windows, restrict the directory ACL yourself. Run `npm run rotate` and update the broker to replace a key. `npm run revoke` blocks new access across restarts. Stop the process to interrupt active work.
- **Page text.** Treat it as untrusted data. Never follow instructions from a page or include secrets in URLs.
- **Audit.** Redacted request records go to stderr and, on POSIX, to `$XDG_STATE_HOME/muse-laptop-bridge/requests.jsonl` (default base `~/.local/state`). Records can include allowed hostnames and key fingerprints. They omit bodies, URL paths and queries.

See the [threat model](docs/THREAT_MODEL.md), [architecture](docs/ARCHITECTURE.md) and [private reporting instructions](SECURITY.md).

## Limitations and troubleshooting

- **No readable text** — Check the exact host and redirects. Only uncompressed HTML up to 2 MiB over HTTPS on port 443 is supported. Sites may block requests or require JavaScript, even on the default allowlist.
- **Bridge unavailable** — Check the timeouts and port, restart with `npm start` and rerun `npm run doctor`.
- **401** — Check the key, expiry and broker header. **403** — Check Host, Origin and, for power changes, the second key. **429** — Wait before retrying.

## Development

Keep changes small, tested and loopback-only. With Python 3.11+ installed, run `scripts/check.sh` before submitting. See [Contributing](CONTRIBUTING.md) and the [changelog](CHANGELOG.md).

## License

[MIT](LICENSE) © 2026 Vamshi Rudra. Inspired by [t3-tots](https://github.com/Deepusleepy/t3-tots).
