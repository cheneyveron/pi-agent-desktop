import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { parseSharedModelsBundle, shareableCredential, sha256, SharedModels, SharedModelsError } = await jiti.import("./shared-models.ts");

const SOURCE = { id: "s".repeat(22), name: "Mac mini" };
const MINUTE = 60_000;

/** One computer following another, with the other computer and pi's settings file played by plain objects. */
function setup(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "shared-models-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = {
    now: 1_000_000_000_000,
    online: true,
    store: JSON.stringify({ catalog: 1 }),
    bundle: {
      v: 1,
      computer: "Mac mini",
      credentials: {
        anthropic: { type: "oauth", refresh: "REFRESH-SECRET", access: "access-1", expires: 1_000_000_000_000 + 60 * MINUTE, accountId: "acct" },
        openrouter: { type: "api_key", key: "sk-key" },
      },
      modelsJson: JSON.stringify({ providers: { local: { baseUrl: "http://example.test/v1" } } }),
      settings: { defaultProvider: "anthropic", defaultModel: "fable", defaultThinkingLevel: "high", enabledModels: ["anthropic/*"] },
    },
    settings: { defaultProvider: "openai", defaultModel: "gpt", enabledModels: ["openai/*"] },
    bundleCalls: 0,
    storeCalls: 0,
    writes: [],
    changes: [],
  };
  const deps = {
    dir,
    fetchBundle: async (source) => {
      world.bundleCalls += 1;
      assert.equal(source, SOURCE.id);
      if (!world.online) return null;
      return JSON.parse(JSON.stringify({ ...world.bundle, modelsStoreHash: world.store === null ? null : sha256(world.store) }));
    },
    fetchStore: async () => {
      world.storeCalls += 1;
      return world.online ? world.store : null;
    },
    readSettings: () => ({ ...world.settings }),
    writeSettings: async (settings) => {
      world.writes.push(settings);
      world.settings = { ...settings };
    },
    changed: (kind) => world.changes.push(kind),
    now: () => world.now,
    ...overrides,
  };
  return { dir, world, deps, shared: new SharedModels(deps) };
}

test("a bundle is taken only in the shape this version knows, and never with a refresh token", () => {
  assert.equal(parseSharedModelsBundle(null), null);
  assert.equal(parseSharedModelsBundle({ v: 2, credentials: {} }), null);
  assert.equal(parseSharedModelsBundle({ v: 1 }), null);
  assert.equal(parseSharedModelsBundle({ v: 1, credentials: {}, modelsJson: "x".repeat(4 * 1024 * 1024 + 1) }), null);
  const bundle = parseSharedModelsBundle({
    v: 1,
    computer: "Mac mini",
    credentials: {
      a: { type: "oauth", refresh: "SECRET", access: "tok", expires: 5, extra: "kept" },
      b: { type: "api_key", key: "sk" },
      c: { type: "oauth", access: "tok" },
      d: { type: "password", value: "x" },
      e: "not an object",
    },
    modelsJson: null,
    modelsStoreHash: "nope",
    settings: { defaultProvider: "a", defaultModel: 7, enabledModels: ["x", 3], unrelated: true },
  });
  assert.deepEqual(bundle.credentials, { a: { type: "oauth", refresh: "", access: "tok", expires: 5, extra: "kept" }, b: { type: "api_key", key: "sk" } });
  assert.equal(bundle.modelsStoreHash, null);
  assert.deepEqual(bundle.settings, { defaultProvider: "a", enabledModels: ["x"] });

  // What a computer hands out: the refresh token stays where the sign-in lives.
  const shared = shareableCredential({ type: "oauth", refresh: "SECRET", access: "tok", expires: 9 });
  assert.equal(shared.refresh, "");
  assert.equal(JSON.stringify(shared).includes("SECRET"), false);
  assert.equal(shareableCredential({ type: "oauth", refresh: "SECRET" }), null);
});

