import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as signBytes,
  timingSafeEqual,
  verify as verifyBytes,
  type KeyObject,
} from "node:crypto";
import { join } from "node:path";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { writePrivateFileAtomicSync } from "../atomic-file.ts";
import { base64UrlDecode, base64UrlEncode } from "./noise.ts";
import { agentIdFor, cleanDeviceName, deviceIdFor, normalizeEntryUrl, normalizeRelayUrl } from "./store.ts";

/**
 * The device account (docs/remote-relay.md, "Device account"): one list of a
 * person's computers and phones, kept on the relay and signed by an account key
 * that only those computers hold.
 *
 * The relay stores and hands out the list, and can refuse to route for anything
 * no longer on it. It cannot add to it: every computer checks the signature
 * against the account key it pinned, so a relay that invents a phone or a
 * computer is not believed. The account key and the join secret travel inside
 * the list, sealed to each computer's own key.
 */

const DOC_PREFIX = "pi-account-doc/1\n";
const ROTATE_PREFIX = "pi-account-rotate/1\n";
const SEAL_INFO = "pi-account-seal/1";
const TOKEN_PREFIX = "pij1_";

/** The relay caps a message at 70 KiB; the signed list has to fit with room to spare. */
export const MAX_DOC_BYTES = 48 * 1024;
export const MAX_DESKTOPS = 16;
export const MAX_DEVICES = 32;

export class AccountError extends Error {}

export interface AccountDesktop {
  /** The relay's agent id: a hash of signKey. */
  id: string;
  name: string;
  /** base64url SPKI of the ECDSA P-256 key the relay knows this computer by. */
  signKey: string;
  /** base64url X25519 key phones pin for the encrypted session. */
  noiseKey: string;
  addedAt: string;
}

export interface AccountDevice {
  id: string;
  name: string;
  /** base64url X25519 public key. */
  publicKey: string;
  pairedAt: string;
}

export interface AccountDoc {
  v: 1;
  /** Stable: a hash of the first account key. */
  account: string;
  /** Goes up by one with every change; a computer never accepts a lower one than it has seen. */
  version: number;
  /** base64url SPKI of the account key this list is signed with. */
  key: string;
  /** Hash of the join id: the relay lets a newcomer ask to join only if it presents that id. */
  joinTag: string;
  /** HMAC of the account key under the join secret: how a newcomer knows the key is the owner's. */
  pin: string;
  desktops: AccountDesktop[];
  devices: AccountDevice[];
  /** Per computer: the account secrets, sealed to its noiseKey. */
  secrets: Record<string, string>;
  updatedAt: string;
  updatedBy: string;
}

/** One change of account key, signed by the key before it. */
export interface RotationLink {
  key: string;
  sig: string;
}

/** What the relay stores and sends: the list as the exact text that was signed. */
export interface AccountEnvelope {
  doc: string;
  sig: string;
  /** Every key change since the first key, oldest first. */
  chain: RotationLink[];
}

export interface AccountSecrets {
  /** ECDSA P-256 private key (JWK) that signs the list. */
  signingPrivate: JsonWebKey;
  /** base64url, 32 bytes. */
  joinSecret: string;
  /** Web Push keys shared by the account's computers, so one phone subscription serves all. */
  vapid?: { publicKey: string; privateKey: string };
}

export interface JoinToken {
  relayUrl: string;
  entryUrl: string;
  account: string;
  joinSecret: string;
}

