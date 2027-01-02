import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const {
  MAX_SHARED_PROFILE_BYTES,
  parseSharedSubagentsAnswer,
  parseSharedSubagentsDoc,
  SharedSubagents,
} = await jiti.import("./shared-subagents.ts");

const LAPTOP = "a".repeat(22);
const MINI = "b".repeat(22);
const SERVER = "c".repeat(22);

function group(t, names = { [LAPTOP]: "Laptop", [MINI]: "Mac mini" }, { modelsOn = true } = {}) {
  const world = { now: 1_800_000_000_000, id: "group-1", online: new Set(Object.keys(names)), members: new Set(Object.keys(names)), computers: {}, modelsOn, clockStep: 0 };
  for (const [id, name] of Object.entries(names)) {
    const dir = mkdtempSync(join(tmpdir(), "shared-subagents-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const files = {
      profiles: {},
      settings: { exists: false, mtime: 0, builtInEnabled: false, disabledBuiltIns: [] },
      writes: 0,
    };
    const snapshot = () => ({
      profiles: structuredClone(files.profiles),
      settings: structuredClone(files.settings),
    });
    const local = {
      read: snapshot,
      write: async (apply) => {
        files.writes += 1;
        for (const [key, value] of apply) {
          if (key.startsWith("profile:")) {
            const name = key.slice("profile:".length);
            if (value === null) delete files.profiles[name];
            else files.profiles[name] = { name, text: value, mtime: world.now };
          } else if (key === "setting:builtInEnabled") {
            files.settings.exists = true;
            files.settings.mtime = world.now;
            files.settings.builtInEnabled = value === true;
          } else if (key.startsWith("builtin:")) {
            const lower = key.slice("builtin:".length);
            files.settings.exists = true;
            files.settings.mtime = world.now;
            let names = [...files.settings.disabledBuiltIns];
            if (value === null) names = names.filter((entry) => entry.toLowerCase() !== lower);
            else if (!names.some((entry) => entry.toLowerCase() === lower)) names.push(value);
            files.settings.disabledBuiltIns = names;
          }
        }
      },
    };
    const computer = { id, name, dir, files, pokes: [], changes: [] };
    computer.deps = {
      dir,
      group: () => world.members.has(id)
        ? {
          id: world.id,
          self: id,
          name,
          peers: Object.values(world.computers).filter((other) => other.id !== id && world.members.has(other.id))
            .map((other) => ({ id: other.id, name: other.name, online: world.online.has(id) && world.online.has(other.id) })),
        }
        : null,
      fetchAnswer: async (peer) => {
        if (!world.online.has(peer) || !world.online.has(id)) return null;
        const target = world.computers[peer];
        if (target.noSubagentRoute) return null;
        const answer = await target.shared.answer();
        return target.garbled ?? JSON.parse(JSON.stringify(answer));
      },
      poke: (peer) => computer.pokes.push(peer),
      changed: (kind) => computer.changes.push(kind),
      defaultOnWhen: () => world.modelsOn,
      local,
      now: () => world.now,
    };
    computer.shared = new SharedSubagents(computer.deps);
    world.computers[id] = computer;
  }
  const round = async (computer) => {
    world.now += 3000;
    return computer.shared.sync(0);
  };
  const settle = async () => {
    for (let pass = 0; pass < 4; pass += 1) for (const computer of Object.values(world.computers)) if (world.members.has(computer.id)) await round(computer);
  };
  const setProfile = (computer, name, text, mtime) => {
    computer.files.profiles[name.toLowerCase()] = { name, text, mtime: mtime ?? world.now };
  };
  const setSettings = (computer, settings, mtime) => {
    computer.files.settings = { exists: true, mtime: mtime ?? world.now, builtInEnabled: false, disabledBuiltIns: [], ...settings };
  };
  return { world, round, settle, setProfile, setSettings, laptop: world.computers[LAPTOP], mini: world.computers[MINI], server: world.computers[SERVER] };
}

const profileText = (body, extra = "") => `---\ndescription: ${body}\ntools: read\n${extra}---\n\n${body} instructions\n`;

test("a group that already shares models starts sharing subagents, and the first round merges with the newest file winning", async (t) => {
  const { world, laptop, mini, settle, setProfile } = group(t);
  // Both were installed before the update: no subagent sharing state at all.
  setProfile(laptop, "reviewer", profileText("laptop reviewer"), 1_700_000_000_000);
  setProfile(laptop, "only-laptop", profileText("only laptop"), 1_700_000_000_100);
  setProfile(mini, "reviewer", profileText("mini reviewer newer"), 1_700_000_000_500);
  setProfile(mini, "only-mini", profileText("only mini"), 1_700_000_000_200);
  world.now = 1_800_000_000_000;

  assert.equal(laptop.shared.isOn(), false);
  assert.equal(laptop.shared.hasState(), false);
  await laptop.shared.sync(0);
  assert.equal(laptop.shared.isOn(), true, "the first round turns it on when Shared models is on");
  await settle();

  for (const computer of [laptop, mini]) {
    assert.equal(computer.shared.isOn(), true, computer.name);
    assert.equal(computer.files.profiles["only-laptop"].text, profileText("only laptop"), computer.name);
    assert.equal(computer.files.profiles["only-mini"].text, profileText("only mini"), computer.name);
    assert.equal(computer.files.profiles.reviewer.text, profileText("mini reviewer newer"), `${computer.name}: newest file wins`);
  }
  // The laptop's older reviewer was replaced and kept in the backup directory.
  const backupRoot = join(laptop.dir, "shared-subagents-replaced");
  assert.ok(existsSync(backupRoot), "backup directory exists");
  const backups = readdirSync(backupRoot);
  assert.equal(backups.length, 1);
  const backupDir = join(backupRoot, backups[0]);
  assert.equal(statSync(join(backupDir, "reviewer.md")).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(backupDir, "reviewer.md"), "utf8"), profileText("laptop reviewer"));
  assert.equal(existsSync(join(mini.dir, "shared-subagents-replaced")), false, "the computer with the newer file replaced nothing");
  // Nothing was deleted by the first round.
  for (const computer of [laptop, mini]) assert.deepEqual(Object.keys(computer.files.profiles).sort(), ["only-laptop", "only-mini", "reviewer"]);
});

