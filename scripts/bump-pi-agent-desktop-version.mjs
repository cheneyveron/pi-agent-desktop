import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  fetchRecentReleases,
  nextDesktopVersion,
  normalizeVersion,
  rootDir,
} from "./release-components.mjs";

const packagePath = join(rootDir, "src-tauri", "pi-agent-desktop-package.json");
const cargoPath = join(rootDir, "src-tauri", "Cargo.toml");
const lockPath = join(rootDir, "src-tauri", "Cargo.lock");
const desktopPackage = JSON.parse(await readFile(packagePath, "utf8"));
const current = normalizeVersion(desktopPackage.version);
const released = await fetchRecentReleases("cheneyveron/pi-agent-desktop", { allowMissing: true });
// The upstream desktop version this tree has merged (from upstream/main when that ref exists).
let upstream;
try {
  const text = execFileSync("git", ["show", "upstream/main:src-tauri/pi-agent-desktop-package.json"], { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const candidate = normalizeVersion(JSON.parse(text).version);
  execFileSync("git", ["merge-base", "--is-ancestor", "upstream/main", "HEAD"], { cwd: rootDir, stdio: "ignore" }); // only when merged
  upstream = candidate;
} catch {
  upstream = undefined;
}
const next = nextDesktopVersion(current, released.map((release) => release.version), upstream);

desktopPackage.version = next;
await writeFile(packagePath, `${JSON.stringify(desktopPackage, null, 2)}\n`);

const cargo = await readFile(cargoPath, "utf8");
await writeFile(cargoPath, cargo.replace(/^(version\s*=\s*")[^"]+("\s*)$/m, `$1${next}$2`));

const lock = await readFile(lockPath, "utf8");
await writeFile(
  lockPath,
  lock.replace(/(name = "pi-agent-desktop"\nversion = ")[^"]+("\n)/, `$1${next}$2`),
);
console.log(`pi-agent-desktop ${current} -> ${next}`);
