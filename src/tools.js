/**
 * Tool surface for the Browser connector.
 *
 * Names follow the requested contract exactly (snake_case arguments
 * included), so a caller can use the documented shapes verbatim:
 * browser_open(url), browser_snapshot(), browser_click(selector_or_ref),
 * browser_type(selector_or_ref, text), browser_extract(selector),
 * browser_list_tabs(), browser_close_tab(tab_id),
 * browser_close_blocking_tabs(), browser_screenshot().
 * browser_status is added for health checks.
 */

const tabId = { type: "integer", description: "Unused; tab ids are CDP target strings." };

export const TOOLS = [
  {
    name: "browser_status",
    description: "Health check: browser version and path, CDP port, persistent profile dir, whether the connector attached to a running Chromium or launched its own, the local proxy relay port, the active tab, and the open tab list. Call first to see which mode you are in.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "browser_open",
    description: "Open a URL. By default creates a NEW tab (so it can later be closed with browser_close_tab without touching other tabs); pass tab_id to navigate an existing tab instead, or new_tab=false to reuse the active tab. Returns the new tab_id, the requested and current URL, title, load state, and any CDP navigation error text. Does not wait for network idle; follow with browser_snapshot.",
    inputSchema: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string", description: "Absolute http(s) URL to open" },
        tab_id: { type: "string", description: "Existing tab id from browser_list_tabs to navigate instead of opening a new tab" },
        new_tab: { type: "boolean", default: true, description: "Open in a new tab (default true)" },
        wait_ms: { type: "integer", minimum: 0, maximum: 60000, default: 15000, description: "Max ms to wait for the page load event" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_snapshot",
    description: "Accessibility-tree snapshot of a tab plus its interactive elements with @eN refs (usable in browser_click / browser_type in place of a CSS selector). The accessibility part is capped at 300 nodes and says when it truncated. Uses the active tab when tab_id is omitted.",
    inputSchema: {
      type: "object",
      properties: { tab_id: { type: "string", description: "Tab id from browser_list_tabs; omit for the active tab" } },
      additionalProperties: false,
    },
  },
  {
    name: "browser_click",
    description: "Click an element by CSS selector, or by an @eN ref from browser_snapshot. Scrolls the element into view and dispatches a real mouse press/release at its centre. Fails with 'Element not found' rather than clicking something else.",
    inputSchema: {
      type: "object",
      required: ["selector_or_ref"],
      properties: {
        selector_or_ref: { type: "string", description: "CSS selector or @eN ref from browser_snapshot" },
        tab_id: { type: "string", description: "Tab id; omit for the active tab" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_type",
    description: "Type text into a field named by CSS selector or @eN ref. Focuses the field first; clear=true (default) empties an input/textarea through its native value setter (firing input/change) before inserting the text. Returns only the character count, never the typed text, so it is safe for credentials typed under a human gate.",
    inputSchema: {
      type: "object",
      required: ["selector_or_ref", "text"],
      properties: {
        selector_or_ref: { type: "string", description: "CSS selector or @eN ref from browser_snapshot" },
        text: { type: "string", description: "Text to insert" },
        tab_id: { type: "string", description: "Tab id; omit for the active tab" },
        clear: { type: "boolean", default: true, description: "Clear an existing input/textarea value first" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_extract",
    description: "Return the text of one element: its value for form fields, otherwise innerText/textContent, capped at 50,000 characters. Fails with 'Element not found' when the selector matches nothing.",
    inputSchema: {
      type: "object",
      required: ["selector"],
      properties: {
        selector: { type: "string", description: "CSS selector" },
        tab_id: { type: "string", description: "Tab id; omit for the active tab" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_list_tabs",
    description: "List every open page tab (CDP target), including popups and new windows spawned by the site: tab_id, title, url, and which tab the connector treats as active. The tab_id values are what the other tools accept.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "browser_close_tab",
    description: "Close ONE specific tab by tab_id (Target.closeTarget) and verify it is gone from browser_list_tabs. Never closes the browser and never touches any other tab. This is the tool for dismissing a finished sync/report tab while a session tab stays live.",
    inputSchema: {
      type: "object",
      required: ["tab_id"],
      properties: { tab_id: { type: "string", description: "Tab id from browser_list_tabs" } },
      additionalProperties: false,
    },
  },
  {
    name: "browser_close_blocking_tabs",
    description: "Close every page tab except the working tab (keep_tab_id, or the active tab by default) — the sweep for popups and spawned windows that block a flow. Reports each closed tab id and any failure by tab id. Use with care during a live session: it closes report tabs too, so pass keep_tab_id explicitly for the tab that must survive.",
    inputSchema: {
      type: "object",
      properties: { keep_tab_id: { type: "string", description: "Tab id that must survive; defaults to the active tab" } },
      additionalProperties: false,
    },
  },
  {
    name: "browser_screenshot",
    description: "Capture the visible viewport of a tab as PNG or JPEG, returned as an MCP image. For debugging only; screenshots can contain whatever is on screen, so do not use on credential or OTP screens unless the user asked for exactly that.",
    inputSchema: {
      type: "object",
      properties: {
        tab_id: { type: "string", description: "Tab id; omit for the active tab" },
        format: { type: "string", enum: ["png", "jpeg"], default: "png" },
      },
      additionalProperties: false,
    },
  },
];

// tabId export kept out of the wire schemas (ids are strings, not integers).
void tabId;

export function findTool(name) {
  return TOOLS.find((tool) => tool.name === name);
}

export function validateArguments(args, schema) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return "arguments must be an object";
  const properties = schema.properties || {};
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!(key in properties)) return `Unknown argument: ${key}`;
    }
  }
  for (const key of schema.required || []) {
    if (args[key] === undefined) return `Missing required argument: ${key}`;
  }
  for (const [key, prop] of Object.entries(properties)) {
    const value = args[key];
    if (value === undefined) continue;
    if (prop.type === "string" && (typeof value !== "string" || value.length === 0)) return `${key} must be a non-empty string`;
    if (prop.type === "integer" && !Number.isInteger(value)) return `${key} must be an integer`;
    if (prop.type === "boolean" && typeof value !== "boolean") return `${key} must be a boolean`;
    if (prop.enum && !prop.enum.includes(value)) return `${key} must be one of: ${prop.enum.join(", ")}`;
    if (prop.type === "integer" && prop.minimum != null && value < prop.minimum) return `${key} must be >= ${prop.minimum}`;
    if (prop.type === "integer" && prop.maximum != null && value > prop.maximum) return `${key} must be <= ${prop.maximum}`;
  }
  return null;
}

export async function executeTool(browser, name, args = {}) {
  switch (name) {
    case "browser_status":
      return browser.status();
    case "browser_open":
      return browser.open(args.url, { tab_id: args.tab_id || null, new_tab: args.new_tab !== false, wait_ms: args.wait_ms ?? 15000 });
    case "browser_snapshot":
      return browser.snapshot(args.tab_id || null);
    case "browser_click":
      return browser.click(args.selector_or_ref, args.tab_id || null);
    case "browser_type":
      return browser.type(args.selector_or_ref, args.text, { tab_id: args.tab_id || null, clear: args.clear !== false });
    case "browser_extract":
      return browser.extract(args.selector, args.tab_id || null);
    case "browser_list_tabs":
      return { tabs: await browser.listTabs() };
    case "browser_close_tab":
      return browser.closeTab(args.tab_id);
    case "browser_close_blocking_tabs":
      return browser.closeBlockingTabs(args.keep_tab_id || null);
    case "browser_screenshot":
      return browser.screenshot(args.tab_id || null, args.format || "png");
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