test("first round can also start from the second computer, and maxConcurrent is not part of the set", async (t) => {
  const { laptop, mini, settle, setProfile, setSettings } = group(t);
  setProfile(mini, "mini-agent", profileText("mini"), 1_700_000_000_100);
  setSettings(mini, { builtInEnabled: true, disabledBuiltIns: ["explore"], maxConcurrent: 20 }, 1_700_000_000_100);
  await settle();
  assert.equal(laptop.shared.isOn(), true);
  assert.equal(laptop.files.profiles["mini-agent"].text, profileText("mini"));
  assert.equal(laptop.files.settings.builtInEnabled, true);
  assert.deepEqual(laptop.files.settings.disabledBuiltIns, ["explore"]);
  assert.equal("maxConcurrent" in laptop.files.settings, false, "machine concurrency never travels");
});

test("a newcomer with no state joins an existing set and adds what only it has, newer local conflict wins", async (t) => {
  const { world, laptop, mini, server, settle, setProfile } = group(t, { [LAPTOP]: "Laptop", [MINI]: "Mac mini", [SERVER]: "Server" });
  world.members.delete(SERVER);
  setProfile(laptop, "shared", profileText("set version"), 1_700_000_000_100);
  await laptop.shared.sync(0);
  await settle();
  world.members.add(SERVER);
  setProfile(server, "shared", profileText("server newer"), 1_700_000_000_900);
  setProfile(server, "server-only", profileText("server only"), 1_700_000_000_200);
  await settle();
  for (const computer of [laptop, mini, server]) {
    assert.equal(computer.files.profiles.shared.text, profileText("server newer"), computer.name);
    assert.equal(computer.files.profiles["server-only"].text, profileText("server only"), computer.name);
  }
});