export interface JoinRequest {
  id: string;
  name: string;
  signKey: string;
  noiseKey: string;
  /** HMAC under the join secret: the relay cannot make one up. */
  mac: string;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const B64_PATTERN = /^[A-Za-z0-9_-]+$/;

function sha256(...parts: (string | Uint8Array)[]): Buffer {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest();
}

function hmac(key: Uint8Array, text: string): Buffer {
  return createHmac("sha256", key).update(text).digest();
}

function equalText(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

function publicKeyFromSpki(spki: string): KeyObject {
  try {
    const key = createPublicKey({ key: Buffer.from(base64UrlDecode(spki)), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("not P-256");
    return key;
  } catch {
    throw new AccountError("malformed account key");
  }
}

function verifyText(spki: string, text: string, signature: string): boolean {
  try {
    return verifyBytes("sha256", Buffer.from(text), { key: publicKeyFromSpki(spki), dsaEncoding: "ieee-p1363" }, Buffer.from(base64UrlDecode(signature)));
  } catch {
    return false;
  }
}

function signText(privateJwk: JsonWebKey, text: string): string {
  const key = createPrivateKey({ key: privateJwk as never, format: "jwk" });
  return base64UrlEncode(signBytes("sha256", Buffer.from(text), { key, dsaEncoding: "ieee-p1363" }));
}

export function accountIdFor(firstKeySpki: string): string {
  return sha256("pi-account/1\n", base64UrlDecode(firstKeySpki)).toString("base64url").slice(0, 32);
}

export function generateAccountKey(): { signingPrivate: JsonWebKey; key: string } {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    signingPrivate: pair.privateKey.export({ format: "jwk" }) as JsonWebKey,
    key: base64UrlEncode(pair.publicKey.export({ format: "der", type: "spki" })),
  };
}

// ---- the join secret and what is derived from it ----

export function newJoinSecret(): string {
  return base64UrlEncode(randomBytes(32));
}

/**
 * Three values from the join secret, each of no use for the others: the id shown
 * to the relay, the key that authenticates a join request to the account's
 * computers, and the key that pins the account key for the newcomer.
 */
export function joinKeys(joinSecret: string): { joinId: string; requestKey: Buffer; pinKey: Buffer } {
  const secret = base64UrlDecode(joinSecret);
  if (secret.length !== 32) throw new AccountError("malformed join secret");
  return {
    joinId: hmac(secret, "pi-account/join-id").toString("base64url"),
    requestKey: hmac(secret, "pi-account/join-request"),
    pinKey: hmac(secret, "pi-account/pin"),
  };
}

export function joinTagFor(joinId: string): string {
  return sha256(joinId).toString("base64url");
}

function pinFor(joinSecret: string, account: string, key: string): string {
  return hmac(joinKeys(joinSecret).pinKey, `${account}\n${key}`).toString("base64url");
}

export function encodeJoinToken(token: JoinToken): string {
  return TOKEN_PREFIX + base64UrlEncode(new TextEncoder().encode(JSON.stringify({
    v: 1, r: token.relayUrl, e: token.entryUrl, a: token.account, s: token.joinSecret,
  })));
}

/** Null unless the text is a join token for a usable relay. */
export function parseJoinToken(text: unknown): JoinToken | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith(TOKEN_PREFIX) || !B64_PATTERN.test(trimmed.slice(TOKEN_PREFIX.length))) return null;
  try {
    const value = JSON.parse(new TextDecoder().decode(base64UrlDecode(trimmed.slice(TOKEN_PREFIX.length)))) as {
      v?: unknown; r?: unknown; e?: unknown; a?: unknown; s?: unknown;
    };
    const relayUrl = normalizeRelayUrl(value.r);
    const entryUrl = normalizeEntryUrl(value.e);
    if (value.v !== 1 || !relayUrl || !entryUrl) return null;
    if (typeof value.a !== "string" || !ID_PATTERN.test(value.a)) return null;
    if (typeof value.s !== "string" || base64UrlDecode(value.s).length !== 32) return null;
    return { relayUrl, entryUrl, account: value.a, joinSecret: value.s };
  } catch {
    return null;
  }
}

function joinRequestText(account: string, request: Omit<JoinRequest, "mac">): string {
  return JSON.stringify(["pi-account/join-request/1", account, request.id, request.name, request.signKey, request.noiseKey]);
}

export function makeJoinRequest(account: string, joinSecret: string, request: Omit<JoinRequest, "mac">): JoinRequest {
  const mac = hmac(joinKeys(joinSecret).requestKey, joinRequestText(account, request)).toString("base64url");
  return { ...request, mac };
}

/** Whether the request was made by someone who holds the join secret, for exactly these keys. */
export function verifyJoinRequest(account: string, joinSecret: string, request: unknown): request is JoinRequest {
  const value = request as Partial<JoinRequest> | null;
  if (!value || typeof value !== "object") return false;
  if (typeof value.id !== "string" || typeof value.name !== "string" || typeof value.signKey !== "string"
    || typeof value.noiseKey !== "string" || typeof value.mac !== "string") return false;
  if (!isDesktopKeys(value.id, value.signKey, value.noiseKey) || value.name !== cleanDeviceName(value.name)) return false;
  const expected = hmac(joinKeys(joinSecret).requestKey, joinRequestText(account, value as JoinRequest)).toString("base64url");
  return equalText(expected, value.mac);
}

function isDesktopKeys(id: string, signKey: string, noiseKey: string): boolean {
  try {
    if (!ID_PATTERN.test(id) || !B64_PATTERN.test(signKey) || !B64_PATTERN.test(noiseKey)) return false;
    const spki = base64UrlDecode(signKey);
    return spki.length <= 200 && agentIdFor(spki) === id && base64UrlDecode(noiseKey).length === 32;
  } catch {
    return false;
  }
}

// ---- sealing the account secrets to one computer ----

function x25519Public(raw: Uint8Array): KeyObject {
  return createPublicKey({ key: { kty: "OKP", crv: "X25519", x: base64UrlEncode(raw) }, format: "jwk" });
}

function sealKey(shared: Uint8Array, ephemeralPublic: Uint8Array, recipientPublic: Uint8Array): Buffer {
  const salt = Buffer.concat([ephemeralPublic, recipientPublic]);
  return Buffer.from(hkdfSync("sha256", shared, salt, SEAL_INFO, 32));
}

/** Encrypt for the holder of one X25519 key. `context` binds it to the account and the computer. */
export function seal(recipientNoiseKey: string, context: string, plaintext: string): string {
  const recipient = base64UrlDecode(recipientNoiseKey);
  const ephemeral = generateKeyPairSync("x25519");
  const ephemeralPublic = base64UrlDecode((ephemeral.publicKey.export({ format: "jwk" }) as { x: string }).x);
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: x25519Public(recipient) });
  // The key is used once (a fresh ephemeral key each time), so a fixed nonce is safe.
  const cipher = createCipheriv("aes-256-gcm", sealKey(shared, ephemeralPublic, recipient), Buffer.alloc(12));
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return base64UrlEncode(Buffer.concat([ephemeralPublic, body, cipher.getAuthTag()]));
}

