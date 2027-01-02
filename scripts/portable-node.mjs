// macOS Homebrew Node may link libnode/ICU from Homebrew. Never ship that
// executable alone: use the matching official standalone distribution instead.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function nodeDistribution(version, arch) {
  assert.match(version, /^v\d+\.\d+\.\d+$/, "Require an exact stable Node version");
  assert.ok(["arm64", "x64"].includes(arch), "Unsupported macOS architecture");
  const name = `node-${version}-darwin-${arch}`;
  return { name, archive: `${name}.tar.gz`, base: `https://nodejs.org/dist/${version}/` };
}
export function officialChecksum(manifest, archive) {
  const matches = manifest.split(/\r?\n/).filter(line => line.slice(66) === archive && /^[a-f0-9]{64}  /.test(line));
  assert.equal(matches.length, 1, "Missing or ambiguous official Node checksum");
  return matches[0].slice(0, 64);
}
export function assertPortableDependencies(output) {
  const deps = output.trim().split("\n").slice(1).map(line => line.trim().split(" (", 1)[0]);
  assert.ok(deps.length, "otool returned no Node dependencies");
  for (const dep of deps) {
    assert.ok(dep.startsWith("/usr/lib/") || dep.startsWith("/System/Library/"), `Non-system Node dependency: ${dep}`);
  }
}
function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 180_000, maxBuffer: 2 * 1024 * 1024 });
  assert.ok(!result.error && result.status === 0, `${command} failed while staging portable Node`);
  return result.stdout.trim();
}
function download(url, path) {
  // Fixed HTTPS origin, bounded transfer, no credential environment in argv.
  run("curl", ["--fail", "--silent", "--show-error", "--location", "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "15", "--max-time", "120", "--output", path, url]);
}
export async function stagePortableMacNode(destination, { version = process.version, arch = process.arch, downloadFile = download, execute = run } = {}) {
  const { name, archive, base } = nodeDistribution(version, arch);
  const temp = await mkdtemp(join(tmpdir(), "pi-portable-node-"));
  try {
    const manifest = join(temp, "SHASUMS256.txt");
    const archivePath = join(temp, archive);
    await downloadFile(`${base}SHASUMS256.txt`, manifest);
    const expected = officialChecksum(await readFile(manifest, "utf8"), archive);
    await downloadFile(`${base}${archive}`, archivePath);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(archivePath)) hash.update(chunk);
    assert.equal(hash.digest("hex"), expected, "Official Node archive checksum mismatch");
    // Extract only the known executable, not an arbitrary archive tree.
    execute("tar", ["-xzf", archivePath, "-C", temp, `${name}/bin/node`]);
    const binary = join(temp, name, "bin", "node");
    assertPortableDependencies(execute("otool", ["-L", binary]));
    const runtime = JSON.parse(execute(binary, ["-p", "JSON.stringify({version:process.version,arch:process.arch})"]));
    assert.deepEqual(runtime, { version, arch }, "Official Node runtime version/architecture mismatch");
    await copyFile(binary, destination);
    await chmod(destination, 0o755);
    console.log(`Portable Node staged: ${archive} (SHA-256 ${expected})`);
    return { version, arch, archive, sha256: expected };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
