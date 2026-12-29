// The device account end to end: real relay, real connectors, a phone client.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import { createRelay } from "../../relay/server.mjs";

const { RelayConnector } = await import("./connector.ts");
const { PhoneTunnel, pairPhone, parsePairingTicket } = await import("./phone-client.ts");
const { generateKeyPair, base64UrlDecode } = await import("./noise.ts");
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

/** A stand-in for a computer's Pi server: answers with its own name. */
async function startLocal(name) {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(name);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

async function world(t, relayUrl) {
  let relay = null;
  const root = mkdtempSync(join(tmpdir(), "pi-relay-account-"));
  if (!relayUrl) {
    relay = createRelay({ adminToken: ADMIN, dataFile: join(root, "relay-agents.json"), log: process.env.RELAY_TEST_LOG ? (line) => console.error(`[relay] ${line}`) : undefined });
    relayUrl = `ws://127.0.0.1:${await relay.listen(0, "127.0.0.1")}`;
  }
  const closers = [];
  t.after(async () => {
    for (const close of closers) await close();
    await relay?.close();
    rmSync(root, { recursive: true, force: true });
  });

  /** A computer: its own files, identity, connector and local server. */
  async function computer(name, { admin = true, start = true } = {}) {
    const dir = join(root, name);
    const config = { enabled: true, url: relayUrl, entryUrl: "http://localhost:4200", ...(admin ? { adminToken: ADMIN } : {}) };
    store.writeRelayConfig(dir, config);
    const identity = await store.loadOrCreateIdentity(dir);
    const local = await startLocal(name);
    const log = process.env.RELAY_TEST_LOG ? (line) => console.error(`[${name}] ${line}`) : undefined;
    const make = () => new RelayConnector({ dir, config: store.readRelayConfig(dir), identity, localOrigin: () => local.origin, log });
    const me = { name, dir, identity, connector: make(), restart: () => { me.connector.stop(); me.connector = make(); me.connector.start(); } };
    closers.push(() => { me.connector.stop(); local.server.closeAllConnections(); local.server.close(); });
    if (start) {
      me.connector.start();
      if (admin) await until(() => me.connector.status().state === "online", `${name} online`);
    }
    return me;
  }
  return { relay, relayUrl, root, computer };
}

async function pair(env, name = "iPhone") {
  const { url } = env.connector.createPairing();
  const ticket = parsePairingTicket(new URL(url).hash);
  const device = await generateKeyPair();
  await pairPhone({
    ticket, device, name,
    onWaitingForApproval: () => setTimeout(async () => {
      const [pending] = env.connector.pendingPairings();
      await env.connector.approvePairing(pending.id);
    }, 20),
  });
  return device;
}

/** Open a session to one computer and fetch "/" through it: resolves to the computer's name. */
async function reach(relayUrl, env, device) {
  const tunnel = new PhoneTunnel({ relayUrl, agentId: env.connector.agentId, desktopKey: env.identity.noisePublic, device });
  await tunnel.connect();
  try {
    const { body } = await tunnel.request({ method: "GET", url: "/", headers: [] });
    const chunks = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString();
  } finally {
    tunnel.close();
  }
}

async function refused(relayUrl, env, device) {
  const tunnel = new PhoneTunnel({ relayUrl, agentId: env.connector.agentId, desktopKey: env.identity.noisePublic, device });
  let closedWith = null;
  tunnel.onClose = (error) => { closedWith = error.code; };
  try {
    await tunnel.connect();
    await tunnel.request({ method: "GET", url: "/", headers: [] });
    return null;
  } catch (error) {
    return error.code ?? closedWith ?? (await until(() => closedWith, "close code"));
  }
}

/** Join `b` to `a`'s account with a's join token, and allow it on `a`. */
async function joinAccount(a, b, name = b.name) {
  const token = account.parseJoinToken(a.connector.accountSnapshot(true).joinToken);
  b.connector.requestJoin(token, name);
  const request = await until(() => a.connector.accountSnapshot(true).requests[0], "join request on a");
  assert.equal(request.name, name);
  assert.equal(await a.connector.approveJoin(request.id), true);
  await until(() => b.connector.accountSnapshot(true).joined && b.connector.status().state === "online", `${b.name} joined`);
}

test("pair a phone with one computer, and it reaches every computer on the account", async (t) => {
  const { relayUrl, computer } = await world(t);
  const laptop = await computer("Laptop");
  const before = await pair(laptop, "Phone paired before the account");
  await laptop.connector.createDeviceAccount("Laptop");
  let snapshot = laptop.connector.accountSnapshot(true);
  assert.deepEqual([snapshot.supported, snapshot.exists, snapshot.joined], [true, true, true]);
  assert.deepEqual(snapshot.desktops.map((d) => [d.name, d.self, d.online]), [["Laptop", true, true]]);
  assert.match(snapshot.joinToken, /^pij1_/);
  // A phone (the request comes from a paired phone, not this computer's window) never sees the join token.
  assert.equal(laptop.connector.accountSnapshot(false).joinToken, undefined);

  // The second computer was never registered with the relay: the join token alone gets it a hearing.
  const mini = await computer("Mac mini", { admin: false });
  const ownPhone = await (async () => {
    // It pairs a phone of its own first, on another relay account-less life: simulate by writing its device file.
    const device = await generateKeyPair();
    const key = Buffer.from(device.publicKey).toString("base64url");
    store.writeDevices(mini.dir, [{ id: store.deviceIdFor(device.publicKey), name: "Old iPad", publicKey: key, pairedAt: "2026-01-01T00:00:00.000Z" }]);
    return device;
  })();
  assert.equal(await refused(relayUrl, mini, before), 4404, "not reachable before it is on the list");
  await joinAccount(laptop, mini);
  assert.equal(mini.connector.accountSnapshot(true).waiting, undefined);

  // Both computers now list both, and see each other online.
  for (const env of [laptop, mini]) {
    await until(() => env.connector.accountSnapshot(true).desktops.every((d) => d.online) && env.connector.accountSnapshot(true).desktops.length === 2, `${env.name} sees both online`);
    assert.deepEqual(env.connector.accountSnapshot(true).desktops.map((d) => d.name), ["Laptop", "Mac mini"]);
  }
  // The phone paired with the laptop reaches the Mac mini with the same key, and the other way round.
  assert.equal(await reach(relayUrl, laptop, before), "Laptop");
  assert.equal(await reach(relayUrl, mini, before), "Mac mini");
  await until(() => laptop.connector.devices().some((d) => d.name === "Old iPad"), "the Mac mini's own phone on the shared list");
  assert.equal(await reach(relayUrl, laptop, ownPhone), "Laptop");
  assert.equal(await reach(relayUrl, mini, ownPhone), "Mac mini");

  // A phone paired with the Mac mini after it joined is let in by the laptop too.
  const later = await pair(mini, "Android");
  await until(() => laptop.connector.devices().some((d) => d.name === "Android"), "the new phone on the laptop's list");
  assert.equal(await reach(relayUrl, laptop, later), "Laptop");
  assert.deepEqual(laptop.connector.devices().map((d) => d.name).sort(), mini.connector.devices().map((d) => d.name).sort());
  // Three phones, two computers: a handful of list versions, not a runaway of them.
  await new Promise((r) => setTimeout(r, 200));
  const version = account.readAccountState(laptop.dir).version;
  assert.ok(version <= 6, `the list is at version ${version}`);
  assert.equal(account.readAccountState(mini.dir).version, version);
  assert.equal(account.readAccountState(mini.dir).mergeLocal, undefined);
});

test("removing a phone on one computer shuts it out of all of them", async (t) => {
  const { relayUrl, computer } = await world(t);
  const laptop = await computer("Laptop");
  await laptop.connector.createDeviceAccount("Laptop");
  const mini = await computer("Mac mini", { admin: false });
  await joinAccount(laptop, mini);
  const device = await pair(laptop);
  await until(() => mini.connector.devices().length === 1, "phone listed on the Mac mini");

  // A session to the Mac mini is open when the laptop removes the phone.
  const tunnel = new PhoneTunnel({ relayUrl, agentId: mini.connector.agentId, desktopKey: mini.identity.noisePublic, device });
  let closed = null;
  tunnel.onClose = (error) => { closed = error.code; };
  await tunnel.connect();
  await until(() => mini.connector.status().phones === 1, "phone connected to the Mac mini");
  assert.equal(await laptop.connector.revokeDevice(store.deviceIdFor(device.publicKey)), true);
  assert.equal(await until(() => closed, "the open session closing"), 4001);
  assert.equal(await refused(relayUrl, mini, device), 4001);
  assert.equal(await refused(relayUrl, laptop, device), 4001);
  assert.deepEqual(mini.connector.devices(), []);
});

test("removing a computer cuts it off at once and replaces the join token", async (t) => {
  const { relayUrl, computer } = await world(t);
  const laptop = await computer("Laptop");
  await laptop.connector.createDeviceAccount("Laptop");
  const mini = await computer("Mac mini", { admin: false });
  const stolen = await computer("Stolen", { admin: false });
  await joinAccount(laptop, mini);
  await joinAccount(laptop, stolen);
  const device = await pair(laptop);
  await until(() => stolen.connector.devices().length === 1, "phone listed on all");
  const oldToken = laptop.connector.accountSnapshot(true).joinToken;
  assert.equal(oldToken, mini.connector.accountSnapshot(true).joinToken);

  await laptop.connector.removeDesktopFromAccount(stolen.connector.agentId);
  // The removed computer is disconnected, cannot return, and says so.
  await until(() => stolen.connector.status().state === "error", "the removed computer offline");
  await until(() => /no longer on the account/.test(stolen.connector.accountSnapshot(true).error ?? ""), "the removed computer saying so");
  assert.equal(await refused(relayUrl, stolen, device), 4404);
  // The one that stayed followed the key change: same new token on both, and it can still change the list.
  await until(() => mini.connector.accountSnapshot(true).desktops.length === 2, "the Mac mini seeing the removal");
  const newToken = laptop.connector.accountSnapshot(true).joinToken;
  assert.notEqual(newToken, oldToken);
  assert.equal(mini.connector.accountSnapshot(true).joinToken, newToken);
  assert.equal(mini.connector.accountSnapshot(true).error, undefined);
  const later = await pair(mini, "Android");
  await until(() => laptop.connector.devices().length === 2, "a change signed with the new key reaching the laptop");
  assert.equal(await reach(relayUrl, laptop, later), "Laptop");

  // The old join token gets a newcomer nowhere: the relay no longer knows its join id.
  const late = await computer("Late", { admin: false });
  late.connector.requestJoin(account.parseJoinToken(oldToken), "Late");
  await until(() => late.connector.status().state === "error", "the old token being refused");
  assert.deepEqual(laptop.connector.accountSnapshot(true).requests, []);
});

test("leaving takes only this computer off the list; the last one closes the account", async (t) => {
  const { computer } = await world(t);
  const laptop = await computer("Laptop");
  await laptop.connector.createDeviceAccount("Laptop");
  const mini = await computer("Mac mini", { admin: false });
  await joinAccount(laptop, mini);
  await pair(laptop);
  await until(() => mini.connector.devices().length === 1, "phone listed on the Mac mini");

  await mini.connector.leaveAccount();
  assert.equal(mini.connector.accountSnapshot(true).joined, false);
  assert.equal(account.readAccountState(mini.dir), null);
  await until(() => laptop.connector.accountSnapshot(true).desktops.length === 1, "the laptop alone on the list");
  // The computer that left is on its own again: still known to the relay, with the phones it had.
  await until(() => mini.connector.status().state === "online", "the Mac mini back online on its own");
  assert.equal(mini.connector.devices().length, 1);
  assert.deepEqual(mini.connector.accountSnapshot(true).desktops, []);
  await laptop.connector.leaveAccount();
  assert.equal(laptop.connector.accountSnapshot(true).joined, false);
  // The laptop is still a registered desktop and may start a new account.
  await until(() => laptop.connector.accountSnapshot(true).exists === false, "the relay holding no account");
  await laptop.connector.createDeviceAccount("Laptop again");
  assert.equal(laptop.connector.accountSnapshot(true).desktops[0].name, "Laptop again");
});

test("a join request the relay made up is never shown; a denied one tells the newcomer", async (t) => {
  const { relay, relayUrl, computer } = await world(t);
  void relay;
  const laptop = await computer("Laptop");
  await laptop.connector.createDeviceAccount("Laptop");
  const token = account.parseJoinToken(laptop.connector.accountSnapshot(true).joinToken);

  // Someone who knows only what the relay knows (the join id) asks with keys of their own.
  const { WebSocket } = await import("ws");
  const subtle = globalThis.crypto.subtle;
  const pairKeys = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = Buffer.from(await subtle.exportKey("spki", pairKeys.publicKey));
  const id = store.agentIdFor(spki);
  const ws = new WebSocket(`${relayUrl}/agent`);
  const messages = [];
  ws.on("message", (data) => messages.push(JSON.parse(String(data))));
  const { nonce } = await until(() => messages.find((m) => m.t === "challenge"), "challenge");
  const sig = Buffer.from(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pairKeys.privateKey, new TextEncoder().encode(`pi-relay-agent/1\n${nonce}`)));
  const joinId = account.joinKeys(token.joinSecret).joinId;
  ws.send(JSON.stringify({ t: "hello", key: spki.toString("base64url"), sig: sig.toString("base64url"), join: joinId }));
  await until(() => messages.find((m) => m.t === "candidate"), "candidate");
  ws.send(JSON.stringify({ t: "account.join", id: 1, join: joinId, request: {
    id, name: "Mac mini", signKey: spki.toString("base64url"), noiseKey: Buffer.alloc(32, 9).toString("base64url"), mac: Buffer.alloc(32, 1).toString("base64url"),
  } }));
  assert.equal((await until(() => messages.find((m) => m.id === 1), "join result")).ok, true, "the relay cannot tell and passes it on");
  // The laptop can: nothing to allow appears.
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(laptop.connector.accountSnapshot(true).requests, []);
  assert.equal(await laptop.connector.approveJoin(id), false);
  ws.close();

  const mini = await computer("Mac mini", { admin: false });
  mini.connector.requestJoin(token, "Mac mini");
  assert.deepEqual(mini.connector.accountSnapshot(true).waiting?.name, "Mac mini");
  const request = await until(() => laptop.connector.accountSnapshot(true).requests[0], "the real request");
  await laptop.connector.denyJoin(request.id);
  await until(() => /denied/.test(mini.connector.accountSnapshot(true).error ?? ""), "the newcomer hearing it was denied");
  assert.equal(mini.connector.accountSnapshot(true).waiting, undefined);
  assert.equal(account.readPendingJoin(mini.dir), null);
});