export function unseal(noisePrivate: Uint8Array, noisePublic: Uint8Array, context: string, sealed: string): string {
  try {
    const bytes = Buffer.from(base64UrlDecode(sealed));
    if (bytes.length < 32 + 16) throw new Error("short");
    const ephemeralPublic = bytes.subarray(0, 32);
    const privateKey = createPrivateKey({
      key: { kty: "OKP", crv: "X25519", d: base64UrlEncode(noisePrivate), x: base64UrlEncode(noisePublic) },
      format: "jwk",
    });
    const shared = diffieHellman({ privateKey, publicKey: x25519Public(ephemeralPublic) });
    const decipher = createDecipheriv("aes-256-gcm", sealKey(shared, ephemeralPublic, noisePublic), Buffer.alloc(12));
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(bytes.subarray(bytes.length - 16));
    return Buffer.concat([decipher.update(bytes.subarray(32, bytes.length - 16)), decipher.final()]).toString("utf8");
  } catch {
    throw new AccountError("this computer cannot open its copy of the account secrets");
  }
}

function sealContext(account: string, desktopId: string): string {
  return `${account}\n${desktopId}`;
}

export function sealSecrets(doc: Pick<AccountDoc, "account">, desktop: AccountDesktop, secrets: AccountSecrets): string {
  return seal(desktop.noiseKey, sealContext(doc.account, desktop.id), JSON.stringify(secrets));
}

