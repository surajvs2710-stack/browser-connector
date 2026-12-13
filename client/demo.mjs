#!/usr/bin/env node
/**
 * End-to-end demo for the machine Browser Connector.
 *
 * Spawns the MCP server over stdio, then:
 *   initialize -> tools/list -> browser_status
 *   -> browser_open https://example.com (new tab)
 *   -> browser_snapshot
 *   -> browser_extract h1 (best effort)
 *   -> browser_list_tabs
 *   -> browser_close_tab (the demo tab)
 *   -> browser_list_tabs (verifies the tab is gone)
 *
 * Harmless test URL only. No credentials, no login, no portal.
 * Usage: node client/demo.mjs [url]
 */

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const url = process.argv[2] || "https://example.com/";

const child = spawn("node", [join(root, "src", "server.js")], {
  env: { ...process.env },
  stdio: ["pipe", "pipe", "pipe"],
});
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
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      console.log("NON-JSON SERVER OUTPUT:", line);
      continue;
    }
    if (message.id != null && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  }
});

let nextId = 1;
function call(method, params, timeoutMs = 90000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}`));
      }
    }, timeoutMs);
  });
}

function tool(name, args = {}) {
  return call("tools/call", { name, arguments: args });
}

function textOf(result) {
  const item = result?.result?.content?.find((entry) => entry.type === "text");
  return item?.text ?? JSON.stringify(result);
}

function show(label, result) {
  console.log(`\n=== ${label} ===`);
  if (result?.error) {
    console.log(`ERROR ${result.error.code}: ${result.error.message}`);
    return null;
  }
  const text = textOf(result);
  try {
    const parsed = JSON.parse(text);
    console.log(JSON.stringify(parsed, null, 2).slice(0, 6000));
    return parsed;
  } catch {
    console.log(text.slice(0, 6000));
    return text;
  }
}

let exitCode = 0;
try {
  const init = await call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "browser-connector-demo", version: "1.0.0" } });
  console.log("=== initialize ===");
  console.log(JSON.stringify(init.result, null, 2));

  const list = await call("tools/list", {});
  console.log("\n=== tools/list ===");
  console.log((list.result?.tools || []).map((toolDef) => toolDef.name).join(", "));

  show("browser_status (before open)", await tool("browser_status"));

  console.log(`\nDemo URL: ${url}  at ${new Date().toISOString()}`);
  const opened = show("browser_open", await tool("browser_open", { url, wait_ms: 20000 }));
  const tabId = opened?.tab_id;
  if (!tabId) throw new Error("browser_open did not return a tab_id");

  const snapshot = show("browser_snapshot", await tool("browser_snapshot", { tab_id: tabId }));

  const heading = await tool("browser_extract", { selector: "h1", tab_id: tabId }).catch(() => null);
  if (heading) show("browser_extract h1 (best effort)", heading);

  show("browser_list_tabs (before close)", await tool("browser_list_tabs"));

  const closed = show("browser_close_tab", await tool("browser_close_tab", { tab_id: tabId }));
  const after = show("browser_list_tabs (after close)", await tool("browser_list_tabs"));
  const stillThere = Array.isArray(after?.tabs) && after.tabs.some((tab) => tab.tab_id === tabId);
  console.log(`\nDemo tab ${tabId} still listed after close: ${stillThere}`);
  if (stillThere || closed?.closed === false) exitCode = 1;
  if (snapshot?.url && String(snapshot.url).startsWith("chrome-error://")) {
    console.log("NOTE: the page itself is a Chrome error page — the tab mechanics above still prove open/snapshot/close; the navigation result is reported exactly as Chromium returned it.");
  }
} catch (error) {
  console.log(`\nDEMO ERROR: ${error.message}`);
  exitCode = 1;
} finally {
  try { child.stdin.end(); } catch {}
  setTimeout(() => {
    try { child.kill("SIGKILL"); } catch {}
    process.exit(exitCode);
  }, 1200);
}
