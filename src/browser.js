/**
 * Local Chromium control over the Chrome DevTools Protocol.
 *
 * Browser strategy:
 * 1. If a Chromium is already listening on the configured CDP port,
 *    attach to it (never kill a browser this process did not start).
 * 2. Otherwise launch the local Chromium on 127.0.0.1:<port> with a
 *    dedicated persistent user-data-dir, so login cookies survive
 *    across runs and no everyday profile is ever touched.
 *
 * Tab control is first-class: tabs are CDP targets. They are enumerated
 * with Target.getTargets, created with Target.createTarget, and closed
 * individually with Target.closeTarget. Nothing here ever closes the
 * browser to close a tab.
 *
 * Network: Chromium cannot authenticate to an
 * authenticated egress proxy by itself, so by default a local relay
 * (src/proxy-relay.js, 127.0.0.1 only) injects the upstream proxy
 * authorization read from the environment. Set
 * BROWSER_CONNECTOR_PROXY_MODE=none to launch without any proxy, or
 * =explicit with BROWSER_CONNECTOR_PROXY_SERVER to pass a proxy
 * address of your own.
 */

import { spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startProxyRelay } from "./proxy-relay.js";
import { connectWebSocket } from "./ws.js";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CALL_TIMEOUT_MS = 30000;

const log = (line) => process.stderr.write(`browser-connector: ${line}\n`);

/**
 * SPKI fingerprints of a locally installed CA, for Chromium's
 * --ignore-certificate-errors-spki-list. The authenticated egress proxy
 * terminates TLS with a CA that the machine already trusts for its system
 * tools (curl, Node, Python), but Chromium ships its own root store
 * and rejects it. Scoping the exception to that one CA's public key is
 * the narrow version of trusting it: any other bad certificate still
 * fails. Set BROWSER_CONNECTOR_TRUST_LOCAL_CA=0 to disable, or point
 * BROWSER_CONNECTOR_CA_FILE at a different PEM (file or bundle).
 */
export function localCaSpkiList(env = process.env) {
  if (env.BROWSER_CONNECTOR_TRUST_LOCAL_CA === "0") return [];
  const candidates = [
    env.BROWSER_CONNECTOR_CA_FILE,
    env.SSL_CERT_FILE,
  ].filter(Boolean);
  for (const path of candidates) {
    try {
      if (!existsSync(path)) continue;
      const pemText = readFileSync(path, "utf8");
      const blocks = pemText.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
      const prints = [];
      for (const block of blocks) {
        try {
          const cert = new X509Certificate(block);
          // In a bundle, only keep the self-signed local CA; for a
          // single-cert file this keeps that cert. Matching by name would
          // hardcode an environment detail, so single-cert files keep all.
          const isSelfSigned = cert.subject === cert.issuer;
          if (blocks.length > 1 && !isSelfSigned) continue;
          const spki = cert.publicKey.export({ type: "spki", format: "der" });
          prints.push(createHash("sha256").update(spki).digest("base64"));
        } catch {
          /* skip unparsable block */
        }
      }
      if (prints.length) return [...new Set(prints)];
    } catch {
      /* try next candidate */
    }
  }
  return [];
}

export function detectBrowserPath(env = process.env) {
  if (env.BROWSER_CONNECTOR_BROWSER) return env.BROWSER_CONNECTOR_BROWSER;
  const candidates = [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/brave-browser",
    "/usr/bin/microsoft-edge",
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  // Playwright cache, newest first.
  const cache = join(homedir(), ".cache", "ms-playwright");
  try {
    const entries = readdirSync(cache).filter((name) => name.startsWith("chromium-")).sort().reverse();
    for (const entry of entries) {
      const path = join(cache, entry, "chrome-linux64", "chrome");
      if (existsSync(path)) return path;
    }
  } catch {
    /* no cache */
  }
  return null;
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  static async connect(url) {
    let client;
    const ws = await connectWebSocket(url, {
      onMessage: (text) => client?.onMessage(text),
      onClose: () => client?.onClose(),
    });
    client = new CdpClient(ws);
    return client;
  }

  onMessage(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.id != null) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(`CDP error in ${entry.method}: ${message.error.message}`));
      else entry.resolve(message.result);
      return;
    }
    if (message.method) {
      const listeners = this.listeners.get(message.method);
      if (listeners) for (const listener of [...listeners]) listener(message.params || {});
    }
  }

  onClose() {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("CDP connection closed"));
    }
    this.pending.clear();
  }

  on(method, listener) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(listener);
    return () => this.listeners.get(method)?.delete(listener);
  }

  call(method, params = {}, timeoutMs = CALL_TIMEOUT_MS) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

