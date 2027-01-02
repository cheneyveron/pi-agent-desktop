import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { assertPortableDependencies, nodeDistribution, officialChecksum, stagePortableMacNode } from "./portable-node.mjs";

test("official distribution uses exact version/architecture and strict checksum entry", () => {
  assert.equal(nodeDistribution("v26.14.0", "arm64").archive, "node-v26.14.0-darwin-arm64.tar.gz");
  for (const [version, arch] of [["latest", "arm64"], ["v22.1.0/../", "x64"], ["v22.1.0", "ia32"]]) assert.throws(() => nodeDistribution(version, arch));
  const entry = `${"a".repeat(64)}  node.tar.gz`;
  assert.equal(officialChecksum(entry, "node.tar.gz"), "a".repeat(64));
  for (const text of ["", entry.replace("node.tar", "other.tar"), `${entry}\n${entry}`, entry.replace(/^a/, "g")]) assert.throws(() => officialChecksum(text, "node.tar.gz"));
});
test("Homebrew libnode, ICU and rpath dependencies fail closed", () => {
  const good = "node:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1)\n\t/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation (compatibility version 1)";
  assert.doesNotThrow(() => assertPortableDependencies(good));
  for (const dependency of ["@rpath/libnode.147.dylib", "/opt/homebrew/opt/icu4c/lib/libicu.dylib", "@executable_path/libnode.dylib"]) assert.throws(() => assertPortableDependencies(`node:\n\t${dependency} (compatibility version 1)`));
  assert.throws(() => assertPortableDependencies("node:"));
});
test("staging validates archive before extraction, validates runtime and cleans scratch on failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-node-test-"));
  try {
    for (const failure of ["checksum", "dependency", "version", null]) {
      let scratch;
      let extracted = false;
      const archive = "fixture archive";
      const hash = createHash("sha256").update(archive).digest("hex");
      const destination = join(dir, `node-${failure}`);
      const operation = stagePortableMacNode(destination, {
        version: "v26.14.0", arch: "arm64",
        downloadFile: async (url, path) => {
          scratch = dirname(path);
          assert.ok(url.startsWith("https://nodejs.org/dist/v26.14.0/"));
          await writeFile(path, url.endsWith(".txt") ? `${failure === "checksum" ? "0".repeat(64) : hash}  node-v26.14.0-darwin-arm64.tar.gz\n` : archive);
          if (url.endsWith(".tar.gz")) {
            // Fake extraction target for the injected command runner.
            const bin = join(scratch, "node-v26.14.0-darwin-arm64/bin");
            await mkdir(bin, { recursive: true });
            await writeFile(join(bin, "node"), "standalone node");
          }
        },
        execute: (command) => {
          if (command === "tar") { extracted = true; return ""; }
          if (command === "otool") return `node:\n\t${failure === "dependency" ? "@rpath/libnode.147.dylib" : "/usr/lib/libSystem.B.dylib"} (compatibility version 1)`;
          return JSON.stringify({ version: failure === "version" ? "v22.0.0" : "v26.14.0", arch: "arm64" });
        },
      });
      if (failure) {
        await assert.rejects(operation);
        await assert.rejects(readFile(destination), { code: "ENOENT" });
      } else {
        assert.equal((await operation).sha256, hash);
        assert.equal(await readFile(destination, "utf8"), "standalone node");
      }
      assert.equal(extracted, failure !== "checksum");
      await assert.rejects(readFile(join(scratch, "SHASUMS256.txt")), { code: "ENOENT" });
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test("macOS preparation stages official Node before the unchanged signing gate", async () => {
  const source = await readFile(new URL("./prepare-desktop.mjs", import.meta.url), "utf8");
  const mac = source.slice(source.indexOf('if (process.platform === "darwin")'), source.indexOf("return { binaryPath, triple }"));
  assert.match(mac, /await stagePortableMacNode\(binaryPath\)/);
  assert.doesNotMatch(mac.split("} else {")[0], /copyFile\(process.execPath/);
  assert.ok(source.indexOf("await bundleNodeRuntime()") < source.indexOf("await signDesktopResources("));
});
