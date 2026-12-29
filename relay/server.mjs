// Pi relay: forwards end-to-end encrypted bytes between a desktop Pi and its
// paired phones. It never sees plaintext and never parses what it forwards; it
// only authenticates desktops (a signature over a fresh challenge), routes by
// agent id, and enforces limits. Design: docs/remote-relay.md.
//
//   desktop  wss://relay/agent              text: challenge / hello / ready, then binary
//   phone    wss://relay/client?agent=<id>  binary only (Noise messages)
//
// Desktop ⇄ relay binary frames: [kind: u8][client id: 16 bytes][payload]
//   kind 1 open (relay → desktop), 2 data (both ways),
//   3 close (both ways; from the desktop, payload byte 1 = not a paired device),
//   4 authenticated (desktop → relay: this phone proved itself; stranger limits end)
//
// The device account (docs/remote-relay.md, "Device account"): the relay also keeps
// one signed list of a person's computers and phones, hands it to those computers,
// passes on requests to join, and stops routing for a computer taken off the list.
// It checks each new list, but its checks are a courtesy: the computers verify the
// signature themselves, so a relay that stores a list of its own is not believed.
// Text messages on a desktop's socket after "ready":
//   desktop → relay  account.put / account.join / account.deny / account.delete / account.get
//   relay → desktop  account (the list, join requests, who is online), *.result

import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as verifySignature, webcrypto } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

export const KIND = { open: 1, data: 2, close: 3, auth: 4 };
/** Close codes phones see: 4001 means "this phone is not (or no longer) paired". */
export const CLOSE = { byDesktop: 4000, notPaired: 4001, slowDown: 4008, tooMuchBeforeAuth: 4013 };
/** Close codes desktops see: taken off the account's list; allowed in (reconnect as a member). */
export const AGENT_CLOSE = { removed: 4403, accepted: 4410 };
const MAX_DOC_BYTES = 48 * 1024;
const MAX_JOIN_REQUESTS = 8;
const JOIN_REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const B64_PATTERN = /^[A-Za-z0-9_-]+$/;
const CLIENT_ID_BYTES = 16;
const PROTOCOL = "pi-relay-agent/1";

const SHELL_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".css": "text/css; charset=utf-8",
};

export function agentIdFor(spki) {
  return createHash("sha256").update(spki).digest("base64url").slice(0, 32);
}

function tokensEqual(a, b) {
  const x = createHash("sha256").update(String(a)).digest();
  const y = createHash("sha256").update(String(b)).digest();
  return timingSafeEqual(x, y);
}

/** The account id is a hash of its first key: matches lib/relay/account.ts accountIdFor(). */
export function accountIdFor(firstKeySpki) {
  return createHash("sha256").update("pi-account/1\n").update(Buffer.from(firstKeySpki, "base64url")).digest("base64url").slice(0, 32);
}

