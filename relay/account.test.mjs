// The relay's side of the device account, driven with lists made by the desktop
// module (lib/relay/account.ts): the two implementations have to agree.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { changeAccount, createAccount, joinKeys, makeJoinRequest, removeDesktop } from "../lib/relay/account.ts";
import { deviceIdFor } from "../lib/relay/store.ts";
import { AGENT_CLOSE, accountIdFor, agentIdFor, createRelay } from "./server.mjs";

const subtle = globalThis.crypto.subtle;
const ADMIN = "admin-token-for-tests";

async function startRelay(dir = mkdtempSync(join(tmpdir(), "pi-relay-account-"))) {
  const relay = createRelay({ adminToken: ADMIN, dataFile: join(dir, "agents.json") });
  const port = await relay.listen(0, "127.0.0.1");
  return { relay, dir, url: `ws://127.0.0.1:${port}` };
}

/** A desktop: the key the relay knows it by, its Noise key, and its entry for the list. */
async function desktop(name) {
  const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = Buffer.from(await subtle.exportKey("spki", pair.publicKey));
  const noise = generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x;
  const id = agentIdFor(spki);
  return { pair, spki, id, entry: { id, name, signKey: spki.toString("base64url"), noiseKey: noise } };
}

function phone(name) {
  const key = randomBytes(32);
  return { id: deviceIdFor(key), name, publicKey: key.toString("base64url"), pairedAt: "2026-12-28T00:00:00.000Z" };
}

/**
 * Connect and answer the challenge. Text messages queue up: `next(t)` takes the first
 * unsolicited one of a type, `until(test)` skips to the first that passes, and
 * `ask` sends a request and takes the reply that carries its id.
 */
async function connect(url, who, hello = {}) {
  const ws = new WebSocket(`${url}/agent`);
  const queue = [];
  const waiters = [];
  let closed = null;
  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    const message = JSON.parse(String(data));
    const index = waiters.findIndex((w) => w.test(message));
    if (index >= 0) waiters.splice(index, 1)[0].resolve(message);
    else queue.push(message);
  });
  ws.on("close", (code, reason) => {
    closed = { closed: code, reason: String(reason) };
    for (const w of waiters.splice(0)) w.resolve(closed);
  });
  const until = (test) => {
    const index = queue.findIndex(test);
    if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
    if (closed) return Promise.resolve(closed);
    return new Promise((resolve) => waiters.push({ test, resolve }));
  };
  const next = (t) => until((m) => m.t === t && m.id === undefined);
  const { nonce } = await next("challenge");
  const sig = Buffer.from(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, who.pair.privateKey, new TextEncoder().encode(`pi-relay-agent/1\n${nonce}`)));
  ws.send(JSON.stringify({ t: "hello", key: who.spki.toString("base64url"), sig: sig.toString("base64url"), ...hello }));
  let id = 0;
  const ask = async (t, fields) => {
    const mine = ++id;
    ws.send(JSON.stringify({ t, id: mine, ...fields }));
    const { id: _, ...reply } = await until((m) => m.id === mine);
    return reply;
  };
  const closedEvent = new Promise((resolve) => ws.once("close", (code, reason) => resolve({ closed: code, reason: String(reason) })));
  return { ws, next, until, ask, closedEvent, drain: () => queue.splice(0) };
}

/** A relay with an account of one desktop, connected. */
async function withAccount(t) {
  const { relay, url, dir } = await startRelay();
  t.after(() => relay.close());
  const a = await desktop("Laptop");
  const first = createAccount({ self: a.entry, devices: [phone("iPhone")] });
  const socket = await connect(url, a, { admin: ADMIN });
  const ready = await socket.next("ready");
  assert.deepEqual({ accountExists: ready.accountExists, account: ready.account }, { accountExists: false, account: null });
  assert.deepEqual(await socket.ask("account.put", { envelope: first.envelope }), { t: "account.put.result", ok: true });
  return { relay, url, dir, a, first, socket };
}

test("the two implementations name an account the same way", () => {
  const a = createAccount({ self: { id: agentIdFor(Buffer.alloc(91, 1)), name: "x", signKey: Buffer.alloc(91, 1).toString("base64url"), noiseKey: Buffer.alloc(32, 2).toString("base64url") }, devices: [] });
  assert.equal(accountIdFor(a.doc.key), a.doc.account);
});

test("a registered desktop creates the account; the relay stores it and tells members", async (t) => {
  const { url, dir, a, first, socket } = await withAccount(t);
  const view = await socket.ask("account.get");
  assert.equal(view.accountExists, true);
  assert.deepEqual(view.account.envelope, first.envelope);
  assert.deepEqual(view.account.online, [a.id]);
  assert.deepEqual(view.account.requests, []);
  // Stored, and nothing the relay holds lets it open the secrets.
  const stored = JSON.parse(readFileSync(join(dir, "agents.json"), "utf8"));
  assert.equal(stored.account.envelope.doc, first.envelope.doc);
  assert.ok(!JSON.stringify(stored).includes(first.secrets.joinSecret));

  // Another desktop the relay knows is not a member: it learns only that an account exists.
  const b = await desktop("Other");
  const other = await connect(url, b, { admin: ADMIN });
  const ready = await other.next("ready");
  assert.deepEqual({ accountExists: ready.accountExists, account: ready.account }, { accountExists: true, account: null });
  // ... and cannot change the list, even with a properly signed one of its own.
  const own = createAccount({ self: b.entry, devices: [phone("Attacker")] });
  const refused = await other.ask("account.put", { envelope: own.envelope });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /only a computer on the list/);
  assert.equal(refused.account, null);
});

