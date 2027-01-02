import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { parseSharedAnswer, SharedModels } = await jiti.import("./shared-models.ts");
const { parseSharedSubagentsAnswer, SharedSubagents } = await jiti.import("./shared-subagents.ts");

const NEW = "a".repeat(22);
const OLD = "b".repeat(22);
const key = (value) => ({ type: "api_key", key: value });
const profileText = (body) => `---\ndescription: ${body}\ntools: read\n---\n\n${body}\n`;

test("an old 0.9.11 computer ignores the new items, keeps its shared models, and the new computer never loses subagent profiles", async (t) => {
  const newDir = mkdtempSync(join(tmpdir(), "shared-mixed-new-"));
  const oldDir = mkdtempSync(join(tmpdir(), "shared-mixed-old-"));
  t.after(() => {
    rmSync(newDir, { recursive: true, force: true });
    rmSync(oldDir, { recursive: true, force: true });
  });
  let now = 1_800_000_000_000;
  const newFiles = { auth: { openrouter: key("sk-new") }, profiles: { reviewer: profileText("reviewer") } };
  const oldFiles = { auth: { openrouter: key("sk-old"), groq: key("gsk-old") } };

  // The old computer's shared-models answer: v2, only the model items it knows, no subagent fields.
  const oldModels = new SharedModels({
    dir: oldDir,
    group: () => ({
      id: "group-1",
      self: OLD,
      name: "Old Mac",
      peers: [{ id: NEW, name: "New Server", online: true }],
    }),
    fetchAnswer: async () => null,
    fetchStore: async () => null,
    local: {
      read: () => ({
        apiKeys: oldFiles.auth,
        signedIn: [],
        modelsJson: null,
        modelsStoreHash: null,
        settings: {},
      }),
      writeApiKeys: async (set, remove) => {
        for (const [provider, credential] of Object.entries(set)) oldFiles.auth[provider] = credential;
        for (const provider of remove) delete oldFiles.auth[provider];
      },
      writeModelsJson: () => {},
      writeModelsStore: () => {},
      writeSettings: async () => {},
      signIns: async () => ({}),
    },
    now: () => now,
  });

  // The old computer has no /api/subagents/shared route (404 -> null), only /api/models/shared.
  const newModels = new SharedModels({
    dir: join(newDir, "pi-web"),
    group: () => ({
      id: "group-1",
      self: NEW,
      name: "New Server",
      peers: [{ id: OLD, name: "Old Mac", online: true }],
    }),
    fetchAnswer: async () => JSON.parse(JSON.stringify(await oldModels.answer())),
    fetchStore: async () => null,
    local: {
      read: () => ({
        apiKeys: newFiles.auth,
        signedIn: [],
        modelsJson: null,
        modelsStoreHash: null,
        settings: {},
      }),
      writeApiKeys: async (set, remove) => {
        for (const [provider, credential] of Object.entries(set)) newFiles.auth[provider] = credential;
        for (const provider of remove) delete newFiles.auth[provider];
      },
      writeModelsJson: () => {},
      writeModelsStore: () => {},
      writeSettings: async () => {},
      signIns: async () => ({}),
    },
    now: () => now,
  });

  const newSubagents = new SharedSubagents({
    dir: join(newDir, "pi-web"),
    group: () => ({
      id: "group-1",
      self: NEW,
      name: "New Server",
      peers: [{ id: OLD, name: "Old Mac", online: true }],
    }),
    // Old version: route does not exist.
    fetchAnswer: async () => null,
    defaultOnWhen: () => newModels.isOn(),
    now: () => now,
    local: {
      read: () => ({
        profiles: { reviewer: { name: "reviewer", text: newFiles.profiles.reviewer, mtime: 1_700_000_000_000 } },
        settings: { exists: false, mtime: 0, builtInEnabled: false, disabledBuiltIns: [] },
      }),
      write: async () => {},
    },
  });

  // Shared models comes on first (0.9.11 already had it).
  await oldModels.setSharing(true);
  now += 3000;
  await newModels.sync(0);
  assert.deepEqual(newFiles.auth, { openrouter: key("sk-old"), groq: key("gsk-old") }, "old and new still share models");
  assert.equal(newModels.isOn(), true);

  // Shared subagents starts on because Shared models is on, and keeps its profiles through old-peer rounds.
  now += 3000;
  await newSubagents.sync(0);
  assert.equal(newSubagents.isOn(), true);
  assert.match(newSubagents.status().error, /Old Mac/);
  const before = readFileSync(join(newDir, "pi-web", "shared-subagents.json"), "utf8");
  for (let i = 0; i < 3; i += 1) {
    now += 3000;
    await newSubagents.sync(0);
  }
  assert.equal(readFileSync(join(newDir, "pi-web", "shared-subagents.json"), "utf8").includes("profile:reviewer"), true);
  assert.match(before, /profile:reviewer/);
  assert.deepEqual(parseSharedSubagentsAnswer(await newSubagents.answer()).doc.items["profile:reviewer"].value, profileText("reviewer"));

  // Old model changes still travel to the new computer and its model state does not gain/lose anything.
  oldFiles.auth.mistral = key("ms-old");
  now += 3000;
  await oldModels.sync(0);
  now += 3000;
  await newModels.sync(0);
  assert.equal(newFiles.auth.mistral?.key, "ms-old");
  assert.equal(newSubagents.isOn(), true);
});

test("the old models parser ignores item kinds it does not know without dropping the ones it does", () => {
  const item = (value, n = 3, by = NEW) => ({ value, n, by });
  const parsed = parseSharedAnswer({
    v: 2,
    computer: "New Server",
    doc: {
      on: item(true, 1),
      items: {
        "key:openrouter": item(key("sk-1")),
        "profile:reviewer": item(profileText("newer item kind")),
        "builtin:explore": item("explore"),
        "setting:builtInEnabled": item(true),
        default: item({ provider: "openrouter", model: "auto" }),
      },
      clock: 3,
    },
    signIns: {},
  });
  assert.deepEqual(Object.keys(parsed.doc.items).sort(), ["default", "key:openrouter"], "unknown new items are ignored, not refused");
  assert.equal(parsed.doc.items["key:openrouter"].value.key, "sk-1");
});
