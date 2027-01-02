import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { localSubagentFiles } = await jiti.import("./shared-subagents.ts");
const { subagentProfileAvailability } = await jiti.import("./subagent-availability.ts");

test("local subagent files share only user-level profiles and group-relevant settings", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "subagents-local-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  const agents = join(agentDir, "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "reviewer.md"), "---\ndescription: Review\ntools: read\nmodel: 9router/ds/deepseek-flash\n---\n\nReview carefully.\n");
  writeFileSync(join(agents, "settings.json"), JSON.stringify({
    version: 1,
    builtInEnabled: true,
    disabledBuiltIns: ["Explore", "future-built-in"],
    maxConcurrent: 20,
    custom: "keep",
  }));
  const local = localSubagentFiles(() => agentDir);
  const snapshot = local.read();
  assert.deepEqual(Object.keys(snapshot.profiles), ["reviewer"]);
  assert.match(snapshot.profiles.reviewer.text, /model: 9router\/ds\/deepseek-flash/);
  assert.equal(snapshot.settings.builtInEnabled, true);
  assert.deepEqual(snapshot.settings.disabledBuiltIns, ["Explore", "future-built-in"]);

  // Apply a new profile, replace one, remove one, and change settings. maxConcurrent/unknown keys stay local.
  writeFileSync(join(agents, "old.md"), "old\n");
  await local.write(new Map([
    ["profile:new-agent", "---\ndescription: New\n---\nNew prompt\n"],
    ["profile:reviewer", "---\ndescription: Updated\n---\nUpdated prompt\n"],
    ["profile:old", null],
    ["setting:builtInEnabled", false],
    ["builtin:explore", null],
    ["builtin:plan", "Plan"],
  ]), { local: snapshot, backup: () => {} });
  assert.equal(readFileSync(join(agents, "new-agent.md"), "utf8"), "---\ndescription: New\n---\nNew prompt\n");
  assert.equal(readFileSync(join(agents, "reviewer.md"), "utf8"), "---\ndescription: Updated\n---\nUpdated prompt\n");
  assert.equal(existsSync(join(agents, "old.md")), false);
  const settings = JSON.parse(readFileSync(join(agents, "settings.json"), "utf8"));
  assert.equal(settings.builtInEnabled, false);
  assert.equal(settings.maxConcurrent, 20);
  assert.equal(settings.custom, "keep");
  assert.equal(settings.version, 1);
  assert.deepEqual(settings.disabledBuiltIns, ["future-built-in", "Plan"]);
  // Project profiles are outside this reader entirely.
  mkdirSync(join(agentDir, "repo", ".pi", "agents"), { recursive: true });
  writeFileSync(join(agentDir, "repo", ".pi", "agents", "project-only.md"), "project\n");
  assert.equal("project-only" in localSubagentFiles(() => join(agentDir, "repo")).read().profiles, false);
});

test("a profile that names missing resources is marked not fully usable, but still has a profile", () => {
  const dir = mkdtempSync(join(tmpdir(), "subagents-availability-"));
  try {
    const file = join(dir, "needs-things.md");
    writeFileSync(file, [
      "---",
      "description: Needs things",
      "model: missing-provider/model",
      "tools: read, frobnicate, mcp__other__search, ext:missing-ext",
      "load_skills: true",
      "skills: review, missing-skill",
      "mcp: on",
      "---",
      "",
      "Prompt",
    ].join("\n"));
    const profile = {
      name: "needs-things",
      displayName: "Needs things",
      description: "Needs things",
      systemPrompt: "Prompt",
      tools: ["read"],
      extensionTools: ["ext:missing-ext"],
      skills: ["review", "missing-skill"],
      loadSkills: true,
      loadExtensions: false,
      mcp: "on",
      model: "missing-provider/model",
      inheritContext: false,
      runInBackground: false,
      promptMode: "append",
      enabled: true,
      scope: "global",
      filePath: file,
    };
    const availability = subagentProfileAvailability(profile, {
      hasModel: (ref) => ref === "present/model",
      tools: new Set(["read", "bash", "edit", "write", "grep", "find", "ls"]),
      mcpServers: new Set(["docs"]),
      skills: new Set(["review"]),
      extensions: new Set(["present-ext"]),
    });
    assert.equal(availability.usable, false);
    assert.equal(availability.missing.model, "missing-provider/model");
    assert.deepEqual(availability.missing.tools.sort(), ["ext:missing-ext", "frobnicate"]);
    assert.deepEqual(availability.missing.mcpServers, ["other"]);
    assert.deepEqual(availability.missing.skills, ["missing-skill"]);

    const fine = subagentProfileAvailability({ ...profile, model: "present/model", name: "fine" }, {
      hasModel: () => true,
      tools: new Set(["read", "frobnicate"]),
      mcpServers: new Set(["other"]),
      skills: new Set(["review", "missing-skill"]),
      extensions: new Set(["missing-ext"]),
    });
    assert.equal(fine.usable, true);

    const noMcp = subagentProfileAvailability({
      ...profile, model: undefined, tools: ["read"], extensionTools: [], skills: undefined, filePath: undefined, mcp: "on",
    }, { hasModel: () => true, tools: new Set(["read"]), mcpServers: new Set() });
    assert.deepEqual(noMcp.missing.mcpServers, ["mcp"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