/**
 * A relay under someone else's control: it accepts any desktop and tells it
 * whatever `view` returns. What it cannot do is sign with the account key.
 */
async function lyingRelay(t, view) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  t.after(() => new Promise((resolve) => { for (const c of wss.clients) c.terminate(); wss.close(resolve); }));
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ t: "challenge", nonce: "n", protocol: "pi-relay-agent/1" }));
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      const message = JSON.parse(String(data));
      if (message.t === "hello") ws.send(JSON.stringify({ t: "ready", agentId: store.agentIdFor(Buffer.from(message.key, "base64url")), ...view() }));
      else if (message.id) ws.send(JSON.stringify({ t: `${message.t}.result`, id: message.id, ok: true }));
    });
  });
  await new Promise((r) => wss.on("listening", r));
  return `ws://127.0.0.1:${wss.address().port}`;
}

test("a relay that serves a list of its own making is not believed", async (t) => {
  // The real account, on a real relay.
  const real = await world(t);
  const laptop = await real.computer("Laptop");
  const device = await pair(laptop);
  await laptop.connector.createDeviceAccount("Laptop");
  const trusted = account.readAccountState(laptop.dir);
  laptop.connector.stop();

  // The attacker's phone, on a list signed by the attacker's own account key that names the laptop.
  const attacker = await generateKeyPair();
  const attackerPhone = { id: store.deviceIdFor(attacker.publicKey), name: "Attacker", publicKey: Buffer.from(attacker.publicKey).toString("base64url"), pairedAt: "2026-12-28T00:00:00.000Z" };
  const self = account.parseDoc(trusted.envelope.doc).desktops[0];
  const forged = account.createAccount({ self, devices: [attackerPhone] });
  // The same forgery claiming the real account's id (the signature then no longer matches the text).
  const claimed = { ...forged.envelope, doc: JSON.stringify({ ...forged.doc, account: trusted.account, version: 99 }) };
  // A real, older list replayed: the one before a phone was removed.
  await (async () => {
    laptop.restart();
    await until(() => laptop.connector.status().state === "online", "laptop online again");
    await laptop.connector.revokeDevice(store.deviceIdFor(device.publicKey));
    laptop.connector.stop();
  })();
  assert.deepEqual(store.readDevices(laptop.dir), []);

  for (const [what, envelope, pattern] of [
    ["another account", forged.envelope, /another account/],
    ["a forged list under the real account id", claimed, /account key|not signed/],
    ["an older list replayed", trusted.envelope, /older device list/],
  ]) {
    const url = await lyingRelay(t, () => ({ accountExists: true, account: { envelope, requests: [], online: [] } }));
    store.writeRelayConfig(laptop.dir, { enabled: true, url, entryUrl: "http://localhost:4200" });
    laptop.restart();
    await until(() => laptop.connector.status().state === "online", `online at the lying relay (${what})`);
    assert.match(laptop.connector.accountSnapshot(true).error, pattern, what);
    assert.deepEqual(store.readDevices(laptop.dir), [], `${what}: no phone was let in`);
    assert.equal(account.readAccountState(laptop.dir).version, 2, `${what}: the trusted list is unchanged`);
    laptop.connector.stop();
  }
});

