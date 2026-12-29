import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AccountError,
  MAX_DESKTOPS,
  changeAccount,
  createAccount,
  encodeJoinToken,
  joinKeys,
  joinTagFor,
  makeJoinRequest,
  openSecrets,
  parseDoc,
  parseJoinToken,
  readAccountState,
  removeDesktop,
  seal,
  unseal,
  verifyEnvelope,
  verifyEnvelopeForJoin,
  verifyJoinRequest,
  writeAccountState,
} from "./account.ts";
import { agentIdFor, deviceIdFor } from "./store.ts";

const b64 = (bytes) => Buffer.from(bytes).toString("base64url");

/** A computer as the account sees it, with the private halves a test needs. */
function desktop(name) {
  const sign = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = sign.publicKey.export({ format: "der", type: "spki" });
  const noise = generateKeyPairSync("x25519");
  const jwk = noise.privateKey.export({ format: "jwk" });
  return {
    entry: { id: agentIdFor(spki), name, signKey: b64(spki), noiseKey: jwk.x },
    noisePrivate: Buffer.from(jwk.d, "base64url"),
    noisePublic: Buffer.from(jwk.x, "base64url"),
  };
}

function phone(name) {
  const key = randomBytes(32);
  return { id: deviceIdFor(key), name, publicKey: b64(key), pairedAt: "2026-12-28T00:00:00.000Z" };
}

function trustOf(doc) {
  return { account: doc.account, key: doc.key, version: doc.version };
}

test("the first list holds this computer, its phones, and secrets only it can open", () => {
  const a = desktop("Laptop");
  const iphone = phone("iPhone");
  const { envelope, doc, secrets } = createAccount({ self: a.entry, devices: [iphone] });
  assert.equal(doc.version, 1);
  assert.deepEqual(doc.desktops.map((d) => d.name), ["Laptop"]);
  assert.deepEqual(doc.devices, [iphone]);
  assert.deepEqual(verifyEnvelope(envelope, trustOf(doc)), doc);
  const opened = openSecrets(doc, a.entry.id, a.noisePrivate, a.noisePublic);
  assert.equal(opened.joinSecret, secrets.joinSecret);
  assert.deepEqual(opened.signingPrivate, secrets.signingPrivate);
  // Another computer's key opens nothing.
  const b = desktop("Other");
  assert.throws(() => openSecrets({ ...doc, secrets: { [b.entry.id]: doc.secrets[a.entry.id] } }, b.entry.id, b.noisePrivate, b.noisePublic), AccountError);
  // The relay sees no secret in the clear.
  assert.ok(!envelope.doc.includes(secrets.joinSecret));
  assert.ok(!envelope.doc.includes(secrets.signingPrivate.d));
});

test("a list the relay altered, replaced or rolled back is refused", () => {
  const a = desktop("Laptop");
  const first = createAccount({ self: a.entry, devices: [] });
  const trust = trustOf(first.doc);
  const withPhone = changeAccount({ doc: first.doc, chain: [], secrets: first.secrets, by: a.entry.id, change: { addDevices: [phone("iPhone")] } });
  assert.equal(verifyEnvelope(withPhone.envelope, trust).devices.length, 1);

  // An added phone: the text no longer matches the signature.
  const forged = JSON.parse(withPhone.envelope.doc);
  forged.devices.push(phone("Attacker"));
  assert.throws(() => verifyEnvelope({ ...withPhone.envelope, doc: JSON.stringify(forged) }, trust), /not signed by the account key/);

  // A whole account of the relay's own making, properly signed by its own key.
  const fake = createAccount({ self: desktop("Fake").entry, devices: [phone("Attacker")] });
  assert.throws(() => verifyEnvelope(fake.envelope, trust), /another account/);
  // ... even when it claims this account's id.
  const claimed = JSON.parse(fake.envelope.doc);
  claimed.account = first.doc.account;
  assert.throws(() => verifyEnvelope({ ...fake.envelope, doc: JSON.stringify(claimed) }, trust), AccountError);

  // The list before the phone was removed, replayed after this computer saw the removal.
  const removed = changeAccount({ doc: withPhone.doc, chain: [], secrets: first.secrets, by: a.entry.id, change: { removeDevice: withPhone.doc.devices[0].id } });
  assert.equal(removed.doc.devices.length, 0);
  assert.throws(() => verifyEnvelope(withPhone.envelope, trustOf(removed.doc)), /older device list/);
});