export function openSecrets(doc: AccountDoc, desktopId: string, noisePrivate: Uint8Array, noisePublic: Uint8Array): AccountSecrets {
  const sealed = doc.secrets[desktopId];
  if (!sealed) throw new AccountError("the list holds no account secrets for this computer");
  const value = JSON.parse(unseal(noisePrivate, noisePublic, sealContext(doc.account, desktopId), sealed)) as Partial<AccountSecrets>;
  if (!value.signingPrivate || typeof value.joinSecret !== "string") throw new AccountError("malformed account secrets");
  return {
    signingPrivate: value.signingPrivate,
    joinSecret: value.joinSecret,
    ...(value.vapid && typeof value.vapid.publicKey === "string" && typeof value.vapid.privateKey === "string" ? { vapid: value.vapid } : {}),
  };
}

// ---- reading and checking a list ----

function isText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

/** Parse the signed text into a list, refusing anything not in the exact expected shape. */
export function parseDoc(text: string): AccountDoc {
  if (Buffer.byteLength(text) > MAX_DOC_BYTES) throw new AccountError("the device list is too large");
  let value: Partial<AccountDoc>;
  try {
    value = JSON.parse(text) as Partial<AccountDoc>;
  } catch {
    throw new AccountError("malformed device list");
  }
  const bad = (what: string) => new AccountError(`malformed device list: ${what}`);
  if (!value || typeof value !== "object" || value.v !== 1) throw bad("version");
  if (!isText(value.account, 64) || !ID_PATTERN.test(value.account)) throw bad("account");
  if (!Number.isSafeInteger(value.version) || value.version! < 1) throw bad("version number");
  if (!isText(value.key, 300) || !B64_PATTERN.test(value.key)) throw bad("key");
  publicKeyFromSpki(value.key);
  if (!isText(value.joinTag, 64) || !isText(value.pin, 64)) throw bad("join fields");
  if (!isText(value.updatedAt, 40) || !isText(value.updatedBy, 64)) throw bad("update fields");
  if (!Array.isArray(value.desktops) || value.desktops.length < 1 || value.desktops.length > MAX_DESKTOPS) throw bad("computers");
  if (!Array.isArray(value.devices) || value.devices.length > MAX_DEVICES) throw bad("phones");
  const desktopIds = new Set<string>();
  for (const desktop of value.desktops as Partial<AccountDesktop>[]) {
    if (!desktop || typeof desktop !== "object") throw bad("computer");
    if (!isText(desktop.id, 64) || !isText(desktop.signKey, 300) || !isText(desktop.noiseKey, 64)) throw bad("computer keys");
    if (!isDesktopKeys(desktop.id, desktop.signKey, desktop.noiseKey)) throw bad("computer keys");
    if (!isText(desktop.name, 60) || desktop.name !== cleanDeviceName(desktop.name)) throw bad("computer name");
    if (!isText(desktop.addedAt, 40)) throw bad("computer date");
    if (desktopIds.has(desktop.id)) throw bad("a computer listed twice");
    desktopIds.add(desktop.id);
  }
  const deviceIds = new Set<string>();
  for (const device of value.devices as Partial<AccountDevice>[]) {
    if (!device || typeof device !== "object") throw bad("phone");
    if (!isText(device.id, 64) || !isText(device.publicKey, 64) || !B64_PATTERN.test(device.publicKey)) throw bad("phone key");
    let key: Uint8Array;
    try { key = base64UrlDecode(device.publicKey); } catch { throw bad("phone key"); }
    if (key.length !== 32 || deviceIdFor(key) !== device.id) throw bad("phone key");
    if (!isText(device.name, 60) || device.name !== cleanDeviceName(device.name)) throw bad("phone name");
    if (!isText(device.pairedAt, 40)) throw bad("phone date");
    if (deviceIds.has(device.id)) throw bad("a phone listed twice");
    deviceIds.add(device.id);
  }
  if (!value.secrets || typeof value.secrets !== "object" || Array.isArray(value.secrets)) throw bad("secrets");
  const secretIds = Object.keys(value.secrets);
  if (secretIds.length !== desktopIds.size || secretIds.some((id) => !desktopIds.has(id) || !isText((value.secrets as Record<string, unknown>)[id], 4096))) {
    throw bad("secrets");
  }
  return value as AccountDoc;
}

