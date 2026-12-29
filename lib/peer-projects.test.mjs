import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { arrangeComputers, peerProjectRows, peerSessionTitle } = await jiti.import("./peer-projects.ts");

let clock = 0;
function session(overrides) {
  clock += 1;
  return {
    path: `/sessions/${overrides.id}.jsonl`,
    cwd: "/repo/alpha",
    created: "2026-01-01T00:00:00.000Z",
    modified: new Date(Date.UTC(2026, 0, 1, 0, clock)).toISOString(),
    messageCount: 2,
    firstMessage: `first of ${overrides.id}`,
    ...overrides,
  };
}
const ui = (extra = {}) => ({ version: 1, revision: 1, sessions: {}, projects: {}, ...extra });
const NONE = new Set();

test("a session is titled by its name, else its first words, else its id", () => {
  assert.equal(peerSessionTitle({ id: "0123456789abcdef", name: "Named", firstMessage: "hello" }), "Named");
  assert.equal(peerSessionTitle({ id: "0123456789abcdef", firstMessage: "x".repeat(80) }), "x".repeat(50));
  assert.equal(peerSessionTitle({ id: "0123456789abcdef" }), "0123456789ab");
});

test("another computer's projects come in its own order, pinned first, without what it archived", () => {
  const sessions = [
    session({ id: "a1", cwd: "/repo/alpha", name: "Alpha one" }),
    session({ id: "a2", cwd: "/repo/alpha", name: "Alpha two" }),
    session({ id: "b1", cwd: "/repo/beta", name: "Beta one" }),
    session({ id: "c1", cwd: "/repo/gamma", name: "Gamma one" }),
    session({ id: "d1", cwd: "/old/delta", name: "Delta one" }),
    session({ id: "chat1", cwd: "/home/.pi/chats/x", workspaceKind: "chat", name: "A chat" }),
  ];
  const state = ui({
    sessions: { a2: { archivedAt: 5 } },
    projects: { "/repo/gamma": { pinnedAt: 3, root: "/repo/gamma" } },
    projectOrder: ["/repo/beta", "/repo/alpha", "/repo/gamma"],
    archivedProjects: { "/old/delta": { archivedAt: 4, root: "/old/delta" } },
  });
  const rows = peerProjectRows(sessions, state, new Set(["b1"]));
  assert.deepEqual(rows.map((row) => [row.kind, row.key, row.name, row.sessions.map((s) => s.id), row.runningCount]), [
    ["chats", "chats", "", ["chat1"], 0],
    ["project", "/repo/gamma", "gamma", ["c1"], 0],
    ["project", "/repo/beta", "beta", ["b1"], 1],
    ["project", "/repo/alpha", "alpha", ["a1"], 0],
  ]);
  assert.equal(rows[0].root, null);
  assert.equal(rows[2].root, "/repo/beta");
  assert.equal(rows[2].sessions[0].running, true);

  // Before that computer's pins and order arrive, the list is still usable.
  assert.deepEqual(peerProjectRows(sessions, null, NONE).map((row) => row.key).sort(), ["/old/delta", "/repo/alpha", "/repo/beta", "/repo/gamma", "chats"]);
});

test("a title search keeps only matching sessions and drops projects left empty", () => {
  const sessions = [
    session({ id: "a1", cwd: "/repo/alpha", name: "Fix the parser" }),
    session({ id: "a2", cwd: "/repo/alpha", name: "Write docs" }),
    session({ id: "b1", cwd: "/repo/beta", name: "Deploy" }),
  ];
  assert.deepEqual(
    peerProjectRows(sessions, ui(), NONE, "  PARSER ").map((row) => [row.key, row.sessions.map((s) => s.id)]),
    [["/repo/alpha", ["a1"]]],
  );
  assert.deepEqual(peerProjectRows(sessions, ui(), NONE, "nothing matches"), []);
});

test("two folders of the same name are told apart, as on that computer", () => {
  const rows = peerProjectRows([session({ id: "a1", cwd: "/work/site" }), session({ id: "b1", cwd: "/play/site" })], ui(), NONE);
  const names = rows.map((row) => row.name);
  assert.equal(new Set(names).size, 2, names.join(" | "));
  for (const name of names) assert.match(name, /site/);
});

test("subagent runs and side chats stay under their parent; the family runs while any of them does", () => {
  const sessions = [
    session({ id: "root", cwd: "/repo/alpha", name: "Parent" }),
    session({ id: "child", cwd: "/repo/alpha", name: "Child", parentSessionId: "root", relation: { kind: "subagent", parentSessionId: "root", profile: "p", description: "d", status: "running" } }),
    session({ id: "side", cwd: "/repo/alpha", name: "Side", parentSessionId: "root", relation: { kind: "side", parentSessionId: "root" } }),
    session({ id: "run", cwd: "/repo/alpha", name: "Nightly", relation: { kind: "scheduled", taskId: "t", runId: "r" } }),
  ];
  const rows = peerProjectRows(sessions, ui(), new Set(["child"]));
  assert.deepEqual(rows.map((row) => row.sessions.map((s) => s.id)), [["root"]]);
  assert.equal(rows[0].sessions[0].running, true);
  assert.equal(rows[0].runningCount, 1);
  // Archiving the family root takes the whole family out.
  assert.deepEqual(peerProjectRows(sessions, ui({ sessions: { root: { archivedAt: 1 } } }), NONE).map((row) => row.sessions), [[]]);
});

test("computers are listed the same from every seat: the one the person sits at first, then by name", () => {
  const A = { id: "a".repeat(22), name: "MacBook", online: true };
  const B = { id: "b".repeat(22), name: "Mac mini", online: true };
  const C = { id: "c".repeat(22), name: "Server", online: false };
  const all = [C, A, B];
  const ids = (list) => list.map((computer) => computer.name);

  // This computer's own window: it comes first and needs no label.
  let placed = arrangeComputers(all, A.id, A.id);
  assert.deepEqual([ids(placed.before), ids(placed.after), placed.labelSelf], [[], ["Mac mini", "Server"], false]);
  // The Mac mini's page shown in the MacBook's window: same order, and its own projects are labelled.
  placed = arrangeComputers(all, B.id, A.id);
  assert.deepEqual([ids(placed.before), ids(placed.after), placed.labelSelf], [["MacBook"], ["Server"], true]);
  // On a phone nobody sits at a computer: by name, every one labelled.
  placed = arrangeComputers(all, B.id, null);
  assert.deepEqual([ids(placed.before), ids(placed.after), placed.labelSelf], [[], ["MacBook", "Server"], true]);
  // A computer that is not on the list yet draws the others after its own.
  placed = arrangeComputers([B, C], A.id, A.id);
  assert.deepEqual([ids(placed.before), ids(placed.after), placed.labelSelf], [[], ["Mac mini", "Server"], false]);
});
