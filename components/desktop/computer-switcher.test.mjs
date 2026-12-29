import assert from "node:assert/strict";
import test from "node:test";

const { currentComputerName } = await import("./computer-switcher.ts");

test("the switcher row names this computer only when the group has others", () => {
  const laptop = { id: "a".repeat(22), name: "Laptop" };
  const mini = { id: "b".repeat(22), name: "Mac mini" };
  assert.equal(currentComputerName({ self: mini.id, desktops: [laptop, mini] }), "Mac mini");
  assert.equal(currentComputerName({ self: laptop.id, desktops: [laptop, mini] }), "Laptop");
  // On its own, off the relay, or a list that does not name it: no row.
  assert.equal(currentComputerName({ self: laptop.id, desktops: [laptop] }), null);
  assert.equal(currentComputerName({ self: "", desktops: [] }), null);
  assert.equal(currentComputerName({ self: "c".repeat(22), desktops: [laptop, mini] }), null);
  assert.equal(currentComputerName(null), null);
  assert.equal(currentComputerName({}), null);
});