test("following another computer brings its sign-ins, keys, models and choices here", async (t) => {
  const { dir, world, shared } = setup(t);
  assert.equal(shared.state(), null);
  await shared.follow(SOURCE);

  assert.equal(shared.state().source, SOURCE.id);
  assert.deepEqual(shared.state().previous, { defaultProvider: "openai", defaultModel: "gpt", enabledModels: ["openai/*"] });
  assert.deepEqual(world.settings, world.bundle.settings);
  assert.equal(readFileSync(shared.modelsPath, "utf8"), world.bundle.modelsJson);
  assert.equal(readFileSync(shared.modelsStorePath, "utf8"), world.store);
  assert.deepEqual(world.changes.at(-1), "mode");

  const store = shared.credentialStore();
  assert.deepEqual(await store.read("openrouter"), { type: "api_key", key: "sk-key" });
  assert.equal((await store.read("anthropic")).access, "access-1");
  assert.equal(await store.read("missing"), undefined);
  assert.deepEqual((await store.list()).sort((a, b) => a.providerId.localeCompare(b.providerId)), [
    { providerId: "anthropic", type: "oauth" },
    { providerId: "openrouter", type: "api_key" },
  ]);

  // Nothing kept here holds the refresh token, and the files are private.
  const kept = readFileSync(join(dir, "shared-models", "credentials.json"), "utf8");
  assert.equal(kept.includes("REFRESH-SECRET"), false);
  if (process.platform !== "win32") {
    assert.equal(statSync(join(dir, "shared-models", "credentials.json")).mode & 0o077, 0);
    assert.equal(statSync(join(dir, "shared-models.json")).mode & 0o077, 0);
  }

  // A second instance (after a restart) answers from what is on disk.
  const restarted = new SharedModels({ ...setup(t).deps, dir, fetchBundle: async () => null });
  assert.equal(restarted.state().source, SOURCE.id);
  assert.equal((await restarted.credentialStore().read("anthropic")).access, "access-1");
});

test("a sign-in about to run out is asked for again from the computer that holds it", async (t) => {
  const { world, shared } = setup(t);
  await shared.follow(SOURCE);
  const store = shared.credentialStore();

  world.now += 57 * MINUTE; // three minutes left: the runtime comes to refresh
  world.bundle.credentials.anthropic = { ...world.bundle.credentials.anthropic, access: "access-2", expires: world.now + 60 * MINUTE };
  let seen;
  const result = await store.modify("anthropic", async (current) => {
    seen = current;
    return undefined; // the runtime's "someone else refreshed it"
  });
  assert.equal(seen.access, "access-2");
  assert.equal(result.access, "access-2");
  assert.equal((await store.read("anthropic")).access, "access-2");
});

test("when the other computer cannot give a current sign-in, the request fails with its name instead of trying a refresh", async (t) => {
  const { world, shared } = setup(t);
  await shared.follow(SOURCE);
  const store = shared.credentialStore();

  world.online = false;
  world.now += 57 * MINUTE;
  let called = false;
  await assert.rejects(
    store.modify("anthropic", async () => { called = true; return undefined; }),
    (error) => error instanceof SharedModelsError && /Mac mini/.test(error.message),
  );
  assert.equal(called, false, "the runtime's refresh must not run without a refresh token");
  // Keys do not expire: they keep working while the other computer is away.
  assert.deepEqual(await store.read("openrouter"), { type: "api_key", key: "sk-key" });
  assert.match(shared.status().error, /Mac mini/);
});

test("signing in, out or saving a key is refused here", async (t) => {
  const { shared } = setup(t);
  await shared.follow(SOURCE);
  const store = shared.credentialStore();
  await assert.rejects(store.delete("anthropic"), SharedModelsError);
  await assert.rejects(store.modify("openrouter", async () => ({ type: "api_key", key: "other" })), SharedModelsError);
  await assert.rejects(store.modify("new-provider", async () => ({ type: "api_key", key: "k" })), SharedModelsError);
});

