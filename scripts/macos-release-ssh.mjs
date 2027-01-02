// Trusted operator -> private LAN SSH. No public Actions runner, inbound tunnel,
// persistent runner registration, or credentials in argv / shell history.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { load as loadYaml } from "js-yaml";
import lockfile from "proper-lockfile";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
export function notaryKeyId(notes) {
  const keyId = /AuthKey_([A-Z0-9]{10})\.p8/.exec(notes)?.[1];
  assert.ok(keyId, "Canonical signing record is missing the notary key filename");
  return keyId;
}

export function parseMacOptions(args) {
  const options = { mode: "preflight" };
  for (const arg of args) {
    if (arg === "--build") options.mode = "build";
    else if (arg === "--verification-only") options.verificationOnly = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  assert.ok(!options.verificationOnly || options.mode === "build", "--verification-only requires --build");
  return options;
}

// This bootstrap is fixed operator code, not loaded from the remote checkout.
// Credentials arrive only over encrypted stdin and exist in memory, except the
// p8 which notarytool requires as a mode-0600 temporary file outside the payload.
export const remoteBootstrap = String.raw`
const fs = require('node:fs');
const cp = require('node:child_process');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', async () => {
  const request = JSON.parse(input); input = '';
  const key = request.temp + '/notary.p8';
  fs.writeFileSync(key, request.notaryKey, {mode: 0o600});
  const { createSigningKeychain } = await import('file://' + request.temp + '/source/scripts/macos-signing-keychain.mjs');
  let signing;
  try { signing = createSigningKeychain({temp:request.temp, ...request.certificate}); }
  catch { fs.unlinkSync(key); process.exitCode=1; console.error('Isolated signing keychain setup failed'); return; }
  const env = {...process.env, ...request.env, APPLE_API_KEY_PATH:key,
    MACOS_SOURCE_SHA:request.sha, PI_MACOS_SIGNING_KEYCHAIN:signing.keychain,
    PATH:'/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'};
  const child = cp.spawn('node', ['scripts/build-macos-release.mjs', ...request.flags],
    {cwd:request.temp + '/source', env, stdio:'inherit', detached:true});
  const cleanup = () => {try {signing.cleanup()} finally {try {fs.unlinkSync(key)} catch {}}};
  const stop = signal => {try {process.kill(-child.pid, signal)} catch {}};
  for (const signal of ['SIGINT','SIGTERM','SIGHUP']) process.on(signal, () => {stop(signal)});
  const timer = setTimeout(() => {
    stop('SIGTERM'); setTimeout(() => stop('SIGKILL'), 10_000).unref();
  }, request.flags.includes('--preflight') ? 90_000 : 80 * 60_000);
  timer.unref();
  child.on('error', () => {cleanup(); process.exitCode=1});
  child.on('exit', code => {clearTimeout(timer); cleanup(); process.exitCode=code ?? 1});
});
`;

export async function main(args) {
  const options = parseMacOptions(args);
  const run = (command, argv, { input, timeout = 60_000, capture = true, env = process.env } = {}) => {
    const result = spawnSync(command, argv, { cwd: root, env, input, encoding: "utf8", timeout,
      stdio: [input === undefined ? "ignore" : "pipe", capture ? "pipe" : "inherit", "inherit"] });
    if (result.error || result.status !== 0) throw new Error(`${command} failed (${result.error?.code ?? result.status})`);
    return result.stdout?.trim();
  };
  const git = (...args) => run("git", args);
  assert.equal(git("status", "--porcelain"), "", "Commit changes before sending source to the signing Mac");
  const sha = git("rev-parse", "HEAD");
  const tokenRecord = loadYaml(await readFile("/ssd/appdata/secrets/github_cheneyveron.yaml", "utf8"));
  const signing = loadYaml(await readFile("/ssd/appdata/secrets/pi-agent-desktop.yaml", "utf8"));
  const apple = loadYaml(await readFile("/ssd/appdata/secrets/nest-apple.yaml", "utf8"));
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || tokenRecord.pi_agent_telepi_pat;
  const api = async (path) => {
    const response = await fetch(`https://api.github.com/repos/cheneyveron/pi-agent-desktop${path}`, {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000),
    });
    assert.ok(response.ok, `GitHub preflight failed: HTTP ${response.status}`);
    return response.json();
  };
  // Preflight and explicitly nonpublishing verification may test a reviewed topic
  // commit, but production signing must be the exact remotely pushed main.
  if (options.mode === "build" && !options.verificationOnly) {
    assert.equal(git("branch", "--show-current"), "main", "Release builds require main");
    assert.equal((await api("/commits/main")).sha, sha, "Push main before a release build");
    const version = JSON.parse(await readFile(join(root, "src-tauri/pi-agent-desktop-package.json"), "utf8")).version;
    const releases = await api("/releases?per_page=100");
    assert.ok(!releases.some((release) => release.tag_name === `v${version}` && !release.draft), "Version already published; use --verification-only for a nonpublishing rebuild");
  }
  const unlock = await lockfile.lock(root, {
    lockfilePath: join(git("rev-parse", "--git-common-dir"), "macos-release-ssh.lock"), // spawnSync blocks Node heartbeats, so never steal a live bounded build.
    stale: 2 * 60 * 60_000,
  });
  let temp;
  let hostLocked = false;
  const output = resolve(process.env.MACOS_BUILD_OUTPUT || join(root, ".macos-builds", `${sha}-${options.mode}`));
  await mkdir(output, { recursive: true });
  const progress = async (phase) => {
    console.log(`[${new Date().toISOString()}] Mac mini: ${phase}`);
    await writeFile(join(output, "progress.json.tmp"), JSON.stringify({ sha, phase, mode: options.mode, updatedAt: new Date().toISOString() }));
    run("mv", [join(output, "progress.json.tmp"), join(output, "progress.json")]);
  };
  try {
    await progress("connecting");
    const ssh = (command, opts = {}) => run("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "macmini", command], opts);
    // A fixed host-wide lock also protects temporary keychain search-list edits.
    ssh("mkdir /tmp/pi-agent-desktop-signing.lock");
    hostLocked = true;
    temp = ssh("mktemp -d /tmp/pi-macos-release.XXXXXXXX");
    assert.match(temp, /^\/tmp\/pi-macos-release\.[A-Za-z0-9]+$/);
    // A fixed SSH host and strict generated path avoid command injection.
    ssh(`mkdir '${temp}/source'`);
    run("git", ["archive", "--format=tar", "-o", join(output, "source.tar"), sha]);
    run("scp", ["-q", join(output, "source.tar"), `macmini:${temp}/source.tar`]);
    ssh(`tar -xf '${temp}/source.tar' -C '${temp}/source' && rm '${temp}/source.tar'`);
    await progress(options.mode === "preflight" ? "preflight" : "building");
    const keyId = notaryKeyId(signing.apple_developer_id.notary_api_key);
    const payload = {
      temp, sha, flags: options.mode === "preflight" ? ["--preflight"] : options.verificationOnly ? ["--verification-only"] : [],
      certificate: {
        certificate: (await readFile(signing.apple_developer_id.p12_file)).toString("base64"),
        password: (await readFile(signing.apple_developer_id.p12_password_file, "utf8")).trimEnd(),
      },
      notaryKey: await readFile(`/ssd/appdata/secrets/pi-agent-desktop/apple/AuthKey_${keyId}.p8`, "utf8"),
      env: {
        TAURI_SIGNING_PRIVATE_KEY: signing.tauri_updater.private_key,
        TAURI_SIGNING_PRIVATE_KEY_PASSWORD: signing.tauri_updater.password || "",
        TAURI_UPDATER_PUBLIC_KEY: signing.tauri_updater.public_key,
        APPLE_API_KEY: keyId, APPLE_API_ISSUER: apple.asc_api.issuer_id,
        GITHUB_TOKEN: token,
      },
    };
    // Base64 here encodes static bootstrap code only, never a credential.
    const bootstrap = Buffer.from(remoteBootstrap).toString("base64");
    ssh(`node -e 'eval(Buffer.from("${bootstrap}","base64").toString())'`, {
      input: JSON.stringify(payload), capture: false, timeout: options.mode === "preflight" ? 120_000 : 85 * 60_000,
    });
    run("scp", ["-q", `macmini:${temp}/source/macos-build-evidence.json`, join(output, "macos-build-evidence.json")]);
    if (options.mode === "build") {
      const evidence = JSON.parse(await readFile(join(output, "macos-build-evidence.json"), "utf8"));
      assert.equal(evidence.sourceSha, sha);
      for (const artifact of evidence.artifacts) {
        // macOS canonicalizes /tmp to /private/tmp in process.cwd().
        const canonicalPath = artifact.path.replace(/^\/private\/tmp\//, "/tmp/");
        assert.ok(canonicalPath.startsWith(`${temp}/source/src-tauri/target/aarch64-apple-darwin/release/bundle/`));
        assert.ok(!canonicalPath.split("/").includes(".."), "Invalid artifact path");
        const name = artifact.path.split("/").at(-1);
        // scp remote paths contain product spaces; modern scp uses SFTP.
        run("scp", ["-q", `macmini:${artifact.path}`, join(output, name)], { timeout: 180_000 });
        const { sha256 } = await import("./build-macos-release.mjs");
        assert.equal(await sha256(join(output, name)), artifact.sha256, `Transfer checksum mismatch: ${name}`);
      }
    }
    await progress("verified-local-only");
    console.log(`Evidence and local artifacts: ${output}\nNo release uploaded, published, or installed.`);
  } catch (error) {
    await progress("failed");
    throw error;
  } finally {
    try {
      if (temp && /^\/tmp\/pi-macos-release\.[A-Za-z0-9]+$/.test(temp)) {
        run("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "macmini", `rm -rf '${temp}'`]);
      }
      if (hostLocked) run("ssh", ["-o", "BatchMode=yes", "macmini", "rmdir /tmp/pi-agent-desktop-signing.lock"]);
      run("rm", ["-f", join(output, "source.tar")]);
    } finally { await unlock(); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
