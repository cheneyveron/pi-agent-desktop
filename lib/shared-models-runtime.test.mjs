import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// The real model runtime of the SDK on top of another computer's sign-ins and
// keys: what a session on a following computer gets when it asks for auth.
const agentDir = mkdtempSync(join(tmpdir(), "shared-models-runtime-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
test.after(() => rmSync(agentDir, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { SharedModels, sha256 } = await jiti.import("./shared-models.ts");
const { createAppModelRuntime } = await jiti.import("./app-model-runtime.ts");

const SOURCE = { id: "s".repeat(22), name: "Mac mini" };
const MINUTE = 60_000;

// This computer's own files: a key of its own, and no custom provider.
writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ openrouter: { type: "api_key", key: "sk-own" } }));
writeFileSync(join(agentDir, "settings.json"), "{}");

const world = {
  online: true,
  bundle: {
    v: 1,
    computer: "Mac mini",
    credentials: {
      anthropic: { type: "oauth", refresh: "REFRESH-SECRET", access: "access-1", expires: Date.now() + 60 * MINUTE },
      openrouter: { type: "api_key", key: "sk-from-mini" },
    },
    modelsJson: JSON.stringify({
      providers: {
        "mini-gateway": {
          baseUrl: "http://gateway.test/v1",
          api: "openai-completions",
          apiKey: "sk-gateway",
          models: [{ id: "mini-model", name: "Mini model", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 }],
        },
      },
    }),
    settings: { defaultProvider: "mini-gateway", defaultModel: "mini-model" },
  },
  settings: {},
};
const shared = new SharedModels({
  dir: join(agentDir, "pi-web"),
  fetchBundle: async () => world.online ? JSON.parse(JSON.stringify({ ...world.bundle, modelsStoreHash: null })) : null,
  fetchStore: async () => null,
  readSettings: () => world.settings,
  writeSettings: async (settings) => { world.settings = settings; },
});
mkdirSync(join(agentDir, "pi-web"), { recursive: true });
globalThis.__piWebSharedModels = shared;

const paths = { authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") };
const secretOf = (result) => JSON.stringify(result ?? null);

test("its own files are used until it follows another computer", async () => {
  const runtime = await createAppModelRuntime(paths);
  assert.match(secretOf(await runtime.getAuth("openrouter")), /sk-own/);
  assert.equal(runtime.getProviders().some((provider) => provider.id === "mini-gateway"), false);
});

test("a following computer's runtime answers with the other computer's keys, sign-ins and providers", async () => {
  await shared.follow(SOURCE);
  const runtime = await createAppModelRuntime(paths);
  const key = secretOf(await runtime.getAuth("openrouter"));
  assert.match(key, /sk-from-mini/);
  assert.doesNotMatch(key, /sk-own/);
  const oauth = secretOf(await runtime.getAuth("anthropic"));
  assert.match(oauth, /access-1/);
  assert.doesNotMatch(oauth, /REFRESH-SECRET/);
  assert.ok(runtime.getProviders().some((provider) => provider.id === "mini-gateway"), "the other computer's custom provider is here");
  const models = await runtime.getAvailable();
  assert.ok(models.some((model) => model.provider === "mini-gateway" && model.id === "mini-model"));
  assert.deepEqual(world.settings, { defaultProvider: "mini-gateway", defaultModel: "mini-model" });
});

// Two forced requests to the other computer are at least this far apart (lib/shared-models.ts).
const settle = () => new Promise((resolve) => setTimeout(resolve, 2100));

test("a sign-in about to run out is renewed by asking the other computer, with no refresh from here", async () => {
  const runtime = await createAppModelRuntime(paths);
  // What this computer holds runs out in three minutes.
  await settle();
  world.bundle.credentials.anthropic = { ...world.bundle.credentials.anthropic, access: "access-short", expires: Date.now() + 3 * MINUTE };
  assert.equal(await shared.sync(0), true);
  assert.match(secretOf(await shared.credentialStore().read("anthropic")), /access-short/);
  // By the time a session asks, the other computer has renewed it.
  await settle();
  world.bundle.credentials.anthropic = { ...world.bundle.credentials.anthropic, access: "access-2", expires: Date.now() + 60 * MINUTE };
  const renewed = secretOf(await runtime.getAuth("anthropic"));
  assert.match(renewed, /access-2/);
  assert.doesNotMatch(renewed, /access-short/);
});

test("with the other computer away and the sign-in run out, the request fails naming that computer", async () => {
  const runtime = await createAppModelRuntime(paths);
  world.bundle.credentials.anthropic = { ...world.bundle.credentials.anthropic, access: "access-old", expires: Date.now() + 1 * MINUTE };
  await settle();
  assert.equal(await shared.sync(0), true);
  world.online = false;
  await settle();
  await assert.rejects(runtime.getAuth("anthropic"), /Mac mini/);
  // Keys need no renewing.
  assert.match(secretOf(await runtime.getAuth("openrouter")), /sk-from-mini/);
  world.online = true;
});

test("back on its own models, the runtime reads this computer's files again", async () => {
  await shared.unfollow();
  const runtime = await createAppModelRuntime(paths);
  assert.match(secretOf(await runtime.getAuth("openrouter")), /sk-own/);
  assert.equal(runtime.getProviders().some((provider) => provider.id === "mini-gateway"), false);
  assert.equal(await runtime.getAuth("anthropic").then((result) => result ?? null, () => null), null);
});
