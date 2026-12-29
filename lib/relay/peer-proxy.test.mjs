// One computer of a device account showing another: real relay, real connectors, the local proxy.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRelay } from "../../relay/server.mjs";

const { RelayConnector } = await import("./connector.ts");
const { PeerProxy, rememberPeerPort, rememberedPeerPort, unavailablePage } = await import("./peer-proxy.ts");
const store = await import("./store.ts");
const account = await import("./account.ts");

const ADMIN = "relay-admin";

async function until(check, what = "condition") {
  for (let i = 0; i < 250; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** A stand-in for a computer's Pi server: says who it is and what it was sent. */
async function startLocal(name) {
  const streams = new Set();
  const server = createServer(async (req, res) => {
    if (req.url === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write("data: first\n\n");
      streams.add(res);
      res.on("close", () => streams.delete(res));
      return;
    }
    if (req.url === "/moved") {
      res.writeHead(307, { location: `http://127.0.0.1:${server.address().port}/here?x=1` });
      return res.end();
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    res.writeHead(200, { "content-type": "application/json", "set-cookie": "a=b" });
    res.end(JSON.stringify({ name, method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, streams, origin: `http://127.0.0.1:${server.address().port}` };
}

async function world(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-relay-peer-"));
  const relay = createRelay({ adminToken: ADMIN, dataFile: join(root, "relay-agents.json") });
  const relayUrl = `ws://127.0.0.1:${await relay.listen(0, "127.0.0.1")}`;
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await relay.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  async function computer(name, { admin = true } = {}) {
    const dir = join(root, name);
    store.writeRelayConfig(dir, { enabled: true, url: relayUrl, entryUrl: "http://localhost:4200", ...(admin ? { adminToken: ADMIN } : {}) });
    const identity = await store.loadOrCreateIdentity(dir);
    const local = await startLocal(name);
    const me = { name, dir, identity, local, connector: new RelayConnector({ dir, config: store.readRelayConfig(dir), identity, localOrigin: () => local.origin }) };
    closers.push(() => { me.connector.stop(); local.server.closeAllConnections(); local.server.close(); });
    me.connector.start();
    if (admin) await until(() => me.connector.status().state === "online", `${name} online`);
    return me;
  }
  /** The proxy `from` opens to show `to`. */
  async function open(from, to, options = {}) {
    const proxy = new PeerProxy({ target: () => from.connector.peerTarget(to.connector.agentId), connectTimeoutMs: 3000, ...options });
    await proxy.listen();
    closers.push(() => proxy.close());
    return proxy;
  }
  return { relayUrl, root, computer, open };
}

async function group(t) {
  const env = await world(t);
  const laptop = await env.computer("Laptop");
  await laptop.connector.createDeviceAccount("Laptop");
  const mini = await env.computer("Mac mini", { admin: false });
  const token = account.parseJoinToken(laptop.connector.accountSnapshot(true).joinToken);
  mini.connector.requestJoin(token, "Mac mini");
  const request = await until(() => laptop.connector.accountSnapshot(true).requests[0], "join request");
  await laptop.connector.approveJoin(request.id);
  await until(() => mini.connector.accountSnapshot(true).joined && mini.connector.status().state === "online", "Mac mini joined");
  await until(() => laptop.connector.accountSnapshot(true).desktops.every((d) => d.online), "both online");
  return { ...env, laptop, mini };
}

/** A raw request, so the test controls Host and Origin (fetch does not allow that). */
function raw(port, { method = "GET", path = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("a computer shows another computer of its account through a local port", async (t) => {
  const { laptop, mini, open } = await group(t);
  const proxy = await open(laptop, mini);
  const base = `http://127.0.0.1:${proxy.port}`;

  const seen = await (await fetch(`${base}/api/sessions?x=1`, { headers: { cookie: "session=secret", "x-pi-relay-mark": "forged" } })).json();
  assert.equal(seen.name, "Mac mini");
  assert.equal(seen.url, "/api/sessions?x=1");
  // The Mac mini's server sees a relay request from a known device, not one made on the Mac mini.
  assert.match(seen.headers["x-pi-relay-device"], /^[A-Za-z0-9_-]{8,64}$/);
  assert.notEqual(seen.headers["x-pi-relay-mark"], "forged");
  assert.ok(seen.headers["x-pi-relay-mark"]);
  assert.equal(seen.headers.cookie, undefined);
  // The laptop is not counted as a phone on the Mac mini.
  assert.equal(mini.connector.status().phones, 0);
  // It is named as the computer it is, whatever the page on this port claims.
  assert.equal(seen.headers["x-pi-relay-peer"], laptop.connector.agentId);
  const claimed = await (await fetch(`${base}/api/sessions`, { headers: { "x-pi-relay-peer": "SomeOtherComputer0123" } })).json();
  assert.equal(claimed.headers["x-pi-relay-peer"], laptop.connector.agentId);

  // The other computer's sign-ins and keys are for this computer's server, not for a page on this port.
  for (const path of ["/api/models/shared", "/api/models/shared/store?x=1", "/api//models/%73hared"]) {
    const refused = await fetch(`${base}${path}`);
    assert.equal(refused.status, 404, path);
    assert.equal(await refused.text(), "Not found");
  }
  const asked = await proxy.request({ method: "GET", url: "/api/models/shared", headers: [["accept", "application/json"]] });
  assert.equal(asked.status, 200);
  const answer = JSON.parse(Buffer.from(await new Response(asked.body).arrayBuffer()).toString());
  assert.equal(answer.name, "Mac mini");
  assert.equal(answer.url, "/api/models/shared");
  assert.equal(answer.headers["x-pi-relay-peer"], laptop.connector.agentId);

  const posted = await fetch(`${base}/api/agent/1`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "x".repeat(200_000) }) });
  assert.equal(posted.headers.get("set-cookie"), null);
  const echoed = await posted.json();
  assert.equal(echoed.method, "POST");
  assert.equal(JSON.parse(echoed.body).text.length, 200_000);

  // A redirect the Mac mini wrote against its own address stays on this port.
  const moved = await fetch(`${base}/moved`, { redirect: "manual" });
  assert.equal(moved.status, 307);
  assert.equal(moved.headers.get("location"), "/here?x=1");

  // An event stream arrives as it is written, and closing it here closes it on the Mac mini.
  const abort = new AbortController();
  const events = await fetch(`${base}/events`, { signal: abort.signal });
  const reader = events.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "data: first\n\n");
  const [stream] = mini.local.streams;
  stream.write("data: second\n\n");
  assert.equal(Buffer.from((await reader.read()).value).toString(), "data: second\n\n");
  abort.abort();
  await until(() => mini.local.streams.size === 0, "the stream closing on the Mac mini");

  // And the other way round, with the Mac mini's own key.
  const back = await open(mini, laptop);
  assert.equal((await (await fetch(`http://127.0.0.1:${back.port}/`)).json()).name, "Laptop");
});

test("the local port answers only its own page on this computer", async (t) => {
  const { laptop, mini, open } = await group(t);
  const proxy = await open(laptop, mini);
  const host = `127.0.0.1:${proxy.port}`;
  assert.equal((await raw(proxy.port, { headers: { host } })).status, 200);
  assert.equal((await raw(proxy.port, { headers: { host: `localhost:${proxy.port}` } })).status, 200);
  // A name pointed at 127.0.0.1 (DNS rebinding), another port's page, another site, a forwarding proxy.
  assert.equal((await raw(proxy.port, { headers: { host: `evil.example:${proxy.port}` } })).status, 403);
  assert.equal((await raw(proxy.port, { headers: { host: "127.0.0.1" } })).status, 403);
  assert.equal((await raw(proxy.port, { method: "POST", headers: { host, origin: "http://127.0.0.1:3000" }, body: "{}" })).status, 403);
  assert.equal((await raw(proxy.port, { method: "POST", headers: { host, origin: `http://${host}` }, body: "{}" })).status, 200);
  assert.equal((await raw(proxy.port, { headers: { host, "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await raw(proxy.port, { headers: { host, "x-forwarded-for": "10.0.0.9" } })).status, 403);
});

test("a computer that is offline or off the list cannot be shown", async (t) => {
  const { laptop, mini, computer, open } = await group(t);
  const proxy = await open(laptop, mini);
  const base = `http://127.0.0.1:${proxy.port}`;
  assert.equal((await fetch(base)).status, 200);

  // A stranger that knows the Mac mini's id and key, but is not on the list.
  const stranger = await computer("Stranger");
  const forged = await open(stranger, mini, {
    target: async () => ({ ...(await laptop.connector.peerTarget(mini.connector.agentId)), device: await strangerKey(stranger) }),
  });
  const refused = await fetch(`http://127.0.0.1:${forged.port}/api/x`);
  assert.equal(refused.status, 502);
  assert.match((await refused.json()).error, /not in this device group/);

  // Offline: the page says so and keeps trying; an API call fails plainly.
  mini.connector.stop();
  await until(() => !laptop.connector.accountSnapshot(true).desktops.find((d) => d.name === "Mac mini").online, "Mac mini seen offline");
  const page = await fetch(base, { headers: { accept: "text/html" } });
  assert.equal(page.status, 503);
  const html = await page.text();
  assert.match(html, /Mac mini is offline/);
  assert.match(html, /location\.reload/);
  assert.equal((await fetch(`${base}/api/x`)).status, 502);

  // Back online, the same port works again without anything being reopened.
  mini.connector.start();
  await until(() => mini.connector.status().state === "online", "Mac mini back");
  assert.equal((await (await fetch(base)).json()).name, "Mac mini");
});

async function strangerKey(stranger) {
  const { keyPairFromPrivate } = await import("./noise.ts");
  return keyPairFromPrivate(stranger.identity.noisePrivate);
}

test("removing a computer ends what it was showing and what was shown of it", async (t) => {
  const { laptop, mini, open } = await group(t);
  const toMini = await open(laptop, mini);
  const toLaptop = await open(mini, laptop);
  const events = await fetch(`http://127.0.0.1:${toLaptop.port}/events`);
  const reader = events.body.getReader();
  await reader.read();

  await laptop.connector.removeDesktopFromAccount(mini.connector.agentId);
  // The Mac mini's open stream from the laptop ends.
  await assert.rejects(async () => { for (;;) { const { done } = await reader.read(); if (done) throw new Error("ended"); } });
  // The laptop no longer has it on the list, and the Mac mini's key is refused by the laptop.
  const gone = await fetch(`http://127.0.0.1:${toMini.port}/`, { headers: { accept: "text/html" } });
  assert.equal(gone.status, 503);
  assert.match(await gone.text(), /no longer in this device group/);
  await until(async () => (await fetch(`http://127.0.0.1:${toLaptop.port}/api/x`)).status === 502, "the Mac mini shut out");
});

test("the port a computer was shown on is remembered", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-relay-ports-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = "a".repeat(22);
  assert.equal(rememberedPeerPort(dir, id), undefined);
  rememberPeerPort(dir, id, 41234);
  rememberPeerPort(dir, "b".repeat(22), 41235);
  assert.equal(rememberedPeerPort(dir, id), 41234);
  assert.equal(rememberedPeerPort(dir, "b".repeat(22)), 41235);
});

test("the unavailable page cannot be made to run a computer's name", () => {
  const html = unavailablePage('<img src=x onerror="alert(1)"></script>', "offline");
  assert.ok(!html.includes("<img"));
  assert.ok(!html.includes('onerror="'));
});
