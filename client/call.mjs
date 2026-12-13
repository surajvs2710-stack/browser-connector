#!/usr/bin/env node
/**
 * One-shot MCP client for the machine Browser Connector.
 *
 * Spawns the server, makes one tools/call (or tools/list), prints the
 * result, and disconnects. If the server had to launch Chromium, that
 * Chromium is stopped on disconnect; a pre-existing browser the server
 * attached to is left alone, and the persistent profile keeps cookies
 * either way.
 *
 * Usage:
 *   node client/call.mjs tools/list
 *   node client/call.mjs browser_open '{"url":"https://example.com/"}'
 *   node client/call.mjs browser_list_tabs
 */

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const [, , name, argsJson] = process.argv;
if (!name) {
  console.error("Usage: node client/call.mjs <tool-name|tools/list> ['<json args>']");
  process.exit(2);
}
let args = {};
if (argsJson) {
  try {
    args = JSON.parse(argsJson);
  } catch {
    console.error("Second argument must be a JSON object of tool arguments.");
    process.exit(2);
  }
}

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
function call(method, params, timeoutMs = 90000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    setTimeout(() => reject(new Error(`Timed out waiting for ${method}`)), timeoutMs);
  });
}

try {
  await call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "browser-connector-call", version: "1.0.0" } });
  const result = name === "tools/list" ? await call("tools/list", {}) : await call("tools/call", { name, arguments: args });
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(`CALL ERROR: ${error.message}`);
  process.exitCode = 1;
} finally {
  try { child.stdin.end(); } catch {}
  setTimeout(() => {
    try { child.kill("SIGKILL"); } catch {}
    process.exit(process.exitCode || 0);
  }, 1200);
}
