import assert from "node:assert/strict";
import test from "node:test";
import { isPerDesktopKey, parseDesktopList, swapStorage } from "./desktops.ts";

const A = "a".repeat(32);
const B = "b".repeat(32);
const key = (c) => c.repeat(43);

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() { return map.size; },
    key: (index) => [...map.keys()][index] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    dump: () => Object.fromEntries(map),
  };
}

test("a computer's list is taken only when it lists itself", () => {
  const list = { self: A, desktops: [{ id: A, name: "Laptop", noiseKey: key("x"), online: true }, { id: B, name: " Mini ", noiseKey: key("y") }] };
  assert.deepEqual(parseDesktopList(list, A), [
    { id: A, name: "Laptop", noiseKey: key("x"), online: true },
    { id: B, name: "Mini", noiseKey: key("y"), online: false },
  ]);
  assert.equal(parseDesktopList(list, B), null, "an answer about another computer");
  assert.equal(parseDesktopList({ self: A, desktops: [{ id: B, name: "Mini", noiseKey: key("y") }] }, A), null, "a list without the computer that sent it");
  assert.equal(parseDesktopList({ self: A, desktops: [] }, A), null);
  assert.equal(parseDesktopList(null, A), null);
  assert.equal(parseDesktopList("<html>", A), null);
});

test("malformed entries are dropped, not repaired", () => {
  const list = {
    self: A,
    desktops: [
      { id: A, name: "", noiseKey: key("x") },
      { id: B, name: "Short key", noiseKey: "abc" },
      { id: "../../etc", name: "Bad id", noiseKey: key("z") },
      { id: A, name: "Duplicate", noiseKey: key("w") },
      null,
    ],
  };
  assert.deepEqual(parseDesktopList(list, A), [{ id: A, name: "Computer", noiseKey: key("x"), online: false }]);
});

test("switching sets one computer's state aside and keeps the phone's own settings", () => {
  const storage = memoryStorage({
    "pi-theme": "mist",
    "pi-locale": "zh-CN",
    "pi-chat-draft-v2:abc": "half a message",
    "pi-web:last-open-by-workspace": "{\"/repo\":\"abc\"}",
    "something-new": "1",
  });
  const fromA = swapStorage(storage, null);
  assert.deepEqual(fromA, {
    "pi-chat-draft-v2:abc": "half a message",
    "pi-web:last-open-by-workspace": "{\"/repo\":\"abc\"}",
    "something-new": "1",
  });
  assert.deepEqual(storage.dump(), { "pi-theme": "mist", "pi-locale": "zh-CN" });

  storage.setItem("pi-chat-draft-v2:xyz", "on the other computer");
  storage.setItem("pi-theme", "pine");
  const fromB = swapStorage(storage, fromA);
  assert.deepEqual(fromB, { "pi-chat-draft-v2:xyz": "on the other computer" });
  assert.equal(storage.getItem("pi-chat-draft-v2:abc"), "half a message");
  assert.equal(storage.getItem("pi-chat-draft-v2:xyz"), null);
  assert.equal(storage.getItem("pi-theme"), "pine", "a setting changed on one computer holds on the other");
});

test("a saved copy cannot overwrite the phone's own settings", () => {
  const storage = memoryStorage({ "pi-theme": "mist" });
  swapStorage(storage, { "pi-theme": "rose", "pi-chat-draft-v2:a": "x" });
  assert.equal(storage.getItem("pi-theme"), "mist");
  assert.equal(storage.getItem("pi-chat-draft-v2:a"), "x");
  assert.equal(isPerDesktopKey("pi-theme"), false);
  assert.equal(isPerDesktopKey("pi-web:tab-open-session"), true);
});