test("a computer that is away costs one try, then waits before the next", async (t) => {
  const { world, shared } = setup(t);
  await shared.follow(SOURCE);
  world.online = false;
  world.now += 2 * MINUTE;
  const before = world.bundleCalls;
  assert.equal(await shared.sync(MINUTE), false);
  assert.equal(await shared.sync(MINUTE), false);
  assert.equal(await shared.sync(MINUTE), false);
  assert.equal(world.bundleCalls, before + 1);
  world.now += 31_000;
  world.online = true;
  assert.equal(await shared.sync(MINUTE), true);
  assert.equal(shared.status().error, null);
  // Fresh enough now: no further request.
  const calls = world.bundleCalls;
  assert.equal(await shared.sync(MINUTE), true);
  assert.equal(world.bundleCalls, calls);
});

test("only what changed on the other computer is written again", async (t) => {
  const { world, shared } = setup(t);
  await shared.follow(SOURCE);
  const writes = world.writes.length;
  const storeCalls = world.storeCalls;
  world.changes.length = 0;

  world.now += 2 * MINUTE;
  await shared.sync(MINUTE);
  assert.equal(world.writes.length, writes);
  assert.equal(world.storeCalls, storeCalls, "the catalogs are fetched only when their hash changes");
  assert.deepEqual(world.changes, []);

  world.now += 2 * MINUTE;
  world.bundle.settings = { ...world.bundle.settings, defaultModel: "opus" };
  world.store = JSON.stringify({ catalog: 2 });
  await shared.sync(MINUTE);
  assert.equal(world.settings.defaultModel, "opus");
  assert.equal(readFileSync(shared.modelsStorePath, "utf8"), world.store);
  assert.equal(world.storeCalls, storeCalls + 1);
  assert.deepEqual(world.changes, ["data"]);

  // The other computer deleted its models.json and catalogs.
  world.now += 2 * MINUTE;
  world.bundle.modelsJson = null;
  world.store = null;
  await shared.sync(MINUTE);
  assert.equal(existsSync(shared.modelsPath), false);
  assert.equal(existsSync(shared.modelsStorePath), false);
});

test("a catalogs file that does not match its hash is not taken", async (t) => {
  const setupResult = setup(t);
  const { world, shared } = setupResult;
  setupResult.deps.fetchStore = async () => "tampered";
  await shared.follow(SOURCE);
  assert.equal(existsSync(shared.modelsStorePath), false);
  assert.equal(shared.state().source, SOURCE.id);
  assert.ok(world.bundleCalls >= 1);
});

test("a computer that cannot give its models is refused before anything changes here", async (t) => {
  const { dir, world, shared } = setup(t);
  world.online = false;
  await assert.rejects(shared.follow(SOURCE), SharedModelsError);
  assert.equal(shared.state(), null);
  assert.equal(existsSync(join(dir, "shared-models.json")), false);
  assert.equal(existsSync(join(dir, "shared-models")), false);
  assert.deepEqual(world.writes, []);
  await assert.rejects(shared.follow({ id: "bad id", name: "x" }), SharedModelsError);
});

test("going back to this computer's own models restores what it had chosen", async (t) => {
  const { dir, world, shared } = setup(t);
  await shared.follow(SOURCE);
  // Following a second computer keeps the first "own" choices, not the first computer's.
  await shared.follow(SOURCE);
  await shared.unfollow();
  assert.equal(shared.state(), null);
  assert.deepEqual(world.settings, { defaultProvider: "openai", defaultModel: "gpt", enabledModels: ["openai/*"] });
  assert.equal(existsSync(join(dir, "shared-models")), false);
  assert.equal(existsSync(join(dir, "shared-models.json")), false);
  assert.equal(world.changes.at(-1), "mode");
  // Not following: nothing to ask.
  const calls = world.bundleCalls;
  assert.equal(await shared.sync(0), false);
  assert.equal(world.bundleCalls, calls);
});
