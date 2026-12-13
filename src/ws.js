/**
 * Minimal RFC 6455 WebSocket client over node:net.
 *
 * Just enough for Chrome DevTools Protocol on 127.0.0.1: handshakes,
 * masked text frames out, (possibly fragmented) text frames in, ping/pong.
 * No dependencies, no TLS (CDP here is a localhost plaintext socket).
 */

import { createHash, randomBytes } from "node:crypto";
import net from "node:net";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function connectWebSocket(url, { timeoutMs = 10000, onMessage = () => {}, onClose = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    if (parsed.protocol !== "ws:") {
      reject(new Error(`Only ws:// CDP endpoints are supported, got ${parsed.protocol}`));
      return;
    }
    const host = parsed.hostname;
    const port = Number(parsed.port || 80);
    const path = `${parsed.pathname}${parsed.search}`;
    const key = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1").update(key + WS_GUID).digest("base64");

    const socket = net.createConnection({ host, port });
    let settled = false;
    let upgraded = false;
    let buffer = Buffer.alloc(0);
    let fragments = [];

    const timer = setTimeout(() => fail(new Error(`WebSocket handshake with ${host}:${port} timed out`)), timeoutMs);

    function fail(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      reject(error);
    }

    function sendFrame(opcode, payload) {
      const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
      const mask = randomBytes(4);
      let header;
      if (data.length < 126) {
        header = Buffer.from([0x80 | opcode, 0x80 | data.length]);
      } else if (data.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(data.length, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(data.length), 2);
      }
      const masked = Buffer.alloc(data.length);
      for (let i = 0; i < data.length; i += 1) masked[i] = data[i] ^ mask[i % 4];
      socket.write(Buffer.concat([header, mask, masked]));
    }

    function handleFrames() {
      for (;;) {
        if (buffer.length < 2) return;
        const fin = (buffer[0] & 0x80) !== 0;
        const opcode = buffer[0] & 0x0f;
        let length = buffer[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < offset + 2) return;
          length = buffer.readUInt16BE(offset);
          offset += 2;
        } else if (length === 127) {
          if (buffer.length < offset + 8) return;
          length = Number(buffer.readBigUInt64BE(offset));
          offset += 8;
        }
        if (length > 64 * 1024 * 1024) {
          fail(new Error("WebSocket frame exceeds the 64 MiB cap"));
          return;
        }
        if (buffer.length < offset + length) return;
        const payload = buffer.subarray(offset, offset + length);
        buffer = buffer.subarray(offset + length);
        if (opcode === 0x9) { // ping
          sendFrame(0xA, payload);
          continue;
        }
        if (opcode === 0x8) { // close
          try { socket.end(); } catch {}
          onClose();
          continue;
        }
        if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
          fragments.push(Buffer.from(payload));
          if (fin) {
            const whole = Buffer.concat(fragments).toString("utf8");
            fragments = [];
            onMessage(whole);
          }
        }
      }
    }

    socket.on("connect", () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\n` +
          `Host: ${host}:${port}\r\n` +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${key}\r\n` +
          "Sec-WebSocket-Version: 13\r\n\r\n"
      );
    });

    socket.on("data", (chunk) => {
      if (!upgraded) {
        buffer = Buffer.concat([buffer, chunk]);
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const head = buffer.subarray(0, headerEnd).toString("latin1");
        buffer = buffer.subarray(headerEnd + 4);
        if (!/^HTTP\/1\.1 101/.test(head)) {
          fail(new Error(`WebSocket handshake refused: ${head.split("\r\n")[0] || "no response"}`));
          return;
        }
        const acceptMatch = head.match(/sec-websocket-accept:\s*(\S+)/i);
        if (!acceptMatch || acceptMatch[1] !== expectedAccept) {
          fail(new Error("WebSocket handshake failed: server did not echo the expected Sec-WebSocket-Accept value"));
          return;
        }
        upgraded = true;
        settled = true;
        clearTimeout(timer);
        resolve({
          send: (text) => sendFrame(0x1, text),
          close: () => {
            try { sendFrame(0x8, Buffer.alloc(0)); } catch {}
            try { socket.end(); } catch {}
          },
        });
        if (buffer.length) handleFrames();
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      handleFrames();
    });

    socket.on("error", (error) => {
      if (!settled) fail(error);
      else onClose();
    });
    socket.on("close", () => {
      if (!settled) fail(new Error("WebSocket closed during handshake"));
      else onClose();
    });
  });
}
