/**
 * Local authenticated proxy relay (127.0.0.1 only).
 *
 * Why this exists: Chromium cannot use an authenticated egress
 * proxy directly. The proxy requires Basic authentication, and Chromium
 * has no supported way to take proxy credentials from a command-line
 * flag (an embedded userinfo proxy URL is rejected, and an
 * unauthenticated proxy gets no usable tunnel). This relay accepts
 * unauthenticated proxy requests from the local Chromium only, injects
 * the upstream Proxy-Authorization from the process environment at
 * runtime, and tunnels.
 *
 * It is a raw TCP server rather than an http.Server on purpose: Chromium
 * sends both CONNECT tunnels and plain-HTTP absolute-URI proxy requests
 * (including its own background service hosts), and Node's http stack
 * rejects forwarding those by Host authority. Raw forwarding, filtering
 * only the Proxy-Authorization header, handles both shapes with no
 * interpretation of bodies.
 *
 * Guarantees:
 * - Binds 127.0.0.1 only. Never exposed on any other interface.
 * - Upstream credentials are read from the environment into memory at
 *   start. They are never written to disk, never logged, never put in
 *   the Chromium process arguments.
 * - No telemetry, no other network destination: sockets go only to the
 *   configured upstream proxy, or (in direct mode) to the CONNECT
 *   target Chromium asked for.
 * - A bad request closes its own socket; it can never crash the server.
 */

import net from "node:net";
import { URL } from "node:url";

function parseUpstream(env) {
  const raw = env.BROWSER_CONNECTOR_UPSTREAM_PROXY || env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY || "";
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:") return null;
    return {
      host: parsed.hostname,
      port: Number(parsed.port || 80),
      auth: parsed.username
        ? Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password || "")}`).toString("base64")
        : null,
    };
  } catch {
    return null;
  }
}

function pipePair(a, b) {
  a.pipe(b);
  b.pipe(a);
  const closeBoth = () => {
    try { a.destroy(); } catch {}
    try { b.destroy(); } catch {}
  };
  a.on("error", closeBoth);
  b.on("error", closeBoth);
  a.on("close", closeBoth);
  b.on("close", closeBoth);
}

export async function startProxyRelay({ env = process.env, port = 0, log = () => {} } = {}) {
  const upstream = parseUpstream(env);
  const sockets = new Set();
  const track = (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    return socket;
  };

  function handleConnect(clientSocket, target, rest) {
    const sep = target.lastIndexOf(":");
    const targetHost = sep > 0 ? target.slice(0, sep) : target;
    const targetPort = sep > 0 ? Number(target.slice(sep + 1) || 443) : 443;

    if (!upstream) {
      const direct = track(net.connect({ host: targetHost, port: targetPort }, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (rest && rest.length) direct.write(rest);
        pipePair(direct, clientSocket);
      }));
      direct.on("error", () => {
        try { clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n"); clientSocket.end(); } catch {}
      });
      return;
    }

    const up = track(net.connect({ host: upstream.host, port: upstream.port }, () => {
      let request =
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` +
        `Host: ${targetHost}:${targetPort}\r\n` +
        "Proxy-Connection: keep-alive\r\n";
      if (upstream.auth) request += `Proxy-Authorization: Basic ${upstream.auth}\r\n`;
      request += "\r\n";
      up.write(request);
    }));

    let responseBuffer = Buffer.alloc(0);
    const onData = (chunk) => {
      responseBuffer = Buffer.concat([responseBuffer, chunk]);
      const headerEnd = responseBuffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (responseBuffer.length > 32768) up.destroy();
        return;
      }
      up.removeListener("data", onData);
      const statusLine = responseBuffer.subarray(0, responseBuffer.indexOf("\r\n")).toString("latin1");
      const status = Number(statusLine.split(" ")[1] || "0");
      const leftover = responseBuffer.subarray(headerEnd + 4);
      if (status !== 200) {
        log(`proxy relay: upstream CONNECT ${targetHost}:${targetPort} -> ${status}`);
        try { clientSocket.write(`HTTP/1.1 ${status || 502} Proxy Error\r\n\r\n`); clientSocket.end(); } catch {}
        up.destroy();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (leftover && leftover.length) clientSocket.write(leftover);
      if (rest && rest.length) up.write(rest);
      pipePair(up, clientSocket);
    };
    up.on("data", onData);
    up.on("error", () => {
      try { clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n"); clientSocket.end(); } catch {}
    });
  }

  function handlePlainHttp(clientSocket, firstLine, rawLines, rest) {
    if (!upstream) {
      try { clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n"); clientSocket.end(); } catch {}
      return;
    }
    const up = track(net.connect({ host: upstream.host, port: upstream.port }, () => {
      const outLines = [firstLine];
      for (const line of rawLines) {
        if (!line) continue;
        if (/^proxy-authorization:/i.test(line)) continue;
        outLines.push(line);
      }
      if (upstream.auth) outLines.splice(1, 0, `Proxy-Authorization: Basic ${upstream.auth}`);
      up.write(Buffer.concat([Buffer.from(`${outLines.join("\r\n")}\r\n\r\n`, "latin1"), rest || Buffer.alloc(0)]));
      pipePair(up, clientSocket);
    }));
    up.on("error", () => {
      try { clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n"); clientSocket.end(); } catch {}
    });
  }

  const server = net.createServer((clientSocket) => {
    track(clientSocket);
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (buffer.length > 65536) clientSocket.destroy();
        return;
      }
      clientSocket.removeListener("data", onData);
      try {
        const headText = buffer.subarray(0, headerEnd).toString("latin1");
        const rest = buffer.subarray(headerEnd + 4);
        const lines = headText.split("\r\n");
        const firstLine = lines[0] || "";
        const [method, target] = firstLine.split(" ");
        if ((method || "").toUpperCase() === "CONNECT") {
          handleConnect(clientSocket, target || "", rest);
        } else {
          handlePlainHttp(clientSocket, firstLine, lines.slice(1), rest);
        }
      } catch {
        try { clientSocket.destroy(); } catch {}
      }
    };
    clientSocket.on("data", onData);
    clientSocket.on("error", () => {
      try { clientSocket.destroy(); } catch {}
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  const address = server.address();
  return {
    port: address.port,
    upstreamHost: upstream ? upstream.host : null,
    upstreamPort: upstream ? upstream.port : null,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) {
          try { socket.destroy(); } catch {}
        }
        server.close(() => resolve());
      }),
  };
}