test("a change on any computer reaches the others: added, replaced, removed; removals are items too", async (t) => {
  const { laptop, mini, round, settle, setProfile, setSettings } = group(t);
  setProfile(laptop, "writer", profileText("writer"));
  setSettings(laptop, { builtInEnabled: true, disabledBuiltIns: [] });
  await laptop.shared.sync(0);
  await settle();

  setProfile(mini, "writer", profileText("writer", "model: 9router/ds/deepseek-flash\n"));
  await round(mini);
  await round(laptop);
  assert.match(laptop.files.profiles.writer.text, /model: 9router\/ds\/deepseek-flash/);

  // Removing a profile on one computer removes it on the others.
  delete laptop.files.profiles.writer;
  await round(laptop);
  await round(mini);
  assert.equal(mini.files.profiles.writer, undefined);
  assert.ok(existsSync(join(mini.dir, "shared-subagents-replaced")), "the removed file was kept in a backup");

  // Re-adding after removal travels too.
  setProfile(mini, "writer", profileText("back again"));
  await settle();
  assert.equal(laptop.files.profiles.writer.text, profileText("back again"));

  // Which built-in profiles are off travels item by item, and re-enabling is a removal item.
  setSettings(mini, { builtInEnabled: true, disabledBuiltIns: ["explore"] });
  await settle();
  assert.deepEqual(laptop.files.settings.disabledBuiltIns, ["explore"]);
  setSettings(laptop, { builtInEnabled: true, disabledBuiltIns: ["explore", "plan"] });
  await settle();
  assert.deepEqual(mini.files.settings.disabledBuiltIns.sort(), ["explore", "plan"]);
  setSettings(mini, { builtInEnabled: true, disabledBuiltIns: ["plan"] });
  await settle();
  assert.deepEqual(laptop.files.settings.disabledBuiltIns, ["plan"]);
  setSettings(laptop, { builtInEnabled: false, disabledBuiltIns: ["plan"] });
  await settle();
  assert.equal(mini.files.settings.builtInEnabled, false);
});

test("two computers changing different things while apart both keep their change; same item later wins", async (t) => {
  const { world, laptop, mini, settle, setProfile } = group(t);
  setProfile(laptop, "one", profileText("one"));
  await laptop.shared.sync(0);
  await settle();

  world.online.delete(MINI);
  setProfile(laptop, "laptop-added", profileText("laptop added"));
  setProfile(mini, "mini-added", profileText("mini added"));
  setProfile(mini, "one", profileText("mini edited one"));
  await settle();
  world.online.add(MINI);
  await settle();
  for (const computer of [laptop, mini]) {
    assert.equal(computer.files.profiles["laptop-added"].text, profileText("laptop added"), computer.name);
    assert.equal(computer.files.profiles["mini-added"].text, profileText("mini added"), computer.name);
    assert.equal(computer.files.profiles.one.text, profileText("mini edited one"), computer.name);
  }

  world.online.delete(MINI);
  setProfile(laptop, "one", profileText("laptop newer one"), 2_000_000_000_000);
  await settle();
  world.online.add(MINI);
  setProfile(mini, "one", profileText("mini older one"), 1_999_999_000_000);
  await settle();
  // After sharing is on, the counter decides: the laptop's change stamped later.
  for (const computer of [laptop, mini]) assert.equal(computer.files.profiles.one.text, profileText("laptop newer one"), computer.name);
});

test("an old version that has no subagent sharing route neither breaks models nor makes new items disappear", async (t) => {
  const { laptop, mini, round, settle, setProfile } = group(t);
  // Mac mini is still on 0.9.11: it has no /api/subagents/shared and does not know subagent items.
  mini.noSubagentRoute = true;
  setProfile(laptop, "laptop-only", profileText("kept"), 1_700_000_000_100);
  await laptop.shared.sync(0);
  assert.equal(laptop.shared.isOn(), true);
  assert.match(laptop.shared.status().error, /Mac mini/);
  const before = readFileSync(join(laptop.dir, "shared-subagents.json"), "utf8");
  await round(laptop);
  await round(laptop);
  assert.equal(laptop.files.profiles["laptop-only"].text, profileText("kept"), "new computer keeps its items through rounds with an old peer");
  // Its state still holds the items (the old peer's silence is not a removal).
  assert.match(before, /profile:laptop-only/);
  assert.equal(laptop.shared.isOn(), true);

  // The old computer itself can keep using Shared models: the new subagent endpoint is separate.
  await settle();
  const doc = JSON.parse(readFileSync(join(laptop.dir, "shared-subagents.json"), "utf8"));
  assert.equal(doc.doc.items["profile:laptop-only"].value, profileText("kept"));
});

