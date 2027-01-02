import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { notaryKeyId, parseMacOptions, remoteBootstrap } from "./macos-release-ssh.mjs";
import { signingIdentity, validateMacHost, validateNotaryResult } from "./build-macos-release.mjs";

const valid = { platform: "darwin", arch: "arm64", sdk: "27.2", freeBytes: 64 * 1024 ** 3, identities: `1) hash "${signingIdentity}"` };
test("Mac gate rejects incompatible hosts and wrong identities", () => {
  validateMacHost(valid);
  for (const override of [{ platform: "linux" }, { arch: "x64" }, { sdk: "25.9" }, { sdk: "bad" }, { freeBytes: 39 * 1024 ** 3 }, { identities: '"Apple Development: test"' }]) {
    assert.throws(() => validateMacHost({ ...valid, ...override }));
  }
});
test("only an Accepted notarization with a submission id passes", () => {
  validateNotaryResult({ status: "Accepted", id: "submission" });
  for (const result of [{ status: "Invalid", id: "a" }, { status: "In Progress", id: "a" }, { status: "Accepted" }]) assert.throws(() => validateNotaryResult(result));
});
test("SSH defaults to preflight and verification must be explicit", () => {
  assert.deepEqual(parseMacOptions([]), { mode: "preflight" });
  assert.deepEqual(parseMacOptions(["--build", "--verification-only"]), { mode: "build", verificationOnly: true });
  for (const args of [["--verification-only"], ["--publish"], ["--host=attacker"]]) assert.throws(() => parseMacOptions(args));
});
test("remote bootstrap is valid JS, bounds its process group and removes the p8", () => {
  assert.doesNotThrow(() => new Function(remoteBootstrap));
  assert.match(remoteBootstrap, /mode: 0o600/);
  assert.match(remoteBootstrap, /unlinkSync\(key\)/);
  assert.match(remoteBootstrap, /process\.kill\(-child\.pid, signal\)/);
  assert.match(remoteBootstrap, /80 \* 60_000/);
  assert.match(remoteBootstrap, /detached:true/);
});
test("SSH transport cannot upload, publish or install; source is an exact clean archive", async () => {
  const transport = await readFile(new URL("./macos-release-ssh.mjs", import.meta.url), "utf8");
  assert.match(transport, /git\("status", "--porcelain"\)/);
  assert.match(transport, /"archive", "--format=tar"/);
  assert.match(transport, /api\("\/commits\/main"\)/);
  assert.match(transport, /Version already published/);
  assert.match(transport, /Transfer checksum mismatch/);
  assert.doesNotMatch(transport, /gh release (upload|edit|create)|\/Applications\//);
});
test("existing release matrix and whole-matrix publish gate remain unchanged during staged migration", async () => {
  const workflow = await readFile(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  assert.match(workflow, /runner: macos-26/);
  assert.match(workflow, /runner: ubuntu-24\.04/);
  assert.match(workflow, /runner: windows-latest/);
  assert.match(workflow, /manifest:[\s\S]*?needs: build/);
  assert.doesNotMatch(workflow, /self-hosted/);
});

test("canonical notary notes resolve only a strict key filename, not a free-form path", () => {
  assert.equal(notaryKeyId("apple/AuthKey_ABCD123456.p8 (team API key; notes)"), "ABCD123456");
  for (const text of ["../../password", "AuthKey_short.p8", "no key"]) assert.throws(() => notaryKeyId(text));
});

test("headless SSH uses hosted CI DMG presentation without bypassing notarization", async () => {
  const source = await readFile(new URL("./build-macos-release.mjs", import.meta.url), "utf8");
  assert.match(source, /process\.env\.CI = "true"/);
  assert.match(source, /delete process\.env\.TAURI_BUNDLER_DMG_IGNORE_CI/);
  assert.match(source, /validateNotaryResult\(result\)/);
  assert.match(source, /"spctl", \["--assess"/);
});

test("codesign team requirement is explicitly inline, never interpreted as a filename", async () => {
  const source = await readFile(new URL("./build-macos-release.mjs", import.meta.url), "utf8");
  assert.ok(source.includes(`"-R", '=anchor apple generic and certificate leaf[subject.OU] = "4635NH2359"'`));
});
