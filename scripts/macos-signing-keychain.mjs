// Disposable project signing access. Never unlock or change ACLs on login/nest keys.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync, rmSync } from "node:fs";

export function securityWord(value) {
  assert.equal(typeof value, "string");
  assert.ok(!/[\r\n\0]/.test(value), "Invalid security input");
  return '"' + value.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
}

export function createSigningKeychain({ temp, certificate, password, execute = spawnSync }) {
  const keychain = `${temp}/signing.keychain-db`;
  const p12 = `${temp}/certificate.p12`;
  const keychainPassword = randomBytes(32).toString("hex");
  const run = (args, options = {}) => {
    const result = execute("/usr/bin/security", args, { encoding: "utf8", timeout: 30_000, ...options });
    // Never include security's output: interactive mode may echo secret input.
    assert.ok(!result.error && result.status === 0, "Isolated signing keychain operation failed");
    return result.stdout;
  };
  const original = run(["list-keychains", "-d", "user"]).split("\n").map(s => s.trim()).filter(Boolean).map(s => JSON.parse(s));
  const interactive = (command) => run(["-i"], { input: command + "\n", maxBuffer: 1024 * 1024 });
  const words = (...args) => args.map(securityWord).join(" ");
  const cleanup = () => {
    try { run(["list-keychains", "-d", "user", "-s", ...original]); }
    finally {
      try { run(["delete-keychain", keychain]); }
      finally { rmSync(p12, { force: true }); }
    }
  };
  try {
    writeFileSync(p12, Buffer.from(certificate, "base64"), { mode: 0o600 });
    // security's command interpreter receives passwords through stdin, not argv.
    interactive(words("create-keychain", "-p", keychainPassword, keychain));
    run(["set-keychain-settings", "-lut", "7200", keychain]);
    interactive(words("unlock-keychain", "-p", keychainPassword, keychain));
    interactive(words("import", p12, "-k", keychain, "-P", password, "-T", "/usr/bin/codesign"));
    interactive(words("set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", keychainPassword, keychain));
    // Tauri discovers identities through the user search list. Preserve and
    // restore it exactly; never change the default keychain or existing ACLs.
    run(["list-keychains", "-d", "user", "-s", keychain, ...original]);
    rmSync(p12, { force: true });
    return { keychain, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