test("a newcomer is not fooled by a relay that answers its join with another account", async (t) => {
  const real = await world(t);
  const laptop = await real.computer("Laptop");
  await laptop.connector.createDeviceAccount("Laptop");
  const token = account.parseJoinToken(laptop.connector.accountSnapshot(true).joinToken);

  // The newcomer's keys are known to the attacker's relay (they are public); it builds a
  // list of its own that names the newcomer and seals secrets to it.
  const dir = mkdtempSync(join(tmpdir(), "pi-relay-newcomer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const identity = await store.loadOrCreateIdentity(dir);
  const self = {
    id: store.agentIdFor(identity.signingPublicSpki),
    name: "Mac mini",
    signKey: Buffer.from(identity.signingPublicSpki).toString("base64url"),
    noiseKey: Buffer.from(identity.noisePublic).toString("base64url"),
  };
  const attacker = await generateKeyPair();
  const forged = account.createAccount({ self, devices: [{ id: store.deviceIdFor(attacker.publicKey), name: "Attacker", publicKey: Buffer.from(attacker.publicKey).toString("base64url"), pairedAt: "2026-12-28T00:00:00.000Z" }] });
  const claimed = { ...forged.envelope, doc: JSON.stringify({ ...forged.doc, account: token.account }) };

  for (const envelope of [forged.envelope, claimed]) {
    const url = await lyingRelay(t, () => ({ accountExists: true, account: { envelope, requests: [], online: [] } }));
    const config = { enabled: true, url, entryUrl: "http://localhost:4200" };
    const connector = new RelayConnector({ dir, config, identity, localOrigin: () => "http://127.0.0.1:1" });
    connector.requestJoin(token, "Mac mini");
    connector.start();
    await until(() => connector.status().state === "online", "online at the lying relay");
    const snapshot = connector.accountSnapshot(true);
    connector.stop();
    assert.equal(snapshot.joined, false);
    assert.match(snapshot.error, /another account|not vouched for|account key/);
    assert.deepEqual(store.readDevices(dir), []);
    assert.equal(account.readAccountState(dir), null);
  }
  void base64UrlDecode;
});

test("a relay that lost its data gets the list back from the first computer to reconnect", async (t) => {
  const first = await world(t);
  const laptop = await first.computer("Laptop");
  const device = await pair(laptop);
  await laptop.connector.createDeviceAccount("Laptop");
  laptop.connector.stop();

  // A fresh relay: it knows nobody. The admin token registers the laptop again.
  const fresh = createRelay({ adminToken: ADMIN, dataFile: join(first.root, "fresh.json") });
  const url = `ws://127.0.0.1:${await fresh.listen(0, "127.0.0.1")}`;
  t.after(() => fresh.close());
  store.writeRelayConfig(laptop.dir, { enabled: true, url, entryUrl: "http://localhost:4200", adminToken: ADMIN });
  laptop.restart();
  await until(() => laptop.connector.status().state === "online", "laptop online at the fresh relay");
  await until(() => {
    const snapshot = laptop.connector.accountSnapshot(true);
    return snapshot.joined && !snapshot.error && snapshot.desktops[0]?.online;
  }, "the account restored");
  assert.equal(await reach(url, laptop, device), "Laptop");
  // The restored account works: a second computer can join it.
  const world2 = await world(t, url);
  const mini = await world2.computer("Mac mini", { admin: false });
  await joinAccount(laptop, mini);
  assert.equal(await reach(url, mini, device), "Mac mini");
});
