#!/usr/bin/env node
/**
 * Browser Connector — MCP stdio server.
 *
 * Drives the local Chromium over CDP (see src/browser.js). Local
 * only: the server talks newline-delimited JSON-RPC on stdio to its MCP
 * client, and TCP/WebSocket only to 127.0.0.1 (the CDP port and the
 * local proxy relay). It makes no external network calls itself and
 * contains no telemetry.
 *
 * Tools: browser_status, browser_open, browser_snapshot, browser_click,
 * browser_type, browser_extract, browser_list_tabs, browser_close_tab,
 * browser_close_blocking_tabs, browser_screenshot.
 *
 * Configuration is environment-only (see README.md). The browser is
 * launched lazily on the first tool call and, when this process started
 * it, stopped when the MCP client disconnects. A browser the connector
 * attached to is left running.
 */

import { createInterface } from "node:readline";
import { LocalBrowser } from "./browser.js";
import { TOOLS, executeTool, findTool, validateArguments } from "./tools.js";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_NAME = "browser-connector";
const SERVER_VERSION = "1.0.0";

const browser = new LocalBrowser();
let activeCalls = 0;
let shuttingDown = false;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendError(id, message, code = -32000) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function asToolResult(name, value) {
  if (name === "browser_screenshot" && value && value.data) {
    return {
      content: [
        { type: "text", text: JSON.stringify({ tab_id: value.tab_id, format: value.format, byte_length: value.byte_length }) },
        { type: "image", data: value.data, mimeType: value.format === "jpeg" ? "image/jpeg" : "image/png" },
      ],
    };
  }
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

async function maybeClose() {
  if (shuttingDown && activeCalls === 0) {
    await browser.close().catch(() => {});
  }
}

async function handleToolsList(id) {
  activeCalls += 1;
  try {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  } finally {
    activeCalls -= 1;
    void maybeClose();
  }
}

async function handleToolCall(id, params) {
  activeCalls += 1;
  try {
    const name = params?.name;
    const tool = typeof name === "string" ? findTool(name) : null;
    if (!tool) {
      sendError(id, `Unknown tool: ${String(name)}. Call tools/list for the available tools.`, -32602);
      return;
    }
    const args = params.arguments ?? {};
    const validation = validateArguments(args, tool.inputSchema);
    if (validation) {
      sendError(id, validation, -32602);
      return;
    }
    const result = await executeTool(browser, name, args);
    send({ jsonrpc: "2.0", id, result: asToolResult(name, result) });
  } catch (error) {
    sendError(id, error.message || String(error));
  } finally {
    activeCalls -= 1;
    void maybeClose();
  }
}

function handleMessage(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    sendError(null, "Parse error: request is not valid JSON", -32700);
    return;
  }
  if (request === null || typeof request !== "object" || Array.isArray(request)) {
    sendError(null, "Invalid Request: body must be a JSON-RPC 2.0 object", -32600);
    return;
  }
  if (request.jsonrpc !== "2.0") {
    sendError(request.id ?? null, `Invalid Request: expected jsonrpc "2.0"`, -32600);
    return;
  }
  if (typeof request.method !== "string" || request.method.length === 0) {
    sendError(request.id ?? null, "Invalid Request: method must be a non-empty string", -32600);
    return;
  }
  if (request.method.startsWith("notifications/")) return;

  const id = request.id ?? null;
  switch (request.method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      });
      return;
    case "ping":
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    case "tools/list":
      void handleToolsList(id);
      return;
    case "tools/call":
      void handleToolCall(id, request.params);
      return;
    default:
      sendError(id, `Method not found: ${request.method}`, -32601);
  }
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", handleMessage);
rl.on("close", () => {
  shuttingDown = true;
  void maybeClose();
});
process.on("SIGTERM", () => {
  shuttingDown = true;
  void maybeClose().then(() => process.exit(0));
});
process.on("SIGINT", () => {
  shuttingDown = true;
  void maybeClose().then(() => process.exit(0));
});