/** What a computer already trusts: the account, the key it pinned, the newest version it has seen. */
export interface AccountTrust {
  account: string;
  key: string;
  version: number;
}

function rotationText(account: string, key: string): string {
  return `${ROTATE_PREFIX}${account}\n${key}`;
}

function checkSignature(envelope: AccountEnvelope, doc: AccountDoc): void {
  if (!verifyText(doc.key, DOC_PREFIX + envelope.doc, envelope.sig)) throw new AccountError("the device list is not signed by the account key");
}

/**
 * Check a list the relay sent against what this computer already trusts.
 * Throws when the relay (or anyone) could have made it up: another account, an
 * older list than one already seen, a key that does not descend from the pinned
 * one through signed key changes, or a bad signature.
 */
export function verifyEnvelope(envelope: AccountEnvelope, trust: AccountTrust): AccountDoc {
  if (!envelope || typeof envelope.doc !== "string" || typeof envelope.sig !== "string" || !Array.isArray(envelope.chain)) {
    throw new AccountError("malformed device list");
  }
  const doc = parseDoc(envelope.doc);
  if (doc.account !== trust.account) throw new AccountError("the device list belongs to another account");
  if (doc.version < trust.version) throw new AccountError("the relay sent an older device list than this computer has seen");
  if (doc.key !== trust.key) {
    // Walk the signed key changes from the pinned key to the list's key.
    const start = envelope.chain.findIndex((link) => link?.key === trust.key);
    let current = trust.key;
    let reached = false;
    for (const link of envelope.chain.slice(start + 1)) {
      if (!link || typeof link.key !== "string" || typeof link.sig !== "string") throw new AccountError("malformed key change");
      if (!verifyText(current, rotationText(doc.account, link.key), link.sig)) throw new AccountError("the account key does not descend from the one this computer trusts");
      current = link.key;
      if (current === doc.key) { reached = true; break; }
    }
    if (!reached) throw new AccountError("the account key does not descend from the one this computer trusts");
  }
  checkSignature(envelope, doc);
  return doc;
}

/**
 * Check the list a newcomer receives after it was allowed in. It has pinned
 * nothing yet, so the join secret vouches for the account key instead.
 */
export function verifyEnvelopeForJoin(envelope: AccountEnvelope, token: Pick<JoinToken, "account" | "joinSecret">): AccountDoc {
  if (!envelope || typeof envelope.doc !== "string" || typeof envelope.sig !== "string") throw new AccountError("malformed device list");
  const doc = parseDoc(envelope.doc);
  if (doc.account !== token.account) throw new AccountError("the device list belongs to another account");
  if (!equalText(doc.pin, pinFor(token.joinSecret, doc.account, doc.key))) {
    throw new AccountError("the account key is not vouched for by the join token");
  }
  checkSignature(envelope, doc);
  return doc;
}

// ---- writing a list ----

function signDoc(doc: AccountDoc, secrets: AccountSecrets, chain: RotationLink[]): AccountEnvelope {
  const text = JSON.stringify(doc);
  if (Buffer.byteLength(text) > MAX_DOC_BYTES) throw new AccountError("the device list is too large");
  parseDoc(text);
  return { doc: text, sig: signText(secrets.signingPrivate, DOC_PREFIX + text), chain };
}