const genericSnapshotJS = `(() => {
  document.querySelectorAll("[data-vmb-ref]").forEach((el) => el.removeAttribute("data-vmb-ref"));
  const interactive = document.querySelectorAll("a, button, input, select, textarea, [role='button'], [role='link'], [onclick], [contenteditable='true']");
  const elements = [];
  let n = 0;
  for (const el of interactive) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const ref = "e" + (++n);
    el.setAttribute("data-vmb-ref", ref);
    elements.push({
      ref: "@" + ref,
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute("type") || undefined,
      text: (el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("placeholder") || "").slice(0, 120),
    });
    if (n >= 200) break;
  }
  return { url: location.href, title: document.title, elements };
})()`;

const refAttr = (value) => String(value).replace(/^@/, "");
const isRef = (value) => /^@?e\d+$/.test(String(value || "").trim());

const elementLocator = (selectorOrRef) =>
  isRef(selectorOrRef)
    ? `document.querySelector("[data-vmb-ref='${refAttr(selectorOrRef)}']")`
    : `document.querySelector(${JSON.stringify(selectorOrRef ?? "")})`;

export class LocalBrowser {
  constructor({ env = process.env } = {}) {
    this.env = env;
    this.browserPath = detectBrowserPath(env);
    this.cdpPort = Number(env.BROWSER_CONNECTOR_CDP_PORT || 9223);
    this.profileDir = env.BROWSER_CONNECTOR_PROFILE || join(PROJECT_ROOT, "profile");
    this.headless = env.BROWSER_CONNECTOR_HEADLESS !== "0";
    this.process = null;
    this.launched = false;
    this.attached = false;
    this.relay = null;
    this.browserClient = null;
    this.browserVersion = null;
    this.pageClients = new Map();
    this.refsByTab = new Map();
    this.activeTabId = null;
  }