test("a newcomer joins with the token: its request cannot be forged, and it pins the key through the join secret", () => {
  const a = desktop("Laptop");
  const b = desktop("Mac mini");
  const first = createAccount({ self: a.entry, devices: [phone("iPhone")] });
  const token = parseJoinToken(encodeJoinToken({
    relayUrl: "wss://relay.example.com", entryUrl: "https://pi.example.com", account: first.doc.account, joinSecret: first.secrets.joinSecret,
  }));
  assert.deepEqual(token, { relayUrl: "wss://relay.example.com", entryUrl: "https://pi.example.com", account: first.doc.account, joinSecret: first.secrets.joinSecret });
  // The relay learns the join id, which matches the tag in the list, but not the secret.
  assert.equal(joinTagFor(joinKeys(token.joinSecret).joinId), first.doc.joinTag);

  const request = makeJoinRequest(token.account, token.joinSecret, b.entry);
  assert.ok(verifyJoinRequest(first.doc.account, first.secrets.joinSecret, request));
  // The relay swaps in its own keys under the same name: the MAC no longer fits.
  const mallory = desktop("Mac mini");
  assert.ok(!verifyJoinRequest(first.doc.account, first.secrets.joinSecret, { ...request, id: mallory.entry.id, signKey: mallory.entry.signKey, noiseKey: mallory.entry.noiseKey }));
  assert.ok(!verifyJoinRequest(first.doc.account, first.secrets.joinSecret, { ...request, noiseKey: mallory.entry.noiseKey }));
  // A request made with another secret (someone who only knows the relay).
  assert.ok(!verifyJoinRequest(first.doc.account, first.secrets.joinSecret, makeJoinRequest(token.account, b64(randomBytes(32)), b.entry)));

  const joined = changeAccount({ doc: first.doc, chain: [], secrets: first.secrets, by: a.entry.id, change: { addDesktop: b.entry } });
  const seen = verifyEnvelopeForJoin(joined.envelope, token);
  assert.deepEqual(seen.desktops.map((d) => d.name), ["Laptop", "Mac mini"]);
  assert.equal(openSecrets(seen, b.entry.id, b.noisePrivate, b.noisePublic).joinSecret, first.secrets.joinSecret);

  // A relay that answers the newcomer with an account of its own is not believed.
  const fake = createAccount({ self: b.entry, devices: [phone("Attacker")] });
  const claimed = JSON.parse(fake.envelope.doc);
  claimed.account = token.account;
  assert.throws(() => verifyEnvelopeForJoin(fake.envelope, token), /another account/);
  assert.throws(() => verifyEnvelopeForJoin({ ...fake.envelope, doc: JSON.stringify(claimed) }, token), /not vouched for/);
});

test("removing a computer replaces the key and the join secret, and the others follow the signed change", () => {
  const a = desktop("Laptop");
  const b = desktop("Mac mini");
  const c = desktop("Stolen");
  const first = createAccount({ self: a.entry, devices: [] });
  const two = changeAccount({ doc: first.doc, chain: [], secrets: first.secrets, by: a.entry.id, change: { addDesktop: b.entry } });
  const three = changeAccount({ doc: two.doc, chain: [], secrets: first.secrets, by: a.entry.id, change: { addDesktop: c.entry } });
  const bTrust = trustOf(three.doc);

  const after = removeDesktop({ doc: three.doc, chain: [], secrets: first.secrets, by: a.entry.id, remove: c.entry.id });
  assert.notEqual(after.doc.key, three.doc.key);
  assert.notEqual(after.secrets.joinSecret, first.secrets.joinSecret);
  assert.deepEqual(Object.keys(after.doc.secrets).sort(), [a.entry.id, b.entry.id].sort());
  assert.equal(after.envelope.chain.length, 1);

  // The computer that stayed follows the key change and opens the new secrets.
  const seenByB = verifyEnvelope(after.envelope, bTrust);
  assert.equal(openSecrets(seenByB, b.entry.id, b.noisePrivate, b.noisePublic).joinSecret, after.secrets.joinSecret);
  // The removed one finds nothing sealed to it, and its old token no longer vouches for the key.
  assert.throws(() => openSecrets(seenByB, c.entry.id, c.noisePrivate, c.noisePublic), AccountError);
  assert.throws(() => verifyEnvelopeForJoin(after.envelope, { account: first.doc.account, joinSecret: first.secrets.joinSecret }), /not vouched for/);

  // With the old key it can still sign a list, but nobody who saw the change follows it back.
  const stale = changeAccount({ doc: three.doc, chain: [], secrets: first.secrets, by: c.entry.id, change: { addDevices: [phone("Attacker")] } });
  const bumped = JSON.parse(stale.envelope.doc);
  assert.throws(() => verifyEnvelope(stale.envelope, trustOf(after.doc)), AccountError);
  assert.equal(bumped.key, three.doc.key);

  // Nor a key change of its own from the old key, served by a relay it controls.
  const fork = removeDesktop({ doc: three.doc, chain: [], secrets: first.secrets, by: c.entry.id, remove: a.entry.id });
  const higher = changeAccount({ doc: { ...fork.doc, version: 40 }, chain: fork.envelope.chain, secrets: fork.secrets, by: c.entry.id, change: { addDevices: [phone("Attacker")] } });
  assert.throws(() => verifyEnvelope(higher.envelope, trustOf(after.doc)), /does not descend/);

  // A computer that was offline through two key changes still follows both links.
  const again = removeDesktop({ doc: after.doc, chain: after.envelope.chain, secrets: after.secrets, by: a.entry.id, remove: b.entry.id });
  assert.equal(again.envelope.chain.length, 2);
  assert.equal(verifyEnvelope(again.envelope, trustOf(first.doc)).desktops.length, 1);
  // A chain with a link left out does not connect.
  assert.throws(() => verifyEnvelope({ ...again.envelope, chain: again.envelope.chain.slice(1) }, trustOf(first.doc)), /does not descend/);
});