export interface NewAccount {
  envelope: AccountEnvelope;
  doc: AccountDoc;
  secrets: AccountSecrets;
}

/** The first list: this computer alone, with the phones it had already paired. */
export function createAccount(options: {
  self: Omit<AccountDesktop, "addedAt">;
  devices: AccountDevice[];
  vapid?: AccountSecrets["vapid"];
  now?: Date;
}): NewAccount {
  const now = (options.now ?? new Date()).toISOString();
  const { signingPrivate, key } = generateAccountKey();
  const account = accountIdFor(key);
  const secrets: AccountSecrets = { signingPrivate, joinSecret: newJoinSecret(), ...(options.vapid ? { vapid: options.vapid } : {}) };
  const self: AccountDesktop = { ...options.self, name: cleanDeviceName(options.self.name), addedAt: now };
  const doc: AccountDoc = {
    v: 1,
    account,
    version: 1,
    key,
    joinTag: joinTagFor(joinKeys(secrets.joinSecret).joinId),
    pin: pinFor(secrets.joinSecret, account, key),
    desktops: [self],
    devices: options.devices.slice(0, MAX_DEVICES),
    secrets: { [self.id]: sealSecrets({ account }, self, secrets) },
    updatedAt: now,
    updatedBy: self.id,
  };
  return { envelope: signDoc(doc, secrets, []), doc, secrets };
}

export interface AccountChange {
  /** Phones to add (an id already listed is replaced). */
  addDevices?: AccountDevice[];
  removeDevice?: string;
  /** A computer allowed in: it gets the account secrets, sealed to its key. */
  addDesktop?: Omit<AccountDesktop, "addedAt">;
  renameDesktop?: { id: string; name: string };
  /** This computer leaving of its own accord (no key change: it knew the key anyway). */
  leave?: string;
}

/** The next list after a change that keeps the account key. */
export function changeAccount(options: {
  doc: AccountDoc;
  chain: RotationLink[];
  secrets: AccountSecrets;
  by: string;
  change: AccountChange;
  now?: Date;
}): { envelope: AccountEnvelope; doc: AccountDoc } {
  const { change } = options;
  const now = (options.now ?? new Date()).toISOString();
  const doc: AccountDoc = {
    ...options.doc,
    version: options.doc.version + 1,
    desktops: options.doc.desktops.map((desktop) => ({ ...desktop })),
    devices: options.doc.devices.map((device) => ({ ...device })),
    secrets: { ...options.doc.secrets },
    updatedAt: now,
    updatedBy: options.by,
  };
  for (const device of change.addDevices ?? []) {
    doc.devices = [...doc.devices.filter((d) => d.id !== device.id), { ...device, name: cleanDeviceName(device.name) }];
  }
  if (doc.devices.length > MAX_DEVICES) throw new AccountError(`An account holds at most ${MAX_DEVICES} phones.`);
  if (change.removeDevice) doc.devices = doc.devices.filter((d) => d.id !== change.removeDevice);
  if (change.addDesktop) {
    if (doc.desktops.length >= MAX_DESKTOPS) throw new AccountError(`An account holds at most ${MAX_DESKTOPS} computers.`);
    const desktop: AccountDesktop = { ...change.addDesktop, name: cleanDeviceName(change.addDesktop.name), addedAt: now };
    doc.desktops = [...doc.desktops.filter((d) => d.id !== desktop.id), desktop];
    doc.secrets[desktop.id] = sealSecrets(doc, desktop, options.secrets);
  }
  if (change.renameDesktop) {
    const desktop = doc.desktops.find((d) => d.id === change.renameDesktop!.id);
    if (desktop) desktop.name = cleanDeviceName(change.renameDesktop.name);
  }
  if (change.leave) {
    doc.desktops = doc.desktops.filter((d) => d.id !== change.leave);
    delete doc.secrets[change.leave];
    if (!doc.desktops.length) throw new AccountError("The last computer cannot leave; close the account instead.");
  }
  return { envelope: signDoc(doc, options.secrets, options.chain), doc };
}

