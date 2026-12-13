# AGENTS.md

- Entry: `src/server.js` (MCP stdio). Core: `src/browser.js` (CDP), `src/tools.js` (tool schemas/dispatch), `src/ws.js` (minimal WebSocket), `src/proxy-relay.js` (loopback proxy relay).
- Zero dependencies; keep it that way. Node 18+ ESM.
- NEVER commit `profile/`, cookies, session state, downloads, `.env`, logs, or screenshots of real sessions. `.gitignore` covers these — do not weaken it.
- CDP/relay must stay bound to 127.0.0.1. Never log proxy credentials or typed text (`browser_type` returns a count only).
- Verify with `npm run syntax`. `npm run test:integration` launches a real local browser against example.com — only run it when that is intended.
- No invented performance/usage numbers in docs.