test("the relay refuses lists that are unsigned, out of turn, or for another account", async (t) => {
  const { a, first, socket } = await withAccount(t);
  const next = changeAccount({ doc: first.doc, chain: [], secrets: first.secrets, by: a.id, change: { addDevices: [phone("iPad")] } });

  const tampered = JSON.parse(next.envelope.doc);
  tampered.devices.push(phone("Attacker"));
  assert.match((await socket.ask("account.put", { envelope: { ...next.envelope, doc: JSON.stringify(tampered) } })).error, /not signed/);

  // Two versions ahead: someone else's change is missing. The sender gets the current list back.
  const skipped = changeAccount({ doc: next.doc, chain: [], secrets: first.secrets, by: a.id, change: { addDevices: [phone("Watch")] } });
  const conflict = await socket.ask("account.put", { envelope: skipped.envelope });
  assert.equal(conflict.error, "conflict");
  assert.deepEqual(conflict.account.envelope, first.envelope);

  const other = createAccount({ self: a.entry, devices: [] });
  const second = changeAccount({ doc: other.doc, chain: [], secrets: other.secrets, by: a.id, change: { addDevices: [phone("x")] } });
  assert.match((await socket.ask("account.put", { envelope: second.envelope })).error, /another account/);

  assert.equal((await socket.ask("account.put", { envelope: next.envelope })).ok, true);
  assert.equal((await socket.ask("account.put", { envelope: next.envelope })).error, "conflict");
});

test("a newcomer with the join id asks to join, a member allows it, and it reconnects as a member", async (t) => {
  const { url, a, first, socket } = await withAccount(t);
  const b = await desktop("Mac mini");
  const { joinId } = joinKeys(first.secrets.joinSecret);

  // Without the join id (or with a wrong one) an unknown desktop gets nowhere.
  assert.equal((await (await connect(url, b)).closedEvent).closed, 4401);
  assert.equal((await (await connect(url, b, { join: "guess" })).closedEvent).closed, 4401);

  const newcomer = await connect(url, b, { join: joinId });
  assert.deepEqual(await newcomer.next("candidate"), { t: "candidate", agentId: b.id });
  // A candidate can do nothing but ask.
  newcomer.ws.send(JSON.stringify({ t: "account.get", id: 99 }));
  const request = makeJoinRequest(first.doc.account, first.secrets.joinSecret, b.entry);
  // A request naming another desktop's keys is refused: the relay ties it to the key that connected.
  const c = await desktop("Mallory");
  assert.equal((await newcomer.ask("account.join", { join: joinId, request: makeJoinRequest(first.doc.account, first.secrets.joinSecret, c.entry) })).ok, false);
  assert.equal((await newcomer.ask("account.join", { join: "guess", request })).ok, false);
  assert.equal((await newcomer.ask("account.join", { join: joinId, request })).ok, true);
  assert.deepEqual(newcomer.drain(), [], "the candidate was told nothing else");

  // The member hears about it, with the MAC it will check itself.
  const told = await socket.until((m) => m.t === "account" && m.account.requests.length > 0);
  assert.deepEqual(told.account.requests, [request]);

  const joined = changeAccount({ doc: first.doc, chain: [], secrets: first.secrets, by: a.id, change: { addDesktop: b.entry } });
  assert.equal((await socket.ask("account.put", { envelope: joined.envelope })).ok, true);
  assert.deepEqual(await newcomer.next("account.accepted"), { t: "account.accepted" });
  assert.equal((await newcomer.closedEvent).closed, AGENT_CLOSE.accepted);

  // Now on the list: it connects like any desktop, without the admin token, and gets the list.
  const member = await connect(url, b);
  const ready = await member.next("ready");
  assert.deepEqual(ready.account.envelope, joined.envelope);
  assert.deepEqual(ready.account.requests, []);
  assert.deepEqual(ready.account.online.sort(), [a.id, b.id].sort());
  // The first member is told the newcomer came online.
  await socket.until((m) => m.t === "account" && m.account.online.includes(b.id));
});

