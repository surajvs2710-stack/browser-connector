# browser-connector

By Suraj Singh ([@surajvs2710-stack](https://github.com/surajvs2710-stack)).

A dependency-light MCP stdio server that drives a **local** Chromium over the
Chrome DevTools Protocol (CDP). Tab control is first-class: enumerate every
tab (including popups), act on a chosen one, and close one specific tab
without closing the browser.

Zero npm dependencies, no install scripts, no telemetry. The server talks
JSON-RPC on stdio to its MCP client and TCP/WebSocket only to `127.0.0.1`.

> **Never commit a browser profile.** The dedicated profile directory holds
> cookies and session state. It is git-ignored here; keep it that way in any
> fork. Use a throwaway/dedicated profile, never your everyday profile.

## Requirements
- Node.js 18+
- A local Chrome/Chromium/Brave/Edge, or set `BROWSER_CONNECTOR_BROWSER`

## Run
```bash
node src/server.js                 # stdio MCP server; browser starts lazily
node client/call.mjs tools/list
node client/call.mjs browser_open '{"url":"https://example.com/"}'
npm run demo                       # end-to-end demo on example.com
npm run syntax                     # syntax-check all sources (no browser)
npm run test:integration           # live checks; launches a local browser
```
See `config/mcp-config.example.json` for an MCP client config (edit the path).

## Tools
`browser_status`, `browser_open`, `browser_snapshot` (accessibility tree +
`@eN` refs), `browser_click`, `browser_type` (returns only a character
count, never the text), `browser_extract`, `browser_list_tabs`,
`browser_close_tab`, `browser_close_blocking_tabs`, `browser_screenshot`.
Tab ids are CDP target strings from `browser_list_tabs` / `browser_open`.

## Configuration (environment)
| Variable | Meaning |
|---|---|
| `BROWSER_CONNECTOR_BROWSER` | Browser binary path |
| `BROWSER_CONNECTOR_CDP_PORT` | CDP port (default 9223), bound to 127.0.0.1 |
| `BROWSER_CONNECTOR_PROFILE` | Dedicated profile dir (default `./profile`) |
| `BROWSER_CONNECTOR_HEADLESS=0` | Show the browser window |
| `BROWSER_CONNECTOR_NO_SANDBOX=1` | Pass `--no-sandbox` (also automatic as root) |
| `BROWSER_CONNECTOR_PROXY_MODE` | `none`, `relay`, or `explicit` |
| `BROWSER_CONNECTOR_PROXY_SERVER` | Proxy for `explicit` mode |
| `BROWSER_CONNECTOR_UPSTREAM_PROXY` | Upstream proxy URL for `relay` mode (else standard `*_proxy` env) |
| `BROWSER_CONNECTOR_CA_FILE` / `BROWSER_CONNECTOR_TRUST_LOCAL_CA=0` | Local-CA SPKI trust control |
| `BROWSER_CONNECTOR_EXTRA_ARGS` | JSON array of extra `--` Chromium flags |

If a Chromium already listens on the CDP port, the connector attaches and
never kills it. Otherwise it launches one with a dedicated persistent
`--user-data-dir`. On MCP-client disconnect, a browser it launched is closed
gracefully; an attached browser is left running.

## Safety
- CDP and the optional proxy relay bind `127.0.0.1` only. Anyone who can
  reach the CDP port controls the browser — do not expose it.
- Proxy credentials are read from the environment into memory, never logged,
  never written to disk, never placed in browser process arguments.
- Screenshots/snapshots can contain whatever is on screen. Human-gate
  credential entry, purchases, and irreversible submits in your agent layer.
- Third-party projects such as browser-use / Playwright are not bundled or
  required; this is an independent CDP implementation. A Playwright-cache
  Chromium, if present, is only one of several binary locations probed.

Docs: [ARCHITECTURE.md](docs/ARCHITECTURE.md) · [AGENTS.md](AGENTS.md) ·
[llms.txt](llms.txt) · [CONTRIBUTING.md](CONTRIBUTING.md). MIT licence.