  async httpJson(path, method = "GET", timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const request = http.request({ host: "127.0.0.1", port: this.cdpPort, path, method, timeout: timeoutMs }, (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => {
          if (response.statusCode >= 400) {
            reject(new Error(`CDP HTTP ${response.statusCode} for ${path}`));
            return;
          }
          try {
            resolve(JSON.parse(body));
          } catch {
            reject(new Error(`CDP HTTP ${path} returned non-JSON`));
          }
        });
      });
      request.on("error", reject);
      request.on("timeout", () => request.destroy(new Error(`CDP HTTP ${path} timed out`)));
      request.end();
    });
  }

  async probeVersion() {
    try {
      return await this.httpJson("/json/version", "GET", 1500);
    } catch {
      return null;
    }
  }

  async ensureStarted() {
    if (this.browserClient) return;
    let version = await this.probeVersion();
    if (version && version.webSocketDebuggerUrl) {
      this.attached = true;
      this.browserVersion = version;
      log(`attached to running Chromium on CDP port ${this.cdpPort} (${version.Browser || "unknown"})`);
    } else {
      await this.launch();
      version = await this.httpJson("/json/version");
      this.browserVersion = version;
    }
    this.browserClient = await CdpClient.connect(version.webSocketDebuggerUrl);
  }

  async launch() {
    if (!this.browserPath) {
      throw new Error(
        "No Chromium found. Checked /usr/bin/*chrom*, and ~/.cache/ms-playwright. " +
          "Set BROWSER_CONNECTOR_BROWSER to the browser binary."
      );
    }
    mkdirSync(this.profileDir, { recursive: true });

    const proxyMode = (this.env.BROWSER_CONNECTOR_PROXY_MODE || "").toLowerCase() ||
      (this.env.https_proxy || this.env.HTTPS_PROXY || this.env.http_proxy || this.env.HTTP_PROXY ? "relay" : "none");
    let proxyArg = null;
    if (proxyMode === "relay") {
      this.relay = await startProxyRelay({
        env: this.env,
        port: Number(this.env.BROWSER_CONNECTOR_RELAY_PORT || 0),
        log,
      });
      proxyArg = `http://127.0.0.1:${this.relay.port}`;
      log(`local proxy relay on 127.0.0.1:${this.relay.port} (upstream ${this.relay.upstreamHost || "direct"})`);
    } else if (proxyMode === "explicit") {
      proxyArg = this.env.BROWSER_CONNECTOR_PROXY_SERVER || null;
    }

    const args = [
      `--remote-debugging-address=127.0.0.1`,
      `--remote-debugging-port=${this.cdpPort}`,
      `--user-data-dir=${this.profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-session-crashed-bubble",
      // Chromium refuses to start as root without --no-sandbox; opt in via env otherwise.
      ...((this.env.BROWSER_CONNECTOR_NO_SANDBOX === "1" || (typeof process.getuid === "function" && process.getuid() === 0)) ? ["--no-sandbox"] : []),
      "--disable-dev-shm-usage",
    ];
    if (proxyArg) {
      args.push(`--proxy-server=${proxyArg}`);
      // Local pages (test fixtures, local services) must never be proxied.
      args.push("--proxy-bypass-list=127.0.0.1;localhost;[::1]");
    }
    if (this.env.BROWSER_CONNECTOR_IGNORE_CERT_ERRORS === "1") {
      args.push("--ignore-certificate-errors");
    } else {
      const spkiList = localCaSpkiList(this.env);
      if (spkiList.length) args.push(`--ignore-certificate-errors-spki-list=${spkiList.join(",")}`);
    }
    if (this.env.BROWSER_CONNECTOR_EXTRA_ARGS) {
      try {
        const extra = JSON.parse(this.env.BROWSER_CONNECTOR_EXTRA_ARGS);
        if (Array.isArray(extra)) {
          for (const item of extra) if (typeof item === "string" && item.startsWith("--")) args.push(item);
        }
      } catch {
        log("ignoring BROWSER_CONNECTOR_EXTRA_ARGS: not a JSON array of strings");
      }
    }
    if (this.headless) args.push("--headless=new", "--disable-gpu");
    args.push("about:blank");

    log(`launching ${this.browserPath} on CDP port ${this.cdpPort}, profile ${this.profileDir}`);
    this.process = spawn(this.browserPath, args, { stdio: ["ignore", "ignore", "pipe"], env: this.env });
    this.launched = true;
    let stderrTail = "";
    this.process.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-4000);
    });
    let exitInfo = null;
    this.process.on("exit", (code) => {
      exitInfo = { code, stderrTail };
      if (this.browserClient) {
        this.browserClient = null;
      }
    });

    const started = Date.now();
    while (Date.now() - started < 20000) {
      if (exitInfo) {
        const last = stderrTail.trim().split("\n").filter(Boolean).pop() || "";
        throw new Error(`Chromium exited before exposing CDP (code ${exitInfo.code})${last ? `: ${last}` : ""}`);
      }
      const version = await this.probeVersion();
      if (version && version.webSocketDebuggerUrl) return;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error(`Chromium did not expose CDP on port ${this.cdpPort} within 20s`);
  }

  async targets() {
    await this.ensureStarted();
    const result = await this.browserClient.call("Target.getTargets");
    // type=page also reports Chromium's own UI pages (omnibox popups and
    // friends). Those are browser machinery, not tabs a caller opened or
    // a site spawned, so they are excluded from the tab list — and can
    // therefore never be "closed" as if they were content tabs.
    return (result.targetInfos || []).filter(
      (target) => target.type === "page" && !(target.url || "").startsWith("chrome://")
    );
  }

  async listTabs() {
    const targets = await this.targets();
    for (const target of targets) {
      if (!this.activeTabId) this.activeTabId = target.targetId;
    }
    return targets.map((target) => ({
      tab_id: target.targetId,
      target_id: target.targetId,
      title: target.title || "",
      url: target.url || "",
      active: target.targetId === this.activeTabId,
      attached: Boolean(target.attached),
    }));
  }

  async status() {
    await this.ensureStarted();
    const tabs = await this.listTabs();
    return {
      ok: true,
      browser: this.browserVersion?.Browser || null,
      browser_path: this.browserPath,
      cdp_port: this.cdpPort,
      profile_dir: this.profileDir,
      headless: this.headless,
      attached_to_existing: this.attached,
      launched_by_connector: this.launched,
      proxy_relay_port: this.relay?.port || null,
      active_tab_id: this.activeTabId,
      tab_count: tabs.length,
      tabs,
    };
  }

  async pageClient(tabId) {
    await this.ensureStarted();
    if (this.pageClients.has(tabId)) return this.pageClients.get(tabId);
    const list = await this.httpJson("/json/list");
    const target = list.find((entry) => entry.id === tabId && entry.webSocketDebuggerUrl);
    if (!target) throw new Error(`No tab with id ${tabId} — call browser_list_tabs`);
    const client = await CdpClient.connect(target.webSocketDebuggerUrl);
    this.pageClients.set(tabId, client);
    await client.call("Page.enable").catch(() => {});
    await client.call("Runtime.enable").catch(() => {});
    return client;
  }

  resolveTabId(tabId) {
    if (tabId) return tabId;
    if (this.activeTabId) return this.activeTabId;
    throw new Error("No active tab — call browser_open first");
  }

  async evalIn(tabId, expression, awaitPromise = false) {
    const client = await this.pageClient(tabId);
    const result = await client.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "Evaluation failed");
    }
    return result.result?.value;
  }

  async waitForPageLoad(targetId, waitMs) {
    const deadline = Date.now() + Math.max(0, waitMs);
    for (;;) {
      const state = await this.evalIn(targetId, `({ url: location.href, ready_state: document.readyState })`).catch(() => null);
      if (state && typeof state.url === "string") {
        if (state.url.startsWith("chrome-error://")) return "loaded";
        if (state.ready_state === "complete") return "loaded";
        if (state.ready_state === "interactive" && Date.now() > deadline - Math.min(1000, waitMs / 4)) return "loaded";
      }
      if (Date.now() >= deadline) return "timeout";
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  async open(url, { tab_id = null, new_tab = true, wait_ms = 15000 } = {}) {
    if (!/^https?:\/\//i.test(url || "")) throw new Error(`browser_open needs an absolute http(s) URL, got: ${url}`);
    await this.ensureStarted();
    const waitMs = Math.max(0, Math.min(Number(wait_ms) || 0, 60000));
    let targetId = tab_id;
    let navError = null;
    let loadState = "not-waited";
    if (!targetId && new_tab) {
      const created = await this.browserClient.call("Target.createTarget", { url: "about:blank", background: false });
      targetId = created.targetId;
    } else if (!targetId) {
      const tabs = await this.listTabs();
      targetId = tabs[0]?.tab_id;
      if (!targetId) {
        const created = await this.browserClient.call("Target.createTarget", { url: "about:blank", background: false });
        targetId = created.targetId;
      }
    }
    await this.browserClient.call("Target.activateTarget", { targetId }).catch(() => {});
    this.activeTabId = targetId;
    // Chromium's Local Network Access checks can block a CDP-driven
    // navigation to a loopback/local address. Granting the localNetwork
    // permission for the destination origin first is the supported way
    // to allow it in this dedicated automation profile; failure is fine
    // (public sites do not need it and older builds lack the permission).
    try {
      await this.browserClient.call("Browser.grantPermissions", {
        origin: new URL(url).origin,
        permissions: ["localNetworkAccess"],
      });
    } catch (error) {
      log(`grantPermissions(localNetworkAccess) for ${new URL(url).origin} not applied: ${error.message}`);
    }
    const client = await this.pageClient(targetId);
    try {
      const nav = await client.call("Page.navigate", { url });
      if (nav.errorText) navError = nav.errorText;
    } catch (error) {
      navError = error.message;
    }
    loadState = await this.waitForPageLoad(targetId, waitMs);
    // Let late error pages settle enough to be snapshot-able.
    await new Promise((resolve) => setTimeout(resolve, 250));

    const info = await this.evalIn(targetId, `({ url: location.href, title: document.title })`).catch(() => ({ url: null, title: null }));
    if (!navError && typeof info?.url === "string" && info.url.startsWith("chrome-error://")) {
      const bodyText = await this.evalIn(targetId, `(document.body ? document.body.innerText : "")`).catch(() => "");
      const match = String(bodyText || "").match(/ERR_[A-Z_]+/);
      if (match) navError = `net::${match[0]}`;
    }
    const tabs = await this.listTabs().catch(() => []);
    const current = tabs.find((tab) => tab.tab_id === targetId);
    return {
      tab_id: targetId,
      requested_url: url,
      current_url: info?.url || current?.url || null,
      title: info?.title || current?.title || "",
      load_state: loadState,
      navigation_error: navError,
    };
  }

  async snapshot(tab_id = null) {
    const targetId = this.resolveTabId(tab_id);
    this.activeTabId = targetId;
    const client = await this.pageClient(targetId);
    const dom = await this.evalIn(targetId, genericSnapshotJS);
    if (dom && Array.isArray(dom.elements)) {
      const map = new Map();
      for (const el of dom.elements) map.set(el.ref, el);
      this.refsByTab.set(targetId, map);
    }
    let accessibility = null;
    let accessibilityError = null;
    try {
      await client.call("Accessibility.enable");
      const tree = await client.call("Accessibility.getFullAXTree");
      const nodes = (tree.nodes || []).slice(0, 300).map((node) => ({
        role: node.role?.value || "",
        name: (node.name?.value || "").slice(0, 200),
        value: node.value?.value != null ? String(node.value.value).slice(0, 200) : undefined,
        backend_node_id: node.backendDOMNodeId,
      }));
      accessibility = { node_count: (tree.nodes || []).length, truncated: (tree.nodes || []).length > nodes.length, nodes };
    } catch (error) {
      accessibilityError = error.message;
    }
    return {
      tab_id: targetId,
      url: dom?.url || null,
      title: dom?.title || "",
      elements: dom?.elements || [],
      accessibility,
      accessibility_error: accessibilityError,
    };
  }

  async click(selector_or_ref, tab_id = null) {
    const targetId = this.resolveTabId(tab_id);
    this.activeTabId = targetId;
    const client = await this.pageClient(targetId);
    const point = await this.evalIn(
      targetId,
      `(() => {
        const el = ${elementLocator(selector_or_ref)};
        if (!el) throw new Error("Element not found: ${String(selector_or_ref).replace(/'/g, "")}");
        el.scrollIntoView({ block: "center", inline: "center" });
        const rect = el.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || "").slice(0, 120) };
      })()`
    );
    await client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 });
    await client.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const info = await this.evalIn(targetId, `({ url: location.href, title: document.title })`).catch(() => ({}));
    return { tab_id: targetId, clicked: selector_or_ref, element: { tag: point.tag, text: point.text }, current_url: info?.url || null, title: info?.title || "" };
  }

  async type(selector_or_ref, text, { tab_id = null, clear = true } = {}) {
    const targetId = this.resolveTabId(tab_id);
    this.activeTabId = targetId;
    const client = await this.pageClient(targetId);
    await this.evalIn(
      targetId,
      `(() => {
        const el = ${elementLocator(selector_or_ref)};
        if (!el) throw new Error("Element not found: ${String(selector_or_ref).replace(/'/g, "")}");
        el.focus();
        if (${clear ? "true" : "false"} && ("value" in el)) {
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) setter.call(el, ""); else el.value = "";
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }
        return true;
      })()`
    );
    await client.call("Input.insertText", { text: String(text ?? "") });
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { tab_id: targetId, typed_into: selector_or_ref, characters: String(text ?? "").length };
  }

  async extract(selector, tab_id = null) {
    const targetId = this.resolveTabId(tab_id);
    const text = await this.evalIn(
      targetId,
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector ?? "")});
        if (!el) return null;
        const value = "value" in el && el.value ? el.value : (el.innerText || el.textContent || "");
        return String(value).slice(0, 50000);
      })()`
    );
    if (text === null) throw new Error(`Element not found: ${selector}`);
    return { tab_id: targetId, selector, text };
  }

  async closeTab(tab_id) {
    if (!tab_id) throw new Error("browser_close_tab needs tab_id (from browser_list_tabs)");
    await this.ensureStarted();
    const before = await this.listTabs();
    if (!before.some((tab) => tab.tab_id === tab_id)) throw new Error(`No tab with id ${tab_id} — call browser_list_tabs`);
    try {
      await this.browserClient.call("Target.closeTarget", { targetId: tab_id });
    } catch {
      await this.httpJson(`/json/close/${encodeURIComponent(tab_id)}`).catch(() => {});
    }
    const closing = this.pageClients.get(tab_id);
    if (closing) closing.close();
    this.pageClients.delete(tab_id);
    this.refsByTab.delete(tab_id);
    if (this.activeTabId === tab_id) this.activeTabId = null;
    const deadline = Date.now() + 3000;
    let after = [];
    while (Date.now() < deadline) {
      after = await this.listTabs().catch(() => []);
      if (!after.some((tab) => tab.tab_id === tab_id)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!this.activeTabId && after.length) this.activeTabId = after[0].tab_id;
    return { closed_tab_id: tab_id, closed: !after.some((tab) => tab.tab_id === tab_id), remaining_tabs: after };
  }

  async closeBlockingTabs(keep_tab_id = null) {
    const tabs = await this.listTabs();
    const keep = keep_tab_id || this.activeTabId || tabs[0]?.tab_id || null;
    const closed = [];
    const failures = [];
    for (const tab of tabs) {
      if (tab.tab_id === keep) continue;
      try {
        const result = await this.closeTab(tab.tab_id);
        if (result.closed) closed.push(tab.tab_id);
        else failures.push({ tab_id: tab.tab_id, error: "target still listed after close" });
      } catch (error) {
        failures.push({ tab_id: tab.tab_id, error: error.message });
      }
    }
    return { kept_tab_id: keep, closed_tab_ids: closed, closed_count: closed.length, failures, remaining_tabs: await this.listTabs().catch(() => []) };
  }

  async screenshot(tab_id = null, format = "png") {
    const targetId = this.resolveTabId(tab_id);
    const client = await this.pageClient(targetId);
    await client.call("Page.enable").catch(() => {});
    const shot = await client.call("Page.captureScreenshot", { format: format === "jpeg" ? "jpeg" : "png", fromSurface: true });
    return { tab_id: targetId, format: format === "jpeg" ? "jpeg" : "png", data: shot.data, byte_length: Math.floor((shot.data.length * 3) / 4) };
  }

  async close() {
    for (const client of this.pageClients.values()) client.close();
    this.pageClients.clear();
    if (this.launched && this.browserClient) {
      // Graceful Browser.close so the persistent profile does not treat
      // the shutdown as a crash and restore the run's tabs next launch.
      await this.browserClient.call("Browser.close").catch(() => {});
      const deadline = Date.now() + 3000;
      while (this.process && !this.process.killed && this.process.exitCode === null && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (this.browserClient) this.browserClient.close();
    this.browserClient = null;
    if (this.launched && this.process && !this.process.killed && this.process.exitCode === null) {
      this.process.kill("SIGTERM");
    }
    this.process = null;
    if (this.relay) {
      await this.relay.close().catch(() => {});
      this.relay = null;
    }
  }
}
