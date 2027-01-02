// Local-only signing primitive. It never uploads, tags, publishes, or installs.
// The SSH transport gives this a disposable source tree, never a developer checkout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { configureUpdaterPublicKey } from "./configure-updater-public-key.mjs";

export const signingIdentity = "Developer ID Application: Solidtensor Inc. (4635NH2359)";
export function validateMacHost({ platform, arch, sdk, freeBytes, identities }) {
  assert.equal(platform, "darwin", "A real Mac is required");
  assert.equal(arch, "arm64", "Apple Silicon is required");
  assert.ok(Number(sdk.split(".")[0]) >= 26, "macOS SDK 26 or newer is required");
  assert.ok(freeBytes >= 40 * 1024 ** 3, "Keep at least 40 GiB free before building");
  assert.ok(identities.includes(`\"${signingIdentity}\"`), "Expected Developer ID identity is missing");
}
export function validateNotaryResult(result) {
  assert.equal(result.status, "Accepted", `Notarization did not succeed: ${result.status}`);
  assert.ok(typeof result.id === "string" && result.id, "Missing notarization submission id");
}
export async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function buildMacRelease({ root, preflight = false, verificationOnly = false, sourceSha }) {
  root = resolve(root);
  assert.match(sourceSha, /^[a-f0-9]{40}$/, "An exact source commit is required");
  const run = (command, args = [], { capture = false, timeout = 30 * 60_000 } = {}) => {
    console.log(`[${new Date().toISOString()}] ${command} ${args[0] ?? ""}`);
    const result = spawnSync(command, args, {
      cwd: root, env: process.env, encoding: "utf8", timeout,
      stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    });
    if (result.error || result.status !== 0) throw new Error(`${command} failed (${result.error?.code ?? result.status})`);
    return result.stdout?.trim();
  };
  const sdk = run("xcrun", ["--sdk", "macosx", "--show-sdk-version"], { capture: true });
  const freeBytes = Number(run("df", ["-k", root], { capture: true }).split("\n").at(-1).trim().split(/\s+/)[3]) * 1024;
  const signingKeychain = process.env.PI_MACOS_SIGNING_KEYCHAIN;
  assert.ok(signingKeychain, "Isolated signing keychain is required");
  const identities = run("security", ["find-identity", "-v", "-p", "codesigning", signingKeychain], { capture: true });
  validateMacHost({ platform: process.platform, arch: process.arch, sdk, freeBytes, identities });
  for (const name of ["TAURI_SIGNING_PRIVATE_KEY", "TAURI_UPDATER_PUBLIC_KEY", "APPLE_API_KEY", "APPLE_API_ISSUER", "APPLE_API_KEY_PATH"]) {
    assert.ok(process.env[name], `Missing ${name}`);
  }
  process.env.APPLE_SIGNING_IDENTITY = signingIdentity;
  process.env.PI_AGENT_DESKTOP_UPDATER_PUBLIC_KEY = process.env.TAURI_UPDATER_PUBLIC_KEY;
  process.env.PAYLOAD_CANARY = "1";
  // Match hosted Actions: avoid Finder/AppleScript DMG layout over headless SSH.
  // This affects presentation only; all signing, notarization and assessments stay required.
  process.env.CI = "true";
  delete process.env.TAURI_BUNDLER_DMG_IGNORE_CI;
  // Notary authentication is checked even in preflight; no submission is made.
  const notaryArgs = ["--key", process.env.APPLE_API_KEY_PATH, "--key-id", process.env.APPLE_API_KEY, "--issuer", process.env.APPLE_API_ISSUER];
  run("xcrun", ["notarytool", "history", ...notaryArgs, "--output-format", "json"], { capture: true, timeout: 60_000 });
  run("cargo", ["--version"], { capture: true });
  // Exercise noninteractive private-key access, not just certificate listing.
  // This copy is disposable; no system binary or installed app is modified.
  const probe = join(root, "signing-probe");
  await copyFile("/usr/bin/true", probe);
  try {
    run("codesign", ["--force", "--timestamp", "--options", "runtime", "--sign", signingIdentity, "--keychain", signingKeychain, probe], { timeout: 45_000 });
    run("codesign", ["--verify", "--strict", probe], { timeout: 15_000 });
  } finally { await rm(probe, { force: true }); }
  await configureUpdaterPublicKey({ publicKey: process.env.TAURI_UPDATER_PUBLIC_KEY, configPath: join(root, "src-tauri/tauri.conf.json") });
  const evidence = { schema: 1, sourceSha, mode: preflight ? "preflight" : verificationOnly ? "verification-only" : "release-build", sdk, identity: signingIdentity, signingAccess: "isolated-keychain", startedAt: new Date().toISOString() };
  if (!preflight) {
    run("npm", ["ci"]);
    run("npm", ["run", "release:manifest"]);
    // A verification rebuild of an already published version must not bypass
    // the existing version gate for a future release build.
    if (!verificationOnly) run("npm", ["run", "release:verify"]);
    run("npm", ["run", "desktop:prepare"]);
    run("npm", ["run", "desktop:verify"]);
    run("cargo", ["test", "--release", "--manifest-path", "src-tauri/Cargo.toml", "--lib", "--target", "aarch64-apple-darwin"]);
    run("npm", ["exec", "--", "tauri", "build", "--target", "aarch64-apple-darwin"]);
    const bundle = join(root, "src-tauri/target/aarch64-apple-darwin/release/bundle");
    const exactlyOne = async (dir, suffix) => {
      const names = (await readdir(join(bundle, dir))).filter((name) => name.endsWith(suffix));
      assert.equal(names.length, 1, `Expected exactly one ${suffix}`);
      return join(bundle, dir, names[0]);
    };
    const app = await exactlyOne("macos", ".app");
    const dmg = await exactlyOne("dmg", ".dmg");
    run("codesign", ["--verify", "--deep", "--strict", app]);
    run("codesign", ["--verify", "-R", '=anchor apple generic and certificate leaf[subject.OU] = "4635NH2359"', app]);
    run("xcrun", ["stapler", "validate", app]);
    run("spctl", ["--assess", "--type", "execute", app]);
    const result = JSON.parse(run("xcrun", ["notarytool", "submit", dmg, ...notaryArgs, "--wait", "--timeout", "45m", "--output-format", "json"], { capture: true, timeout: 46 * 60_000 }));
    validateNotaryResult(result);
    evidence.dmgNotarizationId = result.id;
    run("xcrun", ["stapler", "staple", dmg]);
    run("xcrun", ["stapler", "validate", dmg]);
    run("spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", dmg]);
    evidence.artifacts = [];
    for (const [dir, suffix] of [["dmg", ".dmg"], ["macos", ".app.tar.gz"], ["macos", ".app.tar.gz.sig"]]) {
      const path = await exactlyOne(dir, suffix);
      evidence.artifacts.push({ path, sha256: await sha256(path) });
    }
    evidence.components = JSON.parse(await readFile(join(root, "src-tauri/resources/component-versions.json"), "utf8"));
  }
  evidence.finishedAt = new Date().toISOString();
  await writeFile(join(root, "macos-build-evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  return evidence;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const flags = new Set(process.argv.slice(2));
  for (const flag of flags) assert.ok(["--preflight", "--verification-only"].includes(flag), `Unknown flag: ${flag}`);
  await buildMacRelease({ root: process.cwd(), sourceSha: process.env.MACOS_SOURCE_SHA, preflight: flags.has("--preflight"), verificationOnly: flags.has("--verification-only") });
}
