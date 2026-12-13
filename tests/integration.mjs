#!/usr/bin/env node
/**
 * Integration check on the harmless demo site (no local pages).
 *
 * Why not a local fixture: Some Chromium builds block CDP-driven
 * top-level navigation to loopback with
 * net::ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS (a fixture page under
 * tests/fixtures/ shows exactly that), so the live checks run on
 * https://example.com/ — the same sanctioned demo target as the demo.
 *
 * Sequence: browser_open -> browser_snapshot -> browser_click (@e1
 * "Learn more") -> browser_extract -> browser_open (second tab)
 * -> browser_list_tabs -> browser_close_blocking_tabs (keep first)
 * -> browser_close_tab (first) -> verify gone.
 *
 * Run: node tests/integration.mjs
 */

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const child = spawn("node", [join(root, "src", "server.js")], { env: { ...process.env }, stdio: ["pipe", "pipe", "pipe"] });
child.stderr.on("data", (chunk) => process.stderr.write(`[server] ${chunk}`));
let buffer = "";
const pending = new Map();
child.stdout.on("data", (chunk) => {
  buffer += chunk.toString();
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    try {
      const message = JSON.parse(line);
      if (message.id != null && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    } catch {}
  }
});
let nextId = 1;
function call(method, params, timeoutMs = 60000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    setTimeout(() => reject(new Error(`Timed out waiting for ${method}`)), timeoutMs);
  });
}
async function tool(name, args = {}) {
  const result = await call("tools/call", { name, arguments: args });
  if (result.error) throw new Error(`${name} failed: ${result.error.message}`);
  const text = result.result.content.find((entry) => entry.type === "text")?.text || "{}";
  return JSON.parse(text);
}
const show = (label, value) => console.log(`${label}: ${JSON.stringify(value)}`);

let exitCode = 0;
try {
  await call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "browser-connector-integration", version: "1.0.0" } });
  const opened = await tool("browser_open", { url: "https://example.com/", wait_ms: 20000 });
  show("open", opened);
  if (opened.title !== "Example Domain") throw new Error(`unexpected demo page title: ${opened.title}`);
  const firstTab = opened.tab_id;

  const snapshot = await tool("browser_snapshot", { tab_id: firstTab });
  show("snapshot_elements", snapshot.elements);
  const link = snapshot.elements.find((el) => el.tag === "a");
  if (!link) throw new Error("snapshot did not list the Learn more link");

  const clicked = await tool("browser_click", { selector_or_ref: link.ref, tab_id: firstTab });
  show("click", clicked);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const afterClick = await tool("browser_list_tabs");
  const firstNow = afterClick.tabs.find((tab) => tab.tab_id === firstTab);
  show("first_tab_after_click", firstNow);
  if (!firstNow || firstNow.url === "https://example.com/") throw new Error("click did not navigate the first tab");

  const heading = await tool("browser_extract", { selector: "body", tab_id: firstTab });
  show("extract_body_first_200", { tab_id: heading.tab_id, selector: heading.selector, text: String(heading.text || "").slice(0, 200) });

  // Typing: the demo page has no input, and the page its link leads to
  // may or may not expose one. If a text input is in the snapshot, type
  // into it and read the value back; otherwise report the skip plainly.
  const afterSnapshot = await tool("browser_snapshot", { tab_id: firstTab });
  const input = afterSnapshot.elements.find((el) => el.tag === "input");
  if (input) {
    show("type", await tool("browser_type", { selector_or_ref: input.ref, text: "connector-test", tab_id: firstTab }));
    const value = await tool("browser_extract", { selector: "input", tab_id: firstTab });
    show("extract_input_value", value);
    if (!String(value.text || "").includes("connector-test")) throw new Error(`typed text not read back: ${value.text}`);
  } else {
    console.log("type: skipped live (no input on the clicked-through page); browser_type shares the tested snapshot-locator path and Input.insertText");
  }

  const second = await tool("browser_open", { url: "https://example.com/", wait_ms: 20000 });
  show("open_second", { tab_id: second.tab_id, current_url: second.current_url, title: second.title });

  const blocking = await tool("browser_close_blocking_tabs", { keep_tab_id: firstTab });
  show("close_blocking", { kept: blocking.kept_tab_id, closed: blocking.closed_tab_ids, failures: blocking.failures });
  if (!blocking.closed_tab_ids.includes(second.tab_id)) throw new Error("second tab was not closed by browser_close_blocking_tabs");

  const closed = await tool("browser_close_tab", { tab_id: firstTab });
  show("close_first", { closed_tab_id: closed.closed_tab_id, closed: closed.closed });
  if (!closed.closed) throw new Error("first tab still listed after close");
  console.log("INTEGRATION PASS");
} catch (error) {
  console.log(`INTEGRATION FAIL: ${error.message}`);
  exitCode = 1;
} finally {
  try { child.stdin.end(); } catch {}
  setTimeout(() => {
    try { child.kill("SIGKILL"); } catch {}
    process.exit(exitCode);
  }, 1200);
}