test("a denied request is dropped; requests are capped", async (t) => {
  const { url, first, socket } = await withAccount(t);
  const { joinId } = joinKeys(first.secrets.joinSecret);
  const b = await desktop("Mac mini");
  const newcomer = await connect(url, b, { join: joinId });
  await newcomer.next("candidate");
  await newcomer.ask("account.join", { join: joinId, request: makeJoinRequest(first.doc.account, first.secrets.joinSecret, b.entry) });
  assert.equal((await socket.until((m) => m.t === "account" && m.account.requests.length > 0)).account.requests.length, 1);
  assert.equal((await socket.ask("account.deny", { agent: b.id })).ok, true);
  assert.equal((await newcomer.closedEvent).closed, 4403);
  assert.deepEqual((await socket.ask("account.get")).account.requests, []);

  for (let i = 0; i < 10; i++) {
    const d = await desktop(`Extra ${i}`);
    const extra = await connect(url, d, { join: joinId });
    await extra.next("candidate");
    await extra.ask("account.join", { join: joinId, request: makeJoinRequest(first.doc.account, first.secrets.joinSecret, d.entry) });
  }
  assert.equal((await socket.ask("account.get")).account.requests.length, 8);
});

test("a computer taken off the list is disconnected at once and cannot come back", async (t) => {
  const { url, a, first, socket } = await withAccount(t);
  const b = await desktop("Stolen");
  const two = changeAccount({ doc: first.doc, chain: [], secrets: first.secrets, by: a.id, change: { addDesktop: b.entry } });
  assert.equal((await socket.ask("account.put", { envelope: two.envelope })).ok, true);
  const member = await connect(url, b);
  await member.next("ready");
  // A phone connected to it is dropped with it.
  const phoneSocket = new WebSocket(`${url}/client?agent=${b.id}`);
  await new Promise((resolve) => phoneSocket.once("open", resolve));
  const phoneClosed = new Promise((resolve) => phoneSocket.once("close", (code) => resolve(code)));

  const after = removeDesktop({ doc: two.doc, chain: [], secrets: first.secrets, by: a.id, remove: b.id });
  // The key change has to come with its link, signed by the old key.
  const { link: _, ...withoutLink } = { ...after.envelope, link: after.envelope.chain.at(-1) };
  assert.match((await socket.ask("account.put", { envelope: withoutLink })).error, /signed by the one before/);
  assert.equal((await socket.ask("account.put", { envelope: { ...after.envelope, link: after.envelope.chain.at(-1) } })).ok, true);

  assert.equal((await member.closedEvent).closed, AGENT_CLOSE.removed);
  assert.equal(await phoneClosed, 4502);
  // Unknown again: no admin token, and the old join id no longer matches the list.
  assert.equal((await (await connect(url, b)).closedEvent).closed, 4401);
  assert.equal((await (await connect(url, b, { join: joinKeys(first.secrets.joinSecret).joinId })).closedEvent).closed, 4401);
  // The relay hands out the chain so the others can follow the key change.
  assert.deepEqual((await socket.ask("account.get")).account.envelope, after.envelope);
});

test("the account survives a relay restart; only the last computer can close it", async (t) => {
  const { relay, dir, a, first } = await withAccount(t);
  await relay.close();
  const restarted = await startRelay(dir);
  t.after(() => restarted.relay.close());
  const socket = await connect(restarted.url, a);
  const ready = await socket.next("ready");
  assert.deepEqual(ready.account.envelope, first.envelope);

  const b = await desktop("Mac mini");
  const two = changeAccount({ doc: first.doc, chain: [], secrets: first.secrets, by: a.id, change: { addDesktop: b.entry } });
  await socket.ask("account.put", { envelope: two.envelope });
  assert.equal((await socket.ask("account.delete")).ok, false);
  const left = changeAccount({ doc: two.doc, chain: [], secrets: first.secrets, by: a.id, change: { leave: b.id } });
  await socket.ask("account.put", { envelope: left.envelope });
  assert.equal((await socket.ask("account.delete")).ok, true);
  assert.deepEqual((await socket.ask("account.get")).account, null);
});

test("a relay that lost its data takes the list back from a computer that kept it", async (t) => {
  const { relay, a, first, socket } = await withAccount(t);
  const b = await desktop("Mac mini");
  const two = changeAccount({ doc: first.doc, chain: [], secrets: first.secrets, by: a.id, change: { addDesktop: b.entry } });
  const c = await desktop("Old");
  const three = changeAccount({ doc: two.doc, chain: [], secrets: first.secrets, by: a.id, change: { addDesktop: c.entry } });
  const kept = removeDesktop({ doc: three.doc, chain: [], secrets: first.secrets, by: a.id, remove: c.id });
  await relay.close();
  void socket;

  const fresh = await startRelay();
  t.after(() => fresh.relay.close());
  // Unknown to the new relay: the admin token registers this computer again.
  const again = await connect(fresh.url, a, { admin: ADMIN });
  assert.equal((await again.next("ready")).accountExists, false);
  // A list that does not name the sender is not taken.
  const foreign = createAccount({ self: b.entry, devices: [] });
  assert.match((await again.ask("account.put", { envelope: foreign.envelope })).error, /must name the desktop/);
  assert.equal((await again.ask("account.put", { envelope: kept.envelope })).ok, true);
  assert.deepEqual((await again.ask("account.get")).account.envelope, kept.envelope);
  // The other computer on the list is known again without the admin token.
  const other = await connect(fresh.url, b);
  assert.deepEqual((await other.next("ready")).account.envelope, kept.envelope);
});