test("a newcomer with an older local copy of a profile the group removed does not bring it back", async (t) => {
  const { world, laptop, mini, server, round, settle, setProfile } = group(t, { [LAPTOP]: "Laptop", [MINI]: "Mac mini", [SERVER]: "Server" });
  world.members.delete(SERVER);
  setProfile(laptop, "old-one", profileText("old one"), 1_700_000_000_100);
  await laptop.shared.sync(0);
  await settle();
  delete laptop.files.profiles["old-one"];
  await round(laptop);
  await round(mini);
  assert.equal(mini.files.profiles["old-one"], undefined);
  // The server was away the whole time and still has an older copy.
  setProfile(server, "old-one", profileText("server stale copy"), 1_700_000_000_050);
  world.members.add(SERVER);
  await settle();
  assert.equal(server.files.profiles["old-one"], undefined, "the newer removal item wins on the newcomer");
  assert.ok(existsSync(join(server.dir, "shared-subagents-replaced")), "its old copy is kept in a backup");
});

test("turning sharing off stops it for the group; every computer keeps its files", async (t) => {
  const { laptop, mini, settle, setProfile } = group(t);
  setProfile(laptop, "keep-me", profileText("keep"));
  await laptop.shared.sync(0);
  await settle();
  await mini.shared.setSharing(false);
  await settle();
  for (const computer of [laptop, mini]) {
    assert.equal(computer.shared.isOn(), false, computer.name);
    assert.equal(computer.files.profiles["keep-me"].text, profileText("keep"), computer.name);
  }
  setProfile(laptop, "new-while-off", profileText("not shared"));
  await settle();
  assert.equal(mini.files.profiles["new-while-off"], undefined);
  // An explicit off is remembered: a first-round check does not turn it back on.
  worldModelsOnCheck();
  function worldModelsOnCheck() {
    for (const computer of [laptop, mini]) assert.equal(computer.shared.hasState(), true);
  }
});

test("incoming items are cleaned and bounded", () => {
  const item = (value, n = 3, by = LAPTOP) => ({ value, n, by });
  const answer = (items) => ({ v: 2, computer: "Laptop", doc: { on: item(true, 1), items, clock: 3 } });
  const parsed = parseSharedSubagentsAnswer(answer({
    "profile:good": item(profileText("good")),
    "profile:../escape": item("bad"),
    "profile:dir/name": item("bad"),
    "profile:dir\\name": item("bad"),
    "profile:..": item("bad"),
    "profile:": item("bad"),
    "profile:UPPER": item("bad"),
    "profile:too-big": item("x".repeat(MAX_SHARED_PROFILE_BYTES + 1)),
    "profile:with-nul": item("a\0b"),
    "setting:builtInEnabled": item(true),
    "builtin:explore": item("explore"),
    "builtin:../x": item("explore"),
    "builtin:explore2": item("Explore2"),
    "builtin:explore3": item("different"),
    unknown: item("x"),
  }));
  assert.ok(parsed);
  assert.deepEqual(Object.keys(parsed.doc.items).sort(), ["builtin:explore", "builtin:explore2", "profile:good", "setting:builtInEnabled"]);
  assert.equal(parseSharedSubagentsDoc({ on: item(true, 1), items: {}, clock: 1 }).on.value, true);
  assert.equal(parseSharedSubagentsAnswer({ v: 3 }), null);
  assert.equal(parseSharedSubagentsAnswer({ ...answer({}), doc: { ...answer({}).doc, on: { value: "yes", n: 1, by: LAPTOP } } }), null);
  // Too many profiles: the whole answer is refused rather than truncated.
  const many = {};
  for (let i = 0; i < 101; i += 1) many[`profile:p${i}`] = item(profileText(`p${i}`));
  assert.equal(parseSharedSubagentsAnswer(answer(many)), null);
});
