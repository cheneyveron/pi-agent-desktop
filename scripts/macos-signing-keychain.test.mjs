import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSigningKeychain, securityWord } from "./macos-signing-keychain.mjs";

test("security stdin quoting preserves metacharacters and rejects command injection", () => {
  assert.equal(securityWord('a"b\\c $value;'), '"a\\"b\\\\c $value;"');
  for (const value of ["a\nb", "a\rb", "a\0b"]) assert.throws(() => securityWord(value));
});

test("isolated import keeps passwords off argv, restores search list and deletes certificate", () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-keychain-test-"));
  const calls = [];
  const execute = (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0, stdout: args.length === 3 ? '    "/original/nest.keychain-db"\n    "/original/login.keychain-db"\n' : "" };
  };
  try {
    const result = createSigningKeychain({ temp, certificate: Buffer.from("fixture").toString("base64"), password: "fixture-password", execute });
    assert.equal(existsSync(join(temp, "certificate.p12")), false);
    result.cleanup();
    assert.equal(calls.filter(c => c.args[0] === "-i").length, 4);
    for (const call of calls) assert.ok(!call.args.join(" ").includes("fixture-password"));
    assert.ok(calls.some(c => c.options.input?.includes('"-T" "/usr/bin/codesign"')));
    assert.ok(calls.some(c => c.options.input?.includes("set-key-partition-list")));
    assert.deepEqual(calls.at(-2).args, ["list-keychains", "-d", "user", "-s", "/original/nest.keychain-db", "/original/login.keychain-db"]);
    assert.deepEqual(calls.at(-1).args, ["delete-keychain", result.keychain]);
    assert.ok(!calls.some(c => c.args.includes("default-keychain")));
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("failed isolated import still restores search list and removes temporary p12", () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-keychain-test-"));
  const calls = [];
  const execute = (_command, args, options) => {
    calls.push(args);
    return { status: options.input?.includes('"import"') ? 1 : 0, stdout: '"/original/login.keychain-db"\n' };
  };
  try {
    assert.throws(() => createSigningKeychain({ temp, certificate: "", password: "fixture", execute }), /operation failed/);
    assert.equal(existsSync(join(temp, "certificate.p12")), false);
    assert.equal(calls.at(-1)[0], "delete-keychain");
    assert.equal(calls.at(-2)[0], "list-keychains");
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
