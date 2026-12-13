# Architecture

```
MCP client --stdio JSON-RPC--> src/server.js --> src/tools.js (validate/dispatch)
                                                   |
                                              src/browser.js (CDP over src/ws.js)
                                                   | 127.0.0.1 only
                                              local Chromium (dedicated profile/)
                                                   |
                              optional src/proxy-relay.js (127.0.0.1) --> upstream proxy from env
```

- **Attach-or-launch:** if CDP already answers on the configured port, attach and never kill that browser; otherwise launch a found Chromium with `--remote-debugging-address=127.0.0.1` and a dedicated `--user-data-dir`.
- **Tabs are CDP targets:** `Target.getTargets` / `createTarget` / `closeTarget`, so one tab can close while a session tab stays live.
- **Snapshot:** accessibility tree plus interactive elements with `@eN` refs usable by click/type.
- **Proxy relay:** raw-TCP loopback relay that injects upstream `Proxy-Authorization` from the environment (Chromium cannot take proxy credentials by flag). Credentials stay in memory only.
- **Local CA:** optional SPKI-scoped trust for a locally installed CA (`BROWSER_CONNECTOR_CA_FILE`), instead of blanket certificate-error ignoring.
- **Persistent-profile pattern:** a dedicated profile directory (git-ignored, never published) lets a *separately managed* long-lived browser keep its session across agent runs; see the companion `my-browser` wrapper. Any site-specific automation belongs in your own private layer, not in this repo.
