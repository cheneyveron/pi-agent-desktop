import assert from "node:assert/strict";
import test from "node:test";

const { forwardablePeerPath, forwardedRequestHeaders, isServerOnlyPeerPath } = await import("./peer-forward.ts");

test("only another computer's API is forwarded, and never its relay or shared-models routes", () => {
  assert.equal(forwardablePeerPath(["api", "sessions"], ""), "/api/sessions");
  assert.equal(forwardablePeerPath(["api", "sessions", "ui-state"], "?a=1&b=2"), "/api/sessions/ui-state?a=1&b=2");
  assert.equal(forwardablePeerPath(["api", "agent", "running", "events"], "?"), "/api/agent/running/events");
  // Segments are encoded again, so a decoded slash cannot become a path separator.
  assert.equal(forwardablePeerPath(["api", "files", "a b"], ""), "/api/files/a%20b");

  for (const segments of [
    [], ["api"], ["", "api", "sessions"], ["_next", "static", "x.js"], ["api", "relay", "account"], ["api", "relay", "peers", "x", "x", "api", "sessions"],
    ["api", "..", "x"], ["api", ".", "x"], ["api", "a/b"], ["api", "a\\b"], ["api", "a?b"], ["api", "a#b"], ["api", "a\0b"], ["api", ""],
    ["api", "models", "shared"], ["api", "models", "shared", "store"], ["api", "Models", "Shared"],
  ]) {
    assert.equal(forwardablePeerPath(segments, ""), null, JSON.stringify(segments));
  }
  // Other model routes are ordinary API.
  assert.equal(forwardablePeerPath(["api", "models"], "?cwd=%2Fx"), "/api/models?cwd=%2Fx");
  assert.equal(forwardablePeerPath(["api", "models", "sharing"], ""), "/api/models/sharing");
});

test("the routes one server asks of another are recognised however the path is written", () => {
  for (const url of ["/api/models/shared", "/api/models/shared?x=1", "/api/models/shared/store", "/api//models///shared", "/api/models/%73hared", "/API/Models/Shared/", "/api/models/shared#x", "/api/models/%zz"]) {
    assert.equal(isServerOnlyPeerPath(url), true, url);
  }
  for (const url of ["/", "/api/models", "/api/models/sharedx", "/api/models/sharing", "/api/sessions?next=/api/models/shared", "/?session=abc"]) {
    assert.equal(isServerOnlyPeerPath(url), false, url);
  }
});

test("nothing of this computer's identity travels with a forwarded request", () => {
  const headers = new Headers({
    accept: "text/event-stream",
    "accept-language": "zh-CN",
    "content-type": "application/json",
    "last-event-id": "7",
    cookie: "session=secret",
    authorization: "Bearer secret",
    "x-pi-relay-mark": "forged",
    "x-pi-relay-peer": "AbCdEf0123456789",
    "x-pi-desktop-token": "secret",
    host: "127.0.0.1:38471",
    origin: "http://127.0.0.1:38471",
  });
  assert.deepEqual(forwardedRequestHeaders(headers), [
    ["accept", "text/event-stream"],
    ["accept-language", "zh-CN"],
    ["content-type", "application/json"],
    ["last-event-id", "7"],
  ]);
});
