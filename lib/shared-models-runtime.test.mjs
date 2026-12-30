import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// The real model runtime of the SDK on this computer's real files, in a device
// group that shares its models: what a session gets when it asks for auth, and
// what the group's set does to auth.json, models.json and settings.json.
const agentDir = mkdtempSync(join(tmpdir(), "shared-models-runtime-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
test.after(() => rmSync(agentDir, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { SharedModels } = await jiti.import("./shared-models.ts");
const { localModelFiles } = await jiti.import("./shared-models-server.ts");
const { createAppModelRuntime } = await jiti.import("./app-model-runtime.ts");

const SELF = "a".repeat(22);
const MINI = "b".repeat(22);
const MINUTE = 60_000;
const item = (value, n) => ({ value, n, by: MINI });

// This computer's own files: a key of its own, and no custom provider.
const authPath = join(agentDir, "auth.json");
writeFileSync(authPath, JSON.stringify({ openrouter: { type: "api_key", key: "sk-own" }, groq: { type: "api_key", key: "gsk-own" } }));
writeFileSync(join(agentDir, "settings.json"), "{}");
mkdirSync(join(agentDir, "pi-web"), { recursive: true });

// The Mac mini, already sharing: its keys, a custom provider, a default, and a sign-in to borrow.
const mini = {
  online: true,
  on: item(true, 1),
  items: {
    "key:openrouter": item({ type: "api_key", key: "sk-group" }, 2),
    models: item(JSON.stringify({
      providers: {
        "mini-gateway": {
          baseUrl: "http://gateway.test/v1",
          api: "openai-completions",
          apiKey: "sk-gateway",
          models: [{ id: "mini-model", name: "Mini model", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 }],
        },
      },
    }), 2),
    default: item({ provider: "mini-gateway", model: "mini-model" }, 2),
  },
  signIns: { anthropic: { type: "oauth", refresh: "REFRESH-SECRET", access: "access-1", expires: Date.now() + 60 * MINUTE } },
};
const clock = () => Math.max(mini.on.n, ...Object.values(mini.items).map((entry) => entry.n));
const shared = new SharedModels({
  dir: join(agentDir, "pi-web"),
  group: () => ({ id: "group-1", self: SELF, name: "Laptop", peers: [{ id: MINI, name: "Mac mini", online: mini.online }] }),
  fetchAnswer: async () => mini.online ? JSON.parse(JSON.stringify({ v: 2, computer: "Mac mini", doc: { on: mini.on, items: mini.items, clock: clock() }, signIns: mini.on.value ? mini.signIns : {} })) : null,
  fetchStore: async () => null,
  local: localModelFiles(() => agentDir),
});
globalThis.__piWebSharedModels = shared;

const paths = { authPath, modelsPath: join(agentDir, "models.json") };
const secretOf = (result) => JSON.stringify(result ?? null);
const auth = () => JSON.parse(readFileSync(authPath, "utf8"));
const settings = () => JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
// Two forced rounds are at least this far apart (lib/shared-models.ts).
const settle = () => new Promise((resolve) => setTimeout(resolve, 2100));

test("until the group shares, a runtime reads only this computer's own files", async () => {
  mini.on = item(false, 1);
  const runtime = await createAppModelRuntime(paths);
  assert.match(secretOf(await runtime.getAuth("openrouter")), /sk-own/);
  assert.equal(runtime.getProviders().some((provider) => provider.id === "mini-gateway"), false);
  assert.equal(await runtime.getAuth("anthropic").then((result) => result ?? null, () => null), null);
  // Started after that: a later stamp, as a real computer gives it.
  mini.on = item(true, 2);
});

test("in a sharing group this computer's files hold the group's set, and its runtime borrows the sign-in it lacks", async () => {
  await settle();
  assert.equal(await shared.sync(0), true);
  assert.equal(shared.isOn(), true);
  assert.deepEqual(auth(), { openrouter: { type: "api_key", key: "sk-group" }, groq: { type: "api_key", key: "gsk-own" } }, "the group's key where it has one; this computer's own stays and joins the set");
  assert.deepEqual(settings(), { defaultProvider: "mini-gateway", defaultModel: "mini-model" });

  const runtime = await createAppModelRuntime(paths);
  assert.match(secretOf(await runtime.getAuth("openrouter")), /sk-group/);
  assert.match(secretOf(await runtime.getAuth("groq")), /gsk-own/);
  const oauth = secretOf(await runtime.getAuth("anthropic"));
  assert.match(oauth, /access-1/);
  assert.doesNotMatch(oauth, /REFRESH-SECRET/);
  assert.equal(auth().anthropic, undefined, "a borrowed sign-in is never written to auth.json");
  assert.ok(runtime.getProviders().some((provider) => provider.id === "mini-gateway"), "the group's custom provider is here");
  const models = await runtime.getAvailable();
  assert.ok(models.some((model) => model.provider === "mini-gateway" && model.id === "mini-model"));
});

test("a key added on this computer, through the runtime's own store, is part of the set", async () => {
  const before = auth();
  writeFileSync(authPath, JSON.stringify({ ...before, mistral: { type: "api_key", key: "ms-here" } }));
  const answer = await shared.answer();
  assert.deepEqual(answer.doc.items["key:mistral"].value, { type: "api_key", key: "ms-here" });
  assert.equal(answer.doc.items["key:mistral"].by, SELF);
  assert.doesNotMatch(JSON.stringify(answer.signIns), /access-1/, "a borrowed sign-in is not lent on");
});

test("a borrowed sign-in about to run out is renewed by asking the other computer, with no refresh from here", async () => {
  const runtime = await createAppModelRuntime(paths);
  await settle();
  mini.signIns.anthropic = { ...mini.signIns.anthropic, access: "access-short", expires: Date.now() + 3 * MINUTE };
  assert.equal(await shared.sync(0), true);
  // By the time a session asks, the other computer has renewed it.
  await settle();
  mini.signIns.anthropic = { ...mini.signIns.anthropic, access: "access-2", expires: Date.now() + 60 * MINUTE };
  const renewed = secretOf(await runtime.getAuth("anthropic"));
  assert.match(renewed, /access-2/);
  assert.doesNotMatch(renewed, /access-short/);
});

test("with that computer away and the sign-in run out, the request fails naming it; keys need nobody", async () => {
  const runtime = await createAppModelRuntime(paths);
  mini.signIns.anthropic = { ...mini.signIns.anthropic, access: "access-old", expires: Date.now() + 1 * MINUTE };
  await settle();
  assert.equal(await shared.sync(0), true);
  mini.online = false;
  await settle();
  await assert.rejects(runtime.getAuth("anthropic"), /Mac mini/);
  assert.match(secretOf(await runtime.getAuth("openrouter")), /sk-group/);
  mini.online = true;
});

test("signing in on this computer makes the sign-in its own", async () => {
  const runtime = await createAppModelRuntime(paths);
  writeFileSync(authPath, JSON.stringify({ ...auth(), anthropic: { type: "oauth", refresh: "OWN-REFRESH", access: "access-own", expires: Date.now() + 60 * MINUTE } }));
  assert.match(secretOf(await runtime.getAuth("anthropic")), /access-own/);
  await settle();
  await shared.sync(0);
  assert.deepEqual(shared.status().borrowed, []);
  const lent = JSON.stringify((await shared.answer()).signIns);
  assert.match(lent, /access-own/);
  assert.doesNotMatch(lent, /OWN-REFRESH/, "what this computer lends never carries its refresh token");
  const rest = auth();
  delete rest.anthropic;
  writeFileSync(authPath, JSON.stringify(rest));
});

test("when the group stops sharing, this computer keeps the keys and loses what it borrowed", async () => {
  mini.on = { value: false, n: clock() + 10, by: MINI };
  mini.items = {};
  await settle();
  await shared.sync(0);
  assert.equal(shared.isOn(), false);
  const runtime = await createAppModelRuntime(paths);
  assert.match(secretOf(await runtime.getAuth("openrouter")), /sk-group/);
  assert.match(secretOf(await runtime.getAuth("mistral")), /ms-here/);
  assert.ok(runtime.getProviders().some((provider) => provider.id === "mini-gateway"));
  assert.equal(await runtime.getAuth("anthropic").then((result) => result ?? null, () => null), null);
});