function verifyText(spki, text, signature) {
  try {
    const key = createPublicKey({ key: Buffer.from(spki, "base64url"), format: "der", type: "spki" });
    return verifySignature("sha256", Buffer.from(text), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

function isDesktopEntry(entry) {
  return Boolean(entry) && typeof entry === "object"
    && typeof entry.id === "string" && ID_PATTERN.test(entry.id)
    && typeof entry.signKey === "string" && B64_PATTERN.test(entry.signKey) && entry.signKey.length <= 300
    && agentIdFor(Buffer.from(entry.signKey, "base64url")) === entry.id
    && typeof entry.noiseKey === "string" && B64_PATTERN.test(entry.noiseKey) && Buffer.from(entry.noiseKey, "base64url").length === 32
    && typeof entry.name === "string" && entry.name.length > 0 && entry.name.length <= 60;
}

/** The parts of a signed list the relay acts on. Throws on anything else. */
function readDoc(text) {
  if (typeof text !== "string" || Buffer.byteLength(text) > MAX_DOC_BYTES) throw new Error("the device list is too large");
  const doc = JSON.parse(text);
  if (!doc || doc.v !== 1 || typeof doc.account !== "string" || !ID_PATTERN.test(doc.account)) throw new Error("malformed device list");
  if (!Number.isSafeInteger(doc.version) || doc.version < 1) throw new Error("malformed device list");
  if (typeof doc.key !== "string" || !B64_PATTERN.test(doc.key) || doc.key.length > 300) throw new Error("malformed device list");
  if (typeof doc.joinTag !== "string" || doc.joinTag.length > 64) throw new Error("malformed device list");
  if (!Array.isArray(doc.desktops) || doc.desktops.length < 1 || doc.desktops.length > 16 || !doc.desktops.every(isDesktopEntry)) {
    throw new Error("malformed device list");
  }
  if (new Set(doc.desktops.map((desktop) => desktop.id)).size !== doc.desktops.length) throw new Error("malformed device list");
  return doc;
}

function loadData(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const agents = new Map(Object.entries(parsed.agents ?? {}));
    let account = null;
    if (parsed.account?.envelope) {
      const envelope = parsed.account.envelope;
      account = {
        envelope: { doc: envelope.doc, sig: envelope.sig, chain: Array.isArray(envelope.chain) ? envelope.chain : [] },
        doc: readDoc(envelope.doc),
        requests: new Map((parsed.account.requests ?? []).map((entry) => [entry.request.id, entry])),
      };
    }
    return { agents, account };
  } catch {
    return { agents: new Map(), account: null };
  }
}

function saveData(path, agents, account) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({
    version: 1,
    agents: Object.fromEntries(agents),
    ...(account ? { account: { envelope: account.envelope, requests: [...account.requests.values()] } } : {}),
  }, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

/** A fixed-window counter per key: at most `limit` events per `windowMs`. */
function rateLimiter(limit, windowMs) {
  const windows = new Map();
  return (key) => {
    const now = Date.now();
    const entry = windows.get(key);
    if (!entry || now - entry.start >= windowMs) {
      // Prune only expired windows: clearing everything would let one sender who
      // spreads over many keys reset everyone's limit.
      if (windows.size > 10000) for (const [k, w] of windows) if (now - w.start >= windowMs) windows.delete(k);
      windows.set(key, { start: now, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= limit;
  };
}

/**
 * @param {object} options
 * @param {string} [options.adminToken] needed to register a new desktop; without it none can register
 * @param {string} options.dataFile JSON file of registered desktops (agent id → public key)
 * @param {string} [options.shellDir] also serve the phone shell (weaker: the relay then serves trusted code)
 * @param {number} [options.maxClientsPerAgent] authenticated phones per desktop
 * @param {number} [options.maxStrangersPerAgent] phones not yet authenticated; the oldest is dropped for a newcomer
 * @param {number} [options.strangerBytes] what a phone may send before the desktop authenticates it
 * @param {number} [options.maxQueuedBytes] bytes waiting for a desktop before the sending phone is closed
 * @param {number} [options.maxMessageBytes]
 * @param {number} [options.connectionsPerMinute] per remote address
 * @param {number} [options.helloTimeoutMs]
 * @param {number} [options.pingIntervalMs]
 * @param {boolean} [options.trustProxy] take the client address from X-Forwarded-For (behind a TLS proxy)
 * @param {(line: string) => void} [options.log]
 */
export function createRelay(options) {
  const {
    adminToken = "",
    dataFile,
    shellDir = "",
    maxClientsPerAgent = 16,
    maxStrangersPerAgent = 8,
    strangerBytes = 256 * 1024,
    maxQueuedBytes = 16 * 1024 * 1024,
    maxMessageBytes = 70 * 1024,
    connectionsPerMinute = 60,
    helloTimeoutMs = 10_000,
    pingIntervalMs = 30_000,
    trustProxy = false,
    log = () => {},
  } = options;
  const loaded = loadData(dataFile);
  const agents = loaded.agents;
  /** The device account: { envelope, doc, requests: Map<agent id, { request, at }> } or null. */
  let account = loaded.account;
  const save = () => saveData(dataFile, agents, account);
  /** agent id → { socket, clients: Map<hex id, socket> } */
  const online = new Map();
  /** Desktops that proved a key and the join id but are not on the list yet: agent id → socket. */
  const candidates = new Map();
  const allowConnection = rateLimiter(connectionsPerMinute, 60_000);
  const allowAccountMessage = rateLimiter(120, 60_000);

  const addressOf = (request) => {
    // Behind a proxy that appends to X-Forwarded-For, only the last hop is its own.
    const forwarded = trustProxy ? request.headers["x-forwarded-for"]?.split(",").at(-1)?.trim() : "";
    return forwarded || request.socket.remoteAddress || "unknown";
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://relay");
    if (url.pathname === "/healthz") {
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ ok: true, agentsOnline: online.size }));
      return;
    }
    if (shellDir && request.method === "GET") {
      const relative = url.pathname === "/" ? "/__shell/index.html" : url.pathname.endsWith("/") ? `${url.pathname}index.html` : url.pathname;
      const file = normalize(join(shellDir, relative));
      if (file.startsWith(normalize(shellDir) + sep)) {
        try {
          const body = await readFile(file);
          response.writeHead(200, {
            "content-type": SHELL_TYPES[extname(file)] ?? "application/octet-stream",
            "cache-control": "no-cache",
            "x-content-type-options": "nosniff",
            ...(relative.endsWith("/sw.js") ? { "service-worker-allowed": "/" } : {}),
          });
          response.end(body);
          return;
        } catch {
          // fall through to 404
        }
      }
    }
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("not found");
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: maxMessageBytes, perMessageDeflate: false });

  // Without a listener, a protocol error (oversized frame, bad opcode) from any
  // socket is an uncaught exception that takes the whole relay down. ws closes the
  // socket itself (1009, 1002); attach before anything else can run.
  const guarded = (accept) => (ws) => {
    ws.on("error", (error) => log(`socket error: ${error.message}`));
    accept(ws);
  };

  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    const url = new URL(request.url ?? "/", "http://relay");
    const address = addressOf(request);
    if (!allowConnection(address)) {
      socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
      return;
    }
    if (url.pathname === "/agent") {
      wss.handleUpgrade(request, socket, head, guarded((ws) => acceptAgent(ws, address)));
    } else if (url.pathname === "/client") {
      const agentId = url.searchParams.get("agent") ?? "";
      wss.handleUpgrade(request, socket, head, guarded((ws) => acceptClient(ws, agentId, address)));
    } else {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    }
  });

  function frame(kind, clientId, payload) {
    const out = Buffer.alloc(1 + CLIENT_ID_BYTES + (payload?.length ?? 0));
    out[0] = kind;
    clientId.copy(out, 1);
    if (payload) Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(out, 1 + CLIENT_ID_BYTES);
    return out;
  }

  function acceptAgent(ws, address) {
    const nonce = randomBytes(32).toString("base64url");
    let agentId = null;
    const timer = setTimeout(() => ws.close(4408, "hello timeout"), helloTimeoutMs);
    ws.send(JSON.stringify({ t: "challenge", nonce, protocol: PROTOCOL }));

    let helloKey = "";
    let candidate = false;
    ws.on("message", async (data, isBinary) => {
      if (!agentId) {
        if (isBinary) return ws.close(4400, "expected hello");
        clearTimeout(timer);
        try {
          const hello = JSON.parse(String(data));
          const verified = await verifyHello(hello, nonce);
          agentId = verified.agentId;
          candidate = verified.candidate;
          helloKey = hello.key;
        } catch (error) {
          log(`agent refused from ${address}: ${error.message}`);
          return ws.close(4401, String(error.message).slice(0, 100));
        }
        if (candidate) {
          candidates.get(agentId)?.close(4409, "replaced by a newer connection");
          // Past the cap the oldest waiting newcomer makes room.
          if (candidates.size >= MAX_JOIN_REQUESTS) candidates.values().next().value.close(4429, "too many waiting to join");
          candidates.set(agentId, ws);
          ws.send(JSON.stringify({ t: "candidate", agentId }));
          log(`candidate ${agentId} waiting to join`);
          return;
        }
        const previous = online.get(agentId);
        if (previous) previous.socket.close(4409, "replaced by a newer connection");
        const entry = { socket: ws, clients: new Map() };
        online.set(agentId, entry);
        ws.send(JSON.stringify({ t: "ready", agentId, ...accountView(agentId) }));
        log(`agent ${agentId} online`);
        if (isMember(agentId)) broadcastAccount(agentId);
        return;
      }
      if (!isBinary) {
        if (!allowAccountMessage(agentId)) return ws.close(4429, "too many account messages");
        let message;
        try { message = JSON.parse(String(data)); } catch { return; }
        if (candidate ? candidates.get(agentId) !== ws : online.get(agentId)?.socket !== ws) return;
        return handleAccountMessage(ws, agentId, helloKey, candidate, message);
      }
      if (candidate || data.length < 1 + CLIENT_ID_BYTES) return;
      const entry = online.get(agentId);
      if (entry?.socket !== ws) return;
      const kind = data[0];
      const id = data.subarray(1, 1 + CLIENT_ID_BYTES).toString("hex");
      const client = entry.clients.get(id);
      if (!client) return;
      if (kind === KIND.data) client.send(data.subarray(1 + CLIENT_ID_BYTES), { binary: true });
      else if (kind === KIND.auth) client.authenticated = true;
      else if (kind === KIND.close) {
        const notPaired = data[1 + CLIENT_ID_BYTES] === 1;
        client.close(notPaired ? CLOSE.notPaired : CLOSE.byDesktop, notPaired ? "not paired" : "closed by desktop");
      }
    });

    ws.on("close", () => {
      clearTimeout(timer);
      if (agentId && candidates.get(agentId) === ws) candidates.delete(agentId);
      const entry = agentId ? online.get(agentId) : null;
      if (entry?.socket === ws) {
        online.delete(agentId);
        for (const client of entry.clients.values()) client.close(4502, "desktop disconnected");
        log(`agent ${agentId} offline`);
        if (isMember(agentId)) broadcastAccount();
      }
    });
    keepAlive(ws);
  }

  // ---- the device account ----

  const isMember = (agentId) => Boolean(account?.doc.desktops.some((desktop) => desktop.id === agentId));

  function liveRequests() {
    if (!account) return [];
    const cutoff = Date.now() - JOIN_REQUEST_TTL_MS;
    for (const [id, entry] of account.requests) if (entry.at < cutoff) account.requests.delete(id);
    return [...account.requests.values()].map((entry) => entry.request);
  }

  /** What one desktop is told: members get the list, the join requests and who is online. */
  function accountView(agentId) {
    if (!account) return { accountExists: false, account: null };
    if (!isMember(agentId)) return { accountExists: true, account: null };
    return {
      accountExists: true,
      account: {
        envelope: account.envelope,
        requests: liveRequests(),
        online: account.doc.desktops.map((desktop) => desktop.id).filter((id) => online.has(id)),
      },
    };
  }

  function broadcastAccount(except = "") {
    for (const [id, entry] of online) {
      if (id === except || entry.socket.readyState !== 1) continue;
      entry.socket.send(JSON.stringify({ t: "account", ...accountView(id) }));
    }
  }

  function joinIdMatches(joinId) {
    if (!account || typeof joinId !== "string" || joinId.length > 100) return false;
    return tokensEqual(createHash("sha256").update(joinId).digest("base64url"), account.doc.joinTag);
  }

  /** Check a new list as far as the relay can, then store it. Returns an error text or "". */
  function storeEnvelope(sender, envelope) {
    if (!envelope || typeof envelope.doc !== "string" || typeof envelope.sig !== "string") return "malformed device list";
    let doc;
    try { doc = readDoc(envelope.doc); } catch (error) { return String(error.message); }
    const docText = `pi-account-doc/1\n${envelope.doc}`;
    let chain;
    if (!account) {
      // No list here yet: a desktop this relay registered brings one that names it. Either a
      // new account, or the list its computers kept when this relay lost its data.
      if (doc.version === 1 && doc.account !== accountIdFor(doc.key)) return "a new account is named after its own key";
      if (!doc.desktops.some((desktop) => desktop.id === sender)) return "the list must name the desktop that brings it";
      chain = (Array.isArray(envelope.chain) ? envelope.chain : [])
        .filter((link) => link && typeof link.key === "string" && typeof link.sig === "string")
        .slice(0, 64)
        .map((link) => ({ key: link.key, sig: link.sig }));
    } else {
      if (!isMember(sender)) return "only a computer on the list may change it";
      if (doc.account !== account.doc.account) return "this relay already holds another account";
      if (doc.version !== account.doc.version + 1) return "conflict";
      chain = account.envelope.chain;
      if (doc.key !== account.doc.key) {
        const link = envelope.link;
        if (!link || link.key !== doc.key || typeof link.sig !== "string"
          || !verifyText(account.doc.key, `pi-account-rotate/1\n${doc.account}\n${doc.key}`, link.sig)) {
          return "a new account key must be signed by the one before it";
        }
        chain = [...chain, { key: link.key, sig: link.sig }];
      }
    }
    if (!verifyText(doc.key, docText, envelope.sig)) return "the device list is not signed by the account key";

    const before = new Set(account?.doc.desktops.map((desktop) => desktop.id) ?? []);
    const after = new Set(doc.desktops.map((desktop) => desktop.id));
    const requests = account?.requests ?? new Map();
    account = { envelope: { doc: envelope.doc, sig: envelope.sig, chain }, doc, requests };
    // Everything on the list may connect; anything taken off it may not, from now on.
    for (const desktop of doc.desktops) {
      agents.set(desktop.id, desktop.signKey);
      account.requests.delete(desktop.id);
    }
    for (const id of before) {
      if (after.has(id)) continue;
      // A computer that left of its own accord stays a desktop this relay knows, on its own.
      if (id === sender) continue;
      agents.delete(id);
      online.get(id)?.socket.close(AGENT_CLOSE.removed, "removed from the account");
      log(`agent ${id} removed from the account`);
    }
    save();
    for (const id of after) {
      const waiting = candidates.get(id);
      if (!waiting) continue;
      waiting.send(JSON.stringify({ t: "account.accepted" }));
      waiting.close(AGENT_CLOSE.accepted, "allowed in: reconnect");
    }
    log(`account ${doc.account} at version ${doc.version} (${doc.desktops.length} computers)`);
    return "";
  }

  function handleAccountMessage(ws, agentId, helloKey, candidate, message) {
    const reply = (t, fields) => ws.readyState === 1 && ws.send(JSON.stringify({ t, id: message.id, ...fields }));
    if (message?.t === "account.join") {
      // From a newcomer, or from a desktop this relay knows that is not on the list.
      const request = message.request;
      if (!account || isMember(agentId) || !joinIdMatches(message.join)) return reply("account.join.result", { ok: false, error: "not a valid join" });
      if (!isDesktopEntry(request) || request.id !== agentId || request.signKey !== helloKey
        || typeof request.mac !== "string" || !B64_PATTERN.test(request.mac) || request.mac.length > 64) {
        return reply("account.join.result", { ok: false, error: "malformed join request" });
      }
      liveRequests();
      account.requests.delete(agentId);
      if (account.requests.size >= MAX_JOIN_REQUESTS) account.requests.delete(account.requests.keys().next().value);
      account.requests.set(agentId, {
        request: { id: request.id, name: request.name, signKey: request.signKey, noiseKey: request.noiseKey, mac: request.mac },
        at: Date.now(),
      });
      save();
      reply("account.join.result", { ok: true });
      broadcastAccount();
      return;
    }
    if (candidate) return;
    if (message?.t === "account.get") return reply("account", accountView(agentId));
    if (message?.t === "account.put") {
      const error = storeEnvelope(agentId, message.envelope);
      // On a conflict the sender gets the current list back and tries again on top of it.
      reply("account.put.result", error ? { ok: false, error, ...accountView(agentId) } : { ok: true });
      if (!error) broadcastAccount();
      return;
    }
    if (message?.t === "account.deny") {
      if (!isMember(agentId) || typeof message.agent !== "string") return reply("account.deny.result", { ok: false });
      const removed = account.requests.delete(message.agent);
      if (removed) save();
      candidates.get(message.agent)?.close(4403, "join request denied");
      reply("account.deny.result", { ok: removed });
      broadcastAccount();
      return;
    }
    if (message?.t === "account.delete") {
      // Only the last computer on the list can close the account.
      if (!isMember(agentId) || account.doc.desktops.length !== 1) return reply("account.delete.result", { ok: false, error: "only the last computer can close the account" });
      account = null;
      save();
      reply("account.delete.result", { ok: true });
      broadcastAccount();
    }
  }

  async function verifyHello(hello, nonce) {
    if (hello?.t !== "hello" || typeof hello.key !== "string" || typeof hello.sig !== "string") throw new Error("malformed hello");
    const spki = Buffer.from(hello.key, "base64url");
    if (spki.length > 200) throw new Error("malformed key");
    const agentId = agentIdFor(spki);
    let candidate = false;
    if (!agents.has(agentId)) {
      if (adminToken && typeof hello.admin === "string" && tokensEqual(hello.admin, adminToken)) {
        // Registers below, once the signature is checked.
      } else if (joinIdMatches(hello.join)) {
        // Not registered: it may only ask to join, and waits for a computer on the list to allow it.
        candidate = true;
      } else {
        throw new Error("unknown desktop: registration needs the relay admin token");
      }
    } else if (agents.get(agentId) !== hello.key) {
      throw new Error("key mismatch");
    }
    const key = await webcrypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const ok = await webcrypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(hello.sig, "base64url"),
      new TextEncoder().encode(`${PROTOCOL}\n${nonce}`),
    );
    if (!ok) throw new Error("bad signature");
    if (!candidate && !agents.has(agentId)) {
      agents.set(agentId, hello.key);
      save();
      log(`agent ${agentId} registered`);
    }
    return { agentId, candidate };
  }

  function acceptClient(ws, agentId, address) {
    const entry = online.get(agentId);
    if (!entry) return ws.close(4404, "desktop offline");
    const clients = [...entry.clients.values()];
    if (clients.filter((c) => c.authenticated).length >= maxClientsPerAgent) return ws.close(4429, "too many phones");
    // Strangers (not yet authenticated by the desktop) cannot crowd out the owner: past
    // the cap the oldest stranger goes, so a new connection always gets its turn.
    const strangers = clients.filter((c) => !c.authenticated);
    if (strangers.length >= maxStrangersPerAgent) strangers[0].close(4429, "too many unauthenticated phones");
    const clientId = randomBytes(CLIENT_ID_BYTES);
    const key = clientId.toString("hex");
    ws.authenticated = false;
    ws.bytesBeforeAuth = 0;
    entry.clients.set(key, ws);
    entry.socket.send(frame(KIND.open, clientId), { binary: true });
    log(`phone connected to ${agentId} from ${address}`);

    ws.on("message", (data, isBinary) => {
      if (!isBinary) return ws.close(4400, "binary only");
      if (online.get(agentId) !== entry) return ws.close(4502, "desktop disconnected");
      if (!ws.authenticated) {
        ws.bytesBeforeAuth += data.length;
        if (ws.bytesBeforeAuth > strangerBytes) return ws.close(CLOSE.tooMuchBeforeAuth, "too much before authentication");
      }
      // The desktop is not keeping up: drop this phone rather than queue without bound.
      if (entry.socket.bufferedAmount > maxQueuedBytes) return ws.close(CLOSE.slowDown, "desktop busy");
      entry.socket.send(frame(KIND.data, clientId, data), { binary: true });
    });
    ws.on("close", () => {
      if (entry.clients.get(key) === ws) {
        entry.clients.delete(key);
        if (online.get(agentId) === entry) entry.socket.send(frame(KIND.close, clientId), { binary: true });
      }
    });
    keepAlive(ws);
  }

  const sockets = new Set();
  function keepAlive(ws) {
    ws.isAlive = true;
    ws.on("pong", () => { ws.isAlive = true; });
    sockets.add(ws);
    ws.on("close", () => sockets.delete(ws));
  }
  const pinger = setInterval(() => {
    for (const ws of sockets) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, pingIntervalMs);
  pinger.unref();

  return {
    server,
    listen(port, host) {
      return new Promise((resolve) => server.listen(port, host, () => resolve(server.address().port)));
    },
    async close() {
      clearInterval(pinger);
      for (const ws of sockets) ws.terminate();
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const relay = createRelay({
    adminToken: process.env.RELAY_ADMIN_TOKEN ?? "",
    dataFile: process.env.RELAY_DATA_FILE ?? join(process.cwd(), "data", "agents.json"),
    shellDir: process.env.RELAY_SHELL_DIR ?? "",
    trustProxy: process.env.RELAY_TRUST_PROXY === "1",
    log: (line) => console.log(`${new Date().toISOString()} ${line}`),
  });
  const port = await relay.listen(Number(process.env.PORT ?? 8787), process.env.HOST ?? "0.0.0.0");
  console.log(`pi relay listening on ${port}${process.env.RELAY_ADMIN_TOKEN ? "" : " (no RELAY_ADMIN_TOKEN: new desktops cannot register)"}`);
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => relay.close().then(() => process.exit(0)));
}
