import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KeyPair } from "./noise.ts";
import { PhoneTunnel, RelayClosedError, type SocketFactory } from "./phone-client.ts";
import { isServerOnlyPeerPath } from "./peer-forward.ts";

/**
 * How the desktop window of one computer shows another computer of its device
 * account (docs/remote-relay.md, "Computer to computer"). This server opens the
 * same encrypted session a paired phone uses, with this computer's own key, and
 * puts it behind a port on 127.0.0.1: the window loads that port and every
 * request travels through the relay as ciphertext to the other computer, which
 * replays it against its own server.
 *
 * Only this computer can reach the port (loopback, exact Host, same-origin
 * writes), like the Pi server itself.
 */

export interface PeerTarget {
  relayUrl: string;
  agentId: string;
  desktopKey: Uint8Array;
  device: KeyPair;
  name: string;
}

export interface PeerProxyOptions {
  /** Looked up for every connection, so a computer taken off the list stops being reachable. */
  target: () => Promise<PeerTarget | null>;
  /** The port used last time, so the window keeps its origin (and what it stored there). */
  preferredPort?: number;
  socket?: SocketFactory;
  log?: (line: string) => void;
  connectTimeoutMs?: number;
  /** Close the session after this long without a request in flight. */
  idleMs?: number;
  maxRequestBody?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 12_000;
const DEFAULT_IDLE_MS = 5 * 60_000;
const DEFAULT_MAX_BODY = 64 * 1024 * 1024;
// What must not travel on: the connector on the other side rebuilds or refuses these anyway.
const DROP_REQUEST = new Set(["host", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "content-length", "cookie", "te", "trailer"]);
const DROP_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding", "set-cookie", "trailer"]);
export const PEER_DROP_REQUEST_HEADERS: ReadonlySet<string> = DROP_REQUEST;
export const PEER_DROP_RESPONSE_HEADERS: ReadonlySet<string> = DROP_RESPONSE;

export class PeerUnavailableError extends Error {
  /** "removed": not on the list (either way). "offline": the other computer is not connected. */
  readonly reason: "removed" | "offline" | "failed";
  constructor(reason: "removed" | "offline" | "failed", message: string) {
    super(message);
    this.reason = reason;
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** The page a window gets when the other computer cannot be reached; it keeps trying. */
export function unavailablePage(name: string, reason: PeerUnavailableError["reason"]): string {
  const safe = escapeHtml(name);
  const en = reason === "removed"
    ? `${safe} is no longer in this device group.`
    : reason === "offline" ? `${safe} is offline.` : `Could not reach ${safe}.`;
  const zh = reason === "removed"
    ? `${safe} 已不在这个设备组里。`
    : reason === "offline" ? `${safe} 不在线。` : `连接不上 ${safe}。`;
  const retry = reason === "removed" ? "" : "<script>setTimeout(() => location.reload(), 5000);</script>";
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pi Agent</title>
<style>:root{color-scheme:light dark;font:15px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f7f5;color:#222}main{text-align:center;padding:24px;max-width:420px}p{line-height:1.6;margin:8px 0}small{opacity:.65}@media(prefers-color-scheme:dark){body{background:#1c1c1e;color:#eee}}</style></head>
<body><main><p id="m"></p><p><small id="h"></small></p></main>
<script>const zh=navigator.language.startsWith("zh");document.getElementById("m").innerHTML=zh?${JSON.stringify(zh)}:${JSON.stringify(en)};document.getElementById("h").textContent=${reason === "removed" ? "\"\"" : 'zh?"会自动重试。点左上角的 π 可以切换到其他电脑。":"Retrying. Use the π button at the top left to switch to another computer."'};</script>${retry}
</body></html>`;
}

function readPorts(file: string): Record<string, number> {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [id, port] of Object.entries(value)) {
      if (/^[A-Za-z0-9_-]{16,64}$/.test(id) && Number.isInteger(port) && (port as number) > 1023 && (port as number) < 65536) out[id] = port as number;
    }
    return out;
  } catch {
    return {};
  }
}

/** The port a computer's window used last time (relay-peers.json), so its origin stays the same. */
export function rememberedPeerPort(dir: string, agentId: string): number | undefined {
  return readPorts(join(dir, "relay-peers.json"))[agentId];
}

export function rememberPeerPort(dir: string, agentId: string, port: number): void {
  const file = join(dir, "relay-peers.json");
  const ports = readPorts(file);
  if (ports[agentId] === port) return;
  ports[agentId] = port;
  try {
    writeFileSync(file, `${JSON.stringify(ports, null, 2)}\n`, { mode: 0o600 });
  } catch { /* the port is then chosen again next time */ }
}

export class PeerProxy {
  private server: Server | null = null;
  private tunnel: PhoneTunnel | null = null;
  private connecting: Promise<PhoneTunnel> | null = null;
  private active = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private name = "";
  port = 0;
  private readonly options: PeerProxyOptions;

  constructor(options: PeerProxyOptions) {
    this.options = options;
  }

  /** Listen on 127.0.0.1; resolves with the port. */
  async listen(): Promise<number> {
    if (this.server) return this.port;
    const server = createServer((req, res) => {
      void this.handle(req, res).catch((error) => {
        this.options.log?.(`[relay] peer request failed: ${error instanceof Error ? error.message : error}`);
        if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end();
      });
    });
    // Event streams stay open for as long as the window shows a session.
    server.requestTimeout = 0;
    server.headersTimeout = 30_000;
    const bind = (port: number) => new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => { server.off("listening", onListening); reject(error); };
      const onListening = () => { server.off("error", onError); resolve(); };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, "127.0.0.1");
    });
    try {
      await bind(this.options.preferredPort ?? 0);
    } catch (error) {
      if (!this.options.preferredPort) throw error;
      await bind(0);
    }
    this.server = server;
    const address = server.address();
    this.port = typeof address === "object" && address ? address.port : 0;
    return this.port;
  }

  close(): void {
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.tunnel?.close();
    this.tunnel = null;
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = null;
  }

  private allowed(req: IncomingMessage): boolean {
    // The exact authority this server listens on: a page elsewhere cannot aim a name at it (DNS rebinding).
    const host = req.headers.host ?? "";
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return false;
    if (req.headers["x-forwarded-for"] || req.headers.forwarded) return false;
    // Writes and API calls only from the page this port serves, never from another site in a browser.
    const origin = req.headers.origin;
    if (origin && origin !== `http://${host}`) return false;
    if (req.headers["sec-fetch-site"] === "cross-site") return false;
    return true;
  }

  private async session(): Promise<PhoneTunnel> {
    if (this.tunnel?.state === "open") return this.tunnel;
    this.connecting ??= (async () => {
      const target = await this.options.target();
      if (!target) throw new PeerUnavailableError("removed", "not in the device group");
      this.name = target.name;
      const tunnel = new PhoneTunnel(
        { relayUrl: target.relayUrl, agentId: target.agentId, desktopKey: target.desktopKey, device: target.device },
        this.options.socket,
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          tunnel.connect(),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new PeerUnavailableError("failed", "timed out")), this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS); }),
        ]);
      } catch (error) {
        tunnel.close();
        if (error instanceof PeerUnavailableError) throw error;
        const code = error instanceof RelayClosedError ? error.code : 0;
        // 4001: the other computer does not know this one's key. 4404: it is not connected to the relay.
        throw new PeerUnavailableError(code === 4001 ? "removed" : code === 4404 ? "offline" : "failed", error instanceof Error ? error.message : String(error));
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (this.closed) {
        tunnel.close();
        throw new PeerUnavailableError("failed", "closed");
      }
      tunnel.onClose = () => { if (this.tunnel === tunnel) this.tunnel = null; };
      this.tunnel = tunnel;
      return tunnel;
    })().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  private touch(delta: number): void {
    this.active += delta;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.active > 0 || this.closed) return;
    this.idleTimer = setTimeout(() => {
      if (this.active === 0) {
        this.tunnel?.close();
        this.tunnel = null;
      }
    }, this.options.idleMs ?? DEFAULT_IDLE_MS);
    this.idleTimer.unref?.();
  }

  /**
   * One request to the other computer made by this server itself (the sidebar's
   * list of that computer's sessions, the shared model credentials), over the
   * same session the window's port uses. Throws PeerUnavailableError when the
   * other computer cannot be reached. The session counts as busy until the
   * answer's body ends or is cancelled.
   */
  async request(
    head: { method: string; url: string; headers: [string, string][] },
    body?: Uint8Array,
    signal?: AbortSignal,
  ): Promise<{ status: number; headers: [string, string][]; body: ReadableStream<Uint8Array> }> {
    this.touch(1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.touch(-1);
    };
    try {
      let answer;
      try {
        const tunnel = await this.session();
        answer = await tunnel.request(head, body, signal);
      } catch (error) {
        if (error instanceof PeerUnavailableError) throw error;
        throw new PeerUnavailableError("failed", error instanceof Error ? error.message : String(error));
      }
      const reader = answer.body.getReader();
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              release();
              controller.close();
            } else {
              controller.enqueue(value);
            }
          } catch (error) {
            release();
            controller.error(error);
          }
        },
        cancel(reason) {
          release();
          return reader.cancel(reason).catch(() => undefined);
        },
      });
      return { status: answer.head.status, headers: answer.head.headers, body: stream };
    } catch (error) {
      release();
      throw error;
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowed(req)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("Untrusted request");
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();
    const url = req.url ?? "/";
    // What only this computer's server asks of the other one (the shared
    // sign-ins and keys) is not for a page or another program on this port.
    if (isServerOnlyPeerPath(url)) {
      res.writeHead(404, { "content-type": "text/plain", "cache-control": "no-store" });
      res.end("Not found");
      return;
    }
    const headers: [string, string][] = [];
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      if (!DROP_REQUEST.has(req.rawHeaders[i].toLowerCase())) headers.push([req.rawHeaders[i], req.rawHeaders[i + 1]]);
    }
    const limit = this.options.maxRequestBody ?? DEFAULT_MAX_BODY;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > limit) {
        res.writeHead(413, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("Request body too large");
        return;
      }
      chunks.push(chunk as Buffer);
    }
    const body = size > 0 ? new Uint8Array(Buffer.concat(chunks)) : undefined;

    const abort = new AbortController();
    res.on("close", () => { if (!res.writableFinished) abort.abort(); });
    this.touch(1);
    try {
      let answer;
      try {
        const tunnel = await this.session();
        answer = await tunnel.request({ method, url, headers }, body, abort.signal);
      } catch (error) {
        if (abort.signal.aborted) return;
        const reason = error instanceof PeerUnavailableError ? error.reason : "failed";
        const wantsPage = method === "GET" && (req.headers.accept ?? "").includes("text/html");
        if (wantsPage) {
          res.writeHead(503, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
          res.end(unavailablePage(this.name || "The other computer", reason));
        } else {
          res.writeHead(502, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ error: reason === "offline" ? "The other computer is offline." : reason === "removed" ? "The other computer is not in this device group." : "Could not reach the other computer." }));
        }
        return;
      }
      const out: string[] = [];
      for (const [name, value] of answer.head.headers) {
        const lower = name.toLowerCase();
        if (DROP_RESPONSE.has(lower)) continue;
        out.push(name, lower === "location" ? localLocation(value) : value);
      }
      res.writeHead(answer.head.status, out);
      // Event streams must reach the page line by line.
      res.flushHeaders();
      const reader = answer.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.write(value) && !abort.signal.aborted) {
            await new Promise<void>((resolve) => {
              const finish = () => { res.off("drain", finish); res.off("close", finish); resolve(); };
              res.once("drain", finish);
              res.once("close", finish);
            });
          }
          if (abort.signal.aborted) break;
        }
        res.end();
      } catch {
        // The session dropped mid-answer: end the connection so the page notices and retries.
        res.destroy();
      } finally {
        if (abort.signal.aborted) void reader.cancel().catch(() => {});
        else reader.releaseLock();
      }
    } finally {
      this.touch(-1);
    }
  }
}

/** A redirect the other computer wrote against its own address points back at this port. */
function localLocation(value: string): string {
  try {
    const url = new URL(value);
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]") return `${url.pathname}${url.search}${url.hash}`;
  } catch { /* relative already */ }
  return value;
}