test("leaving keeps the key; the last computer cannot leave", () => {
  const a = desktop("Laptop");
  const b = desktop("Mac mini");
  const first = createAccount({ self: a.entry, devices: [] });
  const two = changeAccount({ doc: first.doc, chain: [], secrets: first.secrets, by: a.entry.id, change: { addDesktop: b.entry } });
  const left = changeAccount({ doc: two.doc, chain: [], secrets: first.secrets, by: b.entry.id, change: { leave: b.entry.id } });
  assert.deepEqual(left.doc.desktops.map((d) => d.name), ["Laptop"]);
  assert.equal(left.doc.key, first.doc.key);
  assert.throws(() => changeAccount({ doc: left.doc, chain: [], secrets: first.secrets, by: a.entry.id, change: { leave: a.entry.id } }), /last computer/);
});

test("malformed lists and tokens are refused", () => {
  const a = desktop("Laptop");
  const { doc } = createAccount({ self: a.entry, devices: [phone("iPhone")] });
  const broken = (edit) => {
    const copy = JSON.parse(JSON.stringify(doc));
    edit(copy);
    return () => parseDoc(JSON.stringify(copy));
  };
  assert.throws(broken((d) => { d.desktops[0].id = "A".repeat(32); }), /computer keys/);
  assert.throws(broken((d) => { d.devices[0].id = "B".repeat(16); }), /phone key/);
  assert.throws(broken((d) => { d.desktops.push(d.desktops[0]); }), AccountError);
  assert.throws(broken((d) => { d.secrets = {}; }), /secrets/);
  assert.throws(broken((d) => { d.version = 0; }), /version/);
  assert.throws(broken((d) => { d.desktops[0].name = "two\nlines"; }), /computer name/);
  assert.throws(broken((d) => { d.desktops = Array.from({ length: MAX_DESKTOPS + 1 }, () => d.desktops[0]); }), /computers/);
  assert.throws(() => parseDoc("x".repeat(60 * 1024)), /too large/);

  for (const text of ["", "pij1_", "pij1_!!!", "nope", "pij1_" + b64(JSON.stringify({ v: 1, r: "https://not-ws", e: "https://pi.example.com", a: doc.account, s: b64(randomBytes(32)) })),
    "pij1_" + b64(JSON.stringify({ v: 1, r: "wss://relay.example.com", e: "https://pi.example.com/path", a: doc.account, s: b64(randomBytes(32)) })),
    "pij1_" + b64(JSON.stringify({ v: 1, r: "wss://relay.example.com", e: "https://pi.example.com", a: doc.account, s: b64(randomBytes(8)) }))]) {
    assert.equal(parseJoinToken(text), null, text);
  }
});

test("a sealed value opens only with the right key and context", () => {
  const a = desktop("Laptop");
  const sealed = seal(a.entry.noiseKey, "account\ndesktop", "hello");
  assert.equal(unseal(a.noisePrivate, a.noisePublic, "account\ndesktop", sealed), "hello");
  assert.throws(() => unseal(a.noisePrivate, a.noisePublic, "account\nother", sealed), AccountError);
  const tampered = Buffer.from(sealed, "base64url");
  tampered[40] ^= 1;
  assert.throws(() => unseal(a.noisePrivate, a.noisePublic, "account\ndesktop", b64(tampered)), AccountError);
  // Two seals of the same text differ (a fresh ephemeral key each time).
  assert.notEqual(seal(a.entry.noiseKey, "c", "hello"), seal(a.entry.noiseKey, "c", "hello"));
});

test("the account state file is private and round-trips", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-account-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = desktop("Laptop");
  const { envelope, doc, secrets } = createAccount({ self: a.entry, devices: [] });
  assert.equal(readAccountState(dir), null);
  writeAccountState(dir, { account: doc.account, key: doc.key, version: doc.version, envelope, secrets });
  assert.equal(statSync(join(dir, "relay-account.json")).mode & 0o777, 0o600);
  assert.deepEqual(readAccountState(dir), { account: doc.account, key: doc.key, version: doc.version, envelope, secrets });
  writeAccountState(dir, null);
  assert.equal(readAccountState(dir), null);
});
