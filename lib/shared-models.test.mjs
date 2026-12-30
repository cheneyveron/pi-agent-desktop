import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { mergeDocs, parseSharedAnswer, sha256, shareableSignIn, SharedModels, SharedModelsError } = await jiti.import("./shared-models.ts");

const MINUTE = 60_000;
const LAPTOP = "a".repeat(22);
const MINI = "b".repeat(22);
const SERVER = "c".repeat(22);

/**
 * A device group of computers, each with its own files (played by plain
 * objects) and its own SharedModels; asking a computer runs that computer's
 * `answer()`, as the relay would.
 */
function group(t, names = { [LAPTOP]: "Laptop", [MINI]: "Mac mini" }) {
  const world = { now: 1_000_000_000_000, id: "group-1", online: new Set(Object.keys(names)), members: new Set(Object.keys(names)), computers: {}, storeBroken: false };
  for (const [id, name] of Object.entries(names)) {
    const dir = mkdtempSync(join(tmpdir(), "shared-models-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const files = { auth: {}, modelsJson: null, store: null, settings: {}, writes: 0 };
    const local = {
      read: () => ({
        apiKeys: Object.fromEntries(Object.entries(files.auth).filter(([, entry]) => entry.type === "api_key")),
        signedIn: Object.entries(files.auth).filter(([, entry]) => entry.type !== "api_key").map(([provider]) => provider),
        modelsJson: files.modelsJson,
        modelsStoreHash: files.store === null ? null : sha256(files.store),
        settings: JSON.parse(JSON.stringify(files.settings)),
      }),
      writeApiKeys: async (set, remove) => {
        files.writes += 1;
        for (const [provider, credential] of Object.entries(set)) if (files.auth[provider]?.type !== "oauth") files.auth[provider] = credential;
        for (const provider of remove) if (files.auth[provider]?.type === "api_key") delete files.auth[provider];
      },
      writeModelsJson: (text) => { files.writes += 1; files.modelsJson = text; },
      writeModelsStore: (text) => { files.writes += 1; files.store = text; },
      writeSettings: async (settings) => { files.writes += 1; files.settings = JSON.parse(JSON.stringify(settings)); },
      // Sent as stored, refresh token and all: what arrives must still never keep it.
      signIns: async () => Object.fromEntries(Object.entries(files.auth).filter(([, entry]) => entry.type === "oauth")),
    };
    const computer = { id, name, dir, files, pokes: [], changes: [] };
    computer.deps = {
      dir,
      group: () => world.members.has(id)
        ? { id: world.id, self: id, name, peers: Object.values(world.computers).filter((other) => other.id !== id && world.members.has(other.id)).map((other) => ({ id: other.id, name: other.name, online: world.online.has(id) && world.online.has(other.id) })) }
        : null,
      fetchAnswer: async (peer) => {
        if (!world.online.has(peer) || !world.online.has(id)) return null;
        const answer = await world.computers[peer].shared.answer();
        return world.computers[peer].garbled ?? JSON.parse(JSON.stringify(answer));
      },
      fetchStore: async (peer) => world.storeBroken ? "not the file that hash names" : world.computers[peer].files.store,
      poke: (peer) => computer.pokes.push(peer),
      local,
      changed: (kind) => computer.changes.push(kind),
      now: () => world.now,
    };
    computer.shared = new SharedModels(computer.deps);
    world.computers[id] = computer;
  }
  /** A round of that computer with the others; forced rounds are at least two seconds apart. */
  const round = async (computer) => {
    world.now += 3000;
    return computer.shared.sync(0);
  };
  /** Rounds until nobody has news for anybody. */
  const settle = async () => {
    for (let pass = 0; pass < 4; pass += 1) for (const computer of Object.values(world.computers)) if (world.members.has(computer.id)) await round(computer);
  };
  return { world, round, settle, ...Object.fromEntries(Object.entries({ laptop: LAPTOP, mini: MINI, server: SERVER }).filter(([, id]) => world.computers[id]).map(([key, id]) => [key, world.computers[id]])) };
}

const key = (value) => ({ type: "api_key", key: value });
const signIn = (access, expires) => ({ type: "oauth", refresh: "REFRESH-SECRET", access, expires, accountId: "acct" });
const stored = (computer) => readFileSync(join(computer.dir, "shared-models.json"), "utf8");

test("turning it on anywhere makes one set: the group's values win, and what only one computer had is added", async (t) => {
  const { laptop, mini, settle } = group(t);
  laptop.files.auth = { openrouter: key("sk-laptop"), groq: key("gsk-laptop") };
  laptop.files.modelsJson = JSON.stringify({ providers: { local: { baseUrl: "http://example.test/v1" } } });
  laptop.files.settings = { defaultProvider: "anthropic", defaultModel: "fable", defaultThinkingLevel: "high", enabledModels: ["anthropic/*"] };
  mini.files.auth = { openrouter: key("sk-mini"), mistral: key("ms-mini") };
  mini.files.settings = { defaultProvider: "openai", defaultModel: "gpt" };

  assert.equal(laptop.shared.isOn(), false);
  await laptop.shared.setSharing(true);
  assert.equal(laptop.shared.isOn(), true);
  assert.equal(laptop.files.writes, 0, "the computer that starts it changes none of its files");
  assert.deepEqual(laptop.changes, ["mode"]);
  assert.deepEqual(laptop.pokes, [MINI], "the other computer is told there is news");

  await settle();
  assert.equal(mini.shared.isOn(), true, "one switch for the whole group");
  for (const computer of [laptop, mini]) {
    assert.deepEqual(computer.files.auth, { openrouter: key("sk-laptop"), groq: key("gsk-laptop"), mistral: key("ms-mini") }, computer.name);
    assert.equal(computer.files.modelsJson, laptop.files.modelsJson);
    assert.deepEqual(computer.files.settings, { defaultProvider: "anthropic", defaultModel: "fable", defaultThinkingLevel: "high", enabledModels: ["anthropic/*"] });
  }
  assert.equal(statSync(join(mini.dir, "shared-models.json")).mode & 0o777, 0o600, "what a computer keeps of the set holds keys");
  // What the set replaced on the computer that came to it is kept aside.
  const kept = JSON.parse(readFileSync(join(mini.dir, "shared-models-replaced.json"), "utf8"));
  assert.deepEqual(kept.replaced, { "key:openrouter": key("sk-mini"), default: { provider: "openai", model: "gpt" } });
  assert.equal(statSync(join(mini.dir, "shared-models-replaced.json")).mode & 0o777, 0o600);
  assert.equal(existsSync(join(laptop.dir, "shared-models-replaced.json")), false, "nothing was replaced on the computer that started it");
});

test("a change on any computer reaches the others: added, replaced, removed", async (t) => {
  const { laptop, mini, round, settle } = group(t);
  laptop.files.auth = { openrouter: key("sk-1") };
  await laptop.shared.setSharing(true);
  await settle();

  mini.files.auth.groq = key("gsk-added-on-mini");
  mini.files.settings = { defaultProvider: "groq", defaultModel: "llama" };
  await round(mini);
  assert.deepEqual(mini.pokes.slice(-1), [LAPTOP]);
  await round(laptop);
  assert.deepEqual(laptop.files.auth, { openrouter: key("sk-1"), groq: key("gsk-added-on-mini") });
  assert.deepEqual(laptop.files.settings, { defaultProvider: "groq", defaultModel: "llama" });

  laptop.files.auth.openrouter = key("sk-2");
  delete laptop.files.auth.groq;
  laptop.files.modelsJson = "{\"providers\":{}}";
  await round(laptop);
  await round(mini);
  assert.deepEqual(mini.files.auth, { openrouter: key("sk-2") }, "a key removed on one computer is removed on the others");
  assert.equal(mini.files.modelsJson, "{\"providers\":{}}");
});

test("the computer asked folds in what was changed there, so one round of the other is enough", async (t) => {
  const { laptop, mini, round, settle } = group(t);
  await laptop.shared.setSharing(true);
  await settle();
  laptop.files.auth.groq = key("gsk-new");
  await round(mini);
  assert.deepEqual(mini.files.auth, { groq: key("gsk-new") });
});

test("two computers that changed different things while apart both keep their change", async (t) => {
  const { world, laptop, mini, settle } = group(t);
  laptop.files.auth = { openrouter: key("sk-1") };
  await laptop.shared.setSharing(true);
  await settle();

  world.online.delete(LAPTOP);
  laptop.files.auth.groq = key("gsk-laptop");
  mini.files.settings = { defaultProvider: "openrouter", defaultModel: "auto" };
  mini.files.auth.mistral = key("ms-mini");
  await settle();
  world.online.add(LAPTOP);
  await settle();
  for (const computer of [laptop, mini]) {
    assert.deepEqual(computer.files.auth, { openrouter: key("sk-1"), groq: key("gsk-laptop"), mistral: key("ms-mini") }, computer.name);
    assert.deepEqual(computer.files.settings, { defaultProvider: "openrouter", defaultModel: "auto" }, computer.name);
  }
});

test("the same value changed on two computers: the later change stands on both", async (t) => {
  const { world, laptop, mini, settle } = group(t);
  laptop.files.auth = { openrouter: key("sk-1") };
  await laptop.shared.setSharing(true);
  await settle();

  world.online.delete(MINI);
  laptop.files.auth.openrouter = key("sk-from-laptop");
  mini.files.auth.openrouter = key("sk-from-mini");
  await settle();
  // One more change on the laptop: its counter is ahead now.
  laptop.files.auth.openrouter = key("sk-from-laptop-again");
  await settle();
  world.online.add(MINI);
  await settle();
  assert.deepEqual(laptop.files.auth, { openrouter: key("sk-from-laptop-again") });
  assert.deepEqual(mini.files.auth, laptop.files.auth);
});

test("once every computer has the set, a round writes nothing and tells nobody", async (t) => {
  const { laptop, mini, settle } = group(t);
  laptop.files.auth = { openrouter: key("sk-1") };
  laptop.files.settings = { enabledModels: [] };
  await laptop.shared.setSharing(true);
  await settle();
  const before = { writes: [laptop.files.writes, mini.files.writes], pokes: [laptop.pokes.length, mini.pokes.length], state: [stored(laptop), stored(mini)], changes: [laptop.changes.length, mini.changes.length] };
  await settle();
  assert.deepEqual({ writes: [laptop.files.writes, mini.files.writes], pokes: [laptop.pokes.length, mini.pokes.length], state: [stored(laptop), stored(mini)], changes: [laptop.changes.length, mini.changes.length] }, before);
});

test("a sign-in is not copied: a computer without one borrows the access token, never the refresh token", async (t) => {
  const { world, laptop, mini, round, settle } = group(t);
  const expires = world.now + 60 * MINUTE;
  laptop.files.auth = { anthropic: signIn("access-1", expires), openrouter: key("sk-1") };
  await laptop.shared.setSharing(true);
  await settle();

  assert.deepEqual(Object.keys(mini.files.auth), ["openrouter"], "the sign-in is in no file of the other computer's own");
  assert.deepEqual(mini.shared.status().borrowed, [{ provider: "anthropic", from: LAPTOP, fromName: "Laptop" }]);
  assert.deepEqual(mini.shared.borrowedFrom("anthropic"), { id: LAPTOP, name: "Laptop" });
  const own = { read: async (provider) => mini.files.auth[provider], list: async () => Object.entries(mini.files.auth).map(([providerId, entry]) => ({ providerId, type: entry.type })) };
  const store = mini.shared.credentialStore(own);
  assert.deepEqual(await store.read("anthropic"), { type: "oauth", refresh: "", access: "access-1", expires, accountId: "acct" });
  assert.deepEqual((await store.list()).map((entry) => entry.providerId).sort(), ["anthropic", "openrouter"]);
  for (const file of ["shared-models.json", "shared-models/sign-ins.json"]) {
    assert.doesNotMatch(readFileSync(join(mini.dir, file), "utf8"), /REFRESH-SECRET/, file);
  }
  assert.equal(statSync(join(mini.dir, "shared-models", "sign-ins.json")).mode & 0o777, 0o600);
  assert.deepEqual(laptop.shared.status().borrowed, [], "the computer that is signed in borrows nothing");

  // Its own sign-in stands in front of a borrowed one.
  mini.files.auth.anthropic = signIn("access-own", world.now + 60 * MINUTE);
  await round(mini);
  assert.deepEqual(mini.shared.status().borrowed, []);
  delete mini.files.auth.anthropic;
  await round(mini);
  assert.equal(mini.shared.borrowedFrom("anthropic")?.id, LAPTOP);

  // Signed out where it lives: gone for everybody.
  delete laptop.files.auth.anthropic;
  await round(mini);
  assert.deepEqual(mini.shared.status().borrowed, []);
  assert.equal(existsSync(join(mini.dir, "shared-models")), false);
});

test("a borrowed sign-in about to run out is renewed by asking, and fails naming the computer when that is away", async (t) => {
  const { world, laptop, mini, settle } = group(t);
  laptop.files.auth = { anthropic: signIn("access-1", world.now + 60 * MINUTE) };
  await laptop.shared.setSharing(true);
  await settle();
  let ownWrites = 0;
  const store = mini.shared.credentialStore({ read: async () => undefined, list: async () => [], modify: async () => { ownWrites += 1; }, delete: async () => {} });
  const refresh = async (current) => ({ ...current, access: "refreshed-here", expires: world.now + 60 * MINUTE });

  // The runtime comes to renew: the laptop has done so already.
  world.now += 58 * MINUTE;
  laptop.files.auth.anthropic = signIn("access-2", world.now + 60 * MINUTE);
  const renewed = await store.modify("anthropic", async (current) => current);
  assert.equal(renewed.access, "access-2");
  assert.equal(renewed.refresh, "");

  world.now += 58 * MINUTE;
  world.online.delete(LAPTOP);
  await assert.rejects(store.modify("anthropic", refresh), (error) => error instanceof SharedModelsError && /Laptop/.test(error.message));
  assert.equal(ownWrites, 0, "a borrowed sign-in is never refreshed or written here");
  assert.equal((await store.read("anthropic")).access, "access-2", "kept while its computer is away, for as long as it lasts");
});

test("a computer's own sign-in stands in front of the group's key for that provider, and removes it for nobody", async (t) => {
  const { world, laptop, mini, round, settle } = group(t);
  laptop.files.auth = { anthropic: key("sk-ant-group") };
  await laptop.shared.setSharing(true);
  await settle();
  assert.deepEqual(mini.files.auth, { anthropic: key("sk-ant-group") });

  // Signing in on the Mac mini replaces its copy of the key in auth.json.
  mini.files.auth.anthropic = signIn("access-mini", world.now + 60 * MINUTE);
  await settle();
  assert.deepEqual(laptop.files.auth, { anthropic: key("sk-ant-group") }, "the group still has its key");
  assert.equal(mini.files.auth.anthropic.type, "oauth");

  laptop.files.auth.anthropic = key("sk-ant-group-2");
  await settle();
  assert.equal(mini.files.auth.anthropic.type, "oauth", "a key never replaces a sign-in");

  delete mini.files.auth.anthropic;
  await round(mini);
  assert.deepEqual(mini.files.auth, { anthropic: key("sk-ant-group-2") }, "signed out: the group's key is this computer's again");
  await settle();
  assert.deepEqual(laptop.files.auth, { anthropic: key("sk-ant-group-2") });
});

test("turning it off anywhere stops it for the group; every computer keeps what it has", async (t) => {
  const { world, laptop, mini, round, settle } = group(t);
  laptop.files.auth = { anthropic: signIn("access-1", world.now + 60 * MINUTE), openrouter: key("sk-1") };
  await laptop.shared.setSharing(true);
  await settle();

  await mini.shared.setSharing(false);
  await settle();
  for (const computer of [laptop, mini]) assert.equal(computer.shared.isOn(), false, computer.name);
  assert.deepEqual(mini.files.auth, { openrouter: key("sk-1") }, "its keys stay; the borrowed sign-in goes");
  assert.deepEqual(mini.shared.status().borrowed, []);
  assert.equal(existsSync(join(mini.dir, "shared-models")), false);
  assert.doesNotMatch(stored(mini), /sk-1/, "what a computer keeps of a set that is over holds no key");
  assert.equal(parseSharedAnswer(JSON.parse(JSON.stringify(await laptop.shared.answer()))).signIns.anthropic, undefined, "no sign-in is lent while the group does not share");

  laptop.files.auth.groq = key("gsk-after");
  await settle();
  assert.equal(mini.files.auth.groq, undefined, "nothing travels any more");

  // On again, from the other computer: a new set, with what both have.
  mini.files.auth.mistral = key("ms-mini");
  await mini.shared.setSharing(true);
  await round(laptop);
  await settle();
  for (const computer of [laptop, mini]) assert.deepEqual(Object.keys(computer.files.auth).filter((provider) => computer.files.auth[provider].type === "api_key").sort(), ["groq", "mistral", "openrouter"], computer.name);
});

test("a computer that was away while sharing was stopped and started again comes to the new set like a new one", async (t) => {
  const { world, laptop, mini, settle } = group(t);
  laptop.files.auth = { openrouter: key("sk-1"), groq: key("gsk-1") };
  await laptop.shared.setSharing(true);
  await settle();

  world.online.delete(MINI);
  await laptop.shared.setSharing(false);
  delete laptop.files.auth.groq;
  laptop.files.auth.mistral = key("ms-1");
  await laptop.shared.setSharing(true);
  world.online.add(MINI);
  await settle();
  // What the Mac mini still had and the new set has not is added, not lost.
  for (const computer of [laptop, mini]) assert.deepEqual(computer.files.auth, { openrouter: key("sk-1"), groq: key("gsk-1"), mistral: key("ms-1") }, computer.name);
});

test("downloaded catalogs are taken only as the file their hash names", async (t) => {
  const { world, laptop, mini, round, settle } = group(t);
  laptop.files.store = JSON.stringify({ catalog: 1 });
  laptop.files.auth = { openrouter: key("sk-1") };
  world.storeBroken = true;
  await laptop.shared.setSharing(true);
  await settle();
  assert.equal(mini.files.store, null, "not a file with another hash");
  assert.deepEqual(mini.files.auth, { openrouter: key("sk-1") }, "the rest of the set is not held back");
  assert.equal(laptop.files.store, JSON.stringify({ catalog: 1 }), "and the computer that has the file keeps it");

  world.storeBroken = false;
  await round(mini);
  assert.equal(mini.files.store, JSON.stringify({ catalog: 1 }));

  mini.files.store = JSON.stringify({ catalog: 2 });
  await settle();
  assert.equal(laptop.files.store, JSON.stringify({ catalog: 2 }), "refreshed on any computer, new for all");
});

test("a third computer joining later gets the set, and adds what only it had", async (t) => {
  const { world, laptop, mini, server, settle } = group(t, { [LAPTOP]: "Laptop", [MINI]: "Mac mini", [SERVER]: "Server" });
  world.members.delete(SERVER);
  laptop.files.auth = { openrouter: key("sk-1") };
  await laptop.shared.setSharing(true);
  await settle();
  server.files.auth = { groq: key("gsk-server") };
  world.members.add(SERVER);
  await settle();
  for (const computer of [laptop, mini, server]) assert.deepEqual(computer.files.auth, { openrouter: key("sk-1"), groq: key("gsk-server") }, computer.name);
});

test("out of the group, a computer forgets the set and keeps its files", async (t) => {
  const { world, laptop, mini, round, settle } = group(t);
  laptop.files.auth = { anthropic: signIn("access-1", world.now + 60 * MINUTE), openrouter: key("sk-1") };
  await laptop.shared.setSharing(true);
  await settle();
  world.members.delete(MINI);
  assert.equal(await round(mini), false);
  assert.equal(mini.shared.isOn(), false);
  assert.equal(existsSync(join(mini.dir, "shared-models.json")), false);
  assert.equal(existsSync(join(mini.dir, "shared-models")), false);
  assert.deepEqual(mini.files.auth, { openrouter: key("sk-1") });
  assert.equal(await mini.shared.answer(), null);
  await assert.rejects(mini.shared.setSharing(true), SharedModelsError);
});

test("with the relay down nothing is decided, and what is on disk still answers after a restart", async (t) => {
  const { world, laptop, mini, settle } = group(t);
  laptop.files.auth = { anthropic: signIn("access-1", world.now + 60 * MINUTE), openrouter: key("sk-1") };
  await laptop.shared.setSharing(true);
  await settle();

  const restarted = new SharedModels({ ...mini.deps, group: () => undefined });
  assert.equal(restarted.isOn(), true);
  assert.equal(restarted.staleness(), Infinity);
  assert.equal(await restarted.sync(0), false);
  assert.equal(restarted.isOn(), true, "an unknown group is not a group left");
  assert.equal(restarted.borrowedFrom("anthropic")?.name, "Laptop");
  await assert.rejects(restarted.setSharing(false), /relay/i);
});

test("an answer this version does not understand changes nothing, and is named", async (t) => {
  const { laptop, mini, round, settle } = group(t);
  laptop.files.auth = { openrouter: key("sk-1") };
  await laptop.shared.setSharing(true);
  await settle();
  // 0.9.9 answered with its own models, for a computer that followed it.
  laptop.garbled = { v: 1, computer: "Laptop", credentials: { openrouter: key("sk-other") }, modelsJson: null, settings: {} };
  const before = stored(mini);
  assert.equal(await round(mini), true);
  assert.equal(stored(mini), before);
  assert.match(mini.shared.status().error, /Laptop/);
  assert.deepEqual(mini.files.auth, { openrouter: key("sk-1") });
  laptop.garbled = undefined;
  await round(mini);
  assert.equal(mini.shared.status().error, null);
});

test("what another computer sends is read strictly", () => {
  const item = (value, n = 3, by = LAPTOP) => ({ value, n, by });
  const answer = (items, extra = {}) => ({ v: 2, computer: "Laptop", doc: { on: item(true, 1), items, clock: 3 }, signIns: {}, ...extra });
  assert.equal(parseSharedAnswer(null), null);
  assert.equal(parseSharedAnswer({ v: 3 }), null);
  assert.equal(parseSharedAnswer({ v: 2, doc: { on: { value: "yes", n: 1, by: LAPTOP }, items: {} } }), null);
  const parsed = parseSharedAnswer(answer({
    "key:openrouter": item(key("sk-1")),
    "key:bad": item({ type: "oauth", access: "a", refresh: "r", expires: 1 }),
    "key:": item(key("sk")),
    models: item(17),
    store: item("not-a-hash"),
    default: item({ provider: "anthropic", model: "fable" }),
    enabled: item(["a/*", 5]),
    thinking: item(null),
    unknown: item("x"),
    stale: item("x", 0),
    by: { value: null, n: 3, by: "short" },
  }, { signIns: { anthropic: signIn("access-1", 99), other: key("sk") } }));
  assert.deepEqual(Object.keys(parsed.doc.items).sort(), ["default", "enabled", "key:openrouter", "thinking"]);
  assert.deepEqual(parsed.doc.items.enabled.value, ["a/*"]);
  assert.deepEqual(parsed.signIns, { anthropic: { type: "oauth", refresh: "", access: "access-1", expires: 99, accountId: "acct" } });
  assert.equal(shareableSignIn(key("sk")), null);

  // Later is the higher counter, then the higher computer id; values from before sharing started are dead.
  const a = { on: item(true, 5, LAPTOP), items: { x: item("old", 4, MINI), "key:p": item(key("a"), 6, LAPTOP) }, clock: 6 };
  const b = { on: item(true, 5, LAPTOP), items: { "key:p": item(key("b"), 6, MINI), "key:q": item(null, 7, MINI) }, clock: 7 };
  const merged = mergeDocs(a, b);
  assert.deepEqual(merged.items, { "key:p": item(key("b"), 6, MINI), "key:q": item(null, 7, MINI) });
  assert.equal(merged.clock, 7);
  assert.deepEqual(mergeDocs(merged, { on: item(false, 8, MINI), items: {}, clock: 8 }).items, {});
});

test("what 0.9.9 kept while this computer took its models from another is undone once", async (t) => {
  const { mini, round } = group(t);
  mkdirSync(join(mini.dir, "shared-models"), { recursive: true });
  writeFileSync(join(mini.dir, "shared-models", "credentials.json"), JSON.stringify({ openrouter: key("sk-other") }));
  writeFileSync(join(mini.dir, "shared-models.json"), JSON.stringify({ source: LAPTOP, sourceName: "Laptop", previous: { defaultProvider: "openai", defaultModel: "gpt" }, applied: { defaultProvider: "anthropic" } }));
  mini.files.settings = { defaultProvider: "anthropic" };
  const fresh = new SharedModels(mini.deps);
  assert.equal(fresh.isOn(), false);
  assert.equal(existsSync(join(mini.dir, "shared-models")), false);
  mini.shared = fresh;
  await round(mini);
  assert.deepEqual(mini.files.settings, { defaultProvider: "openai", defaultModel: "gpt" });
});