/**
 * Remove a computer. It knew the account key and the join secret, so both are
 * replaced: the new key is signed by the old one (the others follow that link),
 * and the new secrets are sealed only to the computers that stay.
 */
export function removeDesktop(options: {
  doc: AccountDoc;
  chain: RotationLink[];
  secrets: AccountSecrets;
  by: string;
  remove: string;
  now?: Date;
}): { envelope: AccountEnvelope; doc: AccountDoc; secrets: AccountSecrets } {
  const now = (options.now ?? new Date()).toISOString();
  const desktops = options.doc.desktops.filter((d) => d.id !== options.remove);
  if (desktops.length === options.doc.desktops.length) throw new AccountError("No such computer.");
  if (!desktops.some((d) => d.id === options.by)) throw new AccountError("A computer cannot remove itself this way.");
  const { signingPrivate, key } = generateAccountKey();
  const secrets: AccountSecrets = { ...options.secrets, signingPrivate, joinSecret: newJoinSecret() };
  const link: RotationLink = { key, sig: signText(options.secrets.signingPrivate, rotationText(options.doc.account, key)) };
  const doc: AccountDoc = {
    ...options.doc,
    version: options.doc.version + 1,
    key,
    joinTag: joinTagFor(joinKeys(secrets.joinSecret).joinId),
    pin: pinFor(secrets.joinSecret, options.doc.account, key),
    desktops,
    devices: options.doc.devices.map((device) => ({ ...device })),
    secrets: Object.fromEntries(desktops.map((desktop) => [desktop.id, sealSecrets(options.doc, desktop, secrets)])),
    updatedAt: now,
    updatedBy: options.by,
  };
  return { envelope: signDoc(doc, secrets, [...options.chain, link]), doc, secrets };
}

// ---- what a computer keeps on disk ----

/** relay-account.json (0600): the account this computer belongs to. */
export interface AccountState {
  account: string;
  /** The account key this computer trusts now. */
  key: string;
  /** The newest version this computer has accepted. */
  version: number;
  envelope: AccountEnvelope;
  secrets: AccountSecrets;
  /** Phones this computer paired before it joined still have to go onto the list. */
  mergeLocal?: boolean;
}

/** relay-join.json (0600): a join this computer asked for and is waiting on. */
export interface PendingJoin {
  account: string;
  joinSecret: string;
  name: string;
  requestedAt: string;
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export function readAccountState(dir: string): AccountState | null {
  const value = readJsonFile(join(dir, "relay-account.json")) as Partial<AccountState> | null;
  if (!value || typeof value.account !== "string" || typeof value.key !== "string" || !Number.isSafeInteger(value.version)) return null;
  if (!value.envelope || typeof value.envelope.doc !== "string" || !value.secrets?.signingPrivate || typeof value.secrets.joinSecret !== "string") return null;
  return value as AccountState;
}

export function writeAccountState(dir: string, state: AccountState | null): void {
  const path = join(dir, "relay-account.json");
  if (!state) return rmSync(path, { force: true });
  mkdirSync(dir, { recursive: true });
  writePrivateFileAtomicSync(path, JSON.stringify(state, null, 2));
}

export function readPendingJoin(dir: string): PendingJoin | null {
  const value = readJsonFile(join(dir, "relay-join.json")) as Partial<PendingJoin> | null;
  if (!value || typeof value.account !== "string" || typeof value.joinSecret !== "string" || typeof value.name !== "string") return null;
  return { account: value.account, joinSecret: value.joinSecret, name: value.name, requestedAt: typeof value.requestedAt === "string" ? value.requestedAt : "" };
}

export function writePendingJoin(dir: string, join_: PendingJoin | null): void {
  const path = join(dir, "relay-join.json");
  if (!join_) return rmSync(path, { force: true });
  mkdirSync(dir, { recursive: true });
  writePrivateFileAtomicSync(path, JSON.stringify(join_, null, 2));
}
