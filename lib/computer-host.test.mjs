import assert from "node:assert/strict";
import test from "node:test";

const { computerPath, detectComputerHost, openComputerUrl, OPEN_COMPUTER_URL } = await import("./computer-host.ts");

const A = "a".repeat(22);
const B = "b".repeat(22);

test("a request names a computer and an app page", () => {
  assert.equal(computerPath({}), "/");
  assert.equal(computerPath({ session: "abc-123" }), "/?session=abc-123");
  assert.equal(computerPath({ cwd: "/Users/me/a b&c" }), "/?cwd=%2FUsers%2Fme%2Fa%20b%26c");

  const url = new URL(openComputerUrl(A, B, "/?session=abc-123"));
  assert.equal(`${url.origin}${url.pathname}`, OPEN_COMPUTER_URL);
  assert.equal(url.searchParams.get("id"), B);
  assert.equal(url.searchParams.get("path"), "/?session=abc-123");
  // Back on the computer the person sits at: its own window, not a connection to itself.
  assert.equal(new URL(openComputerUrl(A, A, "/")).searchParams.get("id"), "local");
  // In this computer's own window the viewer is not named; another computer is asked for by id.
  assert.equal(new URL(openComputerUrl(undefined, B, "/")).searchParams.get("id"), B);
});

function fakeWindow(extra = {}) {
  const assigned = [];
  const target = { location: { assign: (url) => assigned.push(url) }, ...extra };
  if (!("parent" in target)) target.parent = target;
  return { target, assigned };
}

test("a plain browser tab can show no other computer", () => {
  assert.equal(detectComputerHost(fakeWindow().target), null);
});

test("the desktop window opens another computer by navigating to the reserved address", () => {
  const own = fakeWindow({ __PI_COMPUTER_HOST__: {} });
  const host = detectComputerHost(own.target);
  assert.equal(host.kind, "desktop");
  assert.equal(host.viewer, undefined);
  host.open(B, "/?session=s1");
  host.open("not an id", "/");
  assert.deepEqual(own.assigned, [openComputerUrl(undefined, B, "/?session=s1")]);

  // The window showing another computer knows where the person sits.
  const peer = fakeWindow({ __PI_COMPUTER_HOST__: { viewer: A } });
  const peerHost = detectComputerHost(peer.target);
  assert.equal(peerHost.viewer, A);
  peerHost.open(A, "/?session=s2");
  assert.equal(new URL(peer.assigned[0]).searchParams.get("id"), "local");
  // A viewer that is not an id is ignored.
  assert.equal(detectComputerHost(fakeWindow({ __PI_COMPUTER_HOST__: { viewer: "x'y" } }).target).viewer, undefined);
});

test("inside the phone's entry page, the page asks that page", () => {
  const calls = [];
  const parent = { __piShellOpenComputer: (id, path) => calls.push([id, path]) };
  const host = detectComputerHost(fakeWindow({ parent }).target);
  assert.equal(host.kind, "phone");
  assert.equal(host.viewer, null);
  host.open(B, "/?session=s1");
  host.open("bad id", "/");
  assert.deepEqual(calls, [[B, "/?session=s1"]]);

  // Framed by a page of another origin: reading its window throws.
  const foreign = new Proxy({}, { get() { throw new Error("cross-origin"); } });
  assert.equal(detectComputerHost(fakeWindow({ parent: foreign }).target), null);
  // Framed by a page without the function (an older entry page).
  assert.equal(detectComputerHost(fakeWindow({ parent: {} }).target), null);
});
