// End to end through the encrypted relay with a device account, in Chromium and WebKit:
//   PI_WEB_DESKTOP_BUILD=1 node node_modules/next/dist/bin/next build --webpack
//   node e2e/relay-account.mjs [chromium|webkit ...]
// Starts two production Pi servers (two computers, each with its own agent dir),
// the relay, and the phone shell on its own static origin. The first computer
// starts a device account, the second joins it with the join token and is
// allowed on the first; a phone paired with the first then opens the second from
// the shell's menu, keeps each computer's app state apart, and is shut out of
// both when it is removed on either.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, devices, webkit } from "playwright";
import { createRelay } from "../relay/server.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const engines = process.argv.slice(2).length ? process.argv.slice(2) : ["chromium", "webkit"];
const ADMIN = "e2e-admin-token";
const out = process.env.E2E_SCREENSHOTS ?? join(root, "test-results", "relay-account");

const free = async () => {
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
};

function serveStatic(dir) {
  const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".png": "image/png", ".webmanifest": "application/manifest+json" };
  return createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    const relative = path.endsWith("/") ? `${path}index.html` : path;
    const file = normalize(join(dir, relative));
    if (!file.startsWith(dir + sep)) return res.writeHead(404).end();
    try {
      const body = readFileSync(file);
      res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
      res.end(body);
    } catch {
      res.writeHead(404).end("not found");
    }
  });
}

const step = (name) => console.log(`  ✓ ${name}`);

async function waitFor(check, what, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check().catch(() => null);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const dirs = [];
const temp = (name) => {
  const dir = mkdtempSync(join(tmpdir(), `pi-relay-account-${name}-`));
  dirs.push(dir);
  return dir;
};
const servers = [];
let relay;
let shellServer;
let failed = false;
let currentPage = null;
const logs = {};
const consoleLines = [];

/** One computer: a production Pi server with its own agent dir. */
async function computer(name) {
  const port = await free();
  const env = { ...process.env, NODE_ENV: "production", PI_WEB_DESKTOP_BUILD: "1", PI_CODING_AGENT_DIR: temp(name), PI_WEB_DISABLE_SCHEDULER: "1" };
  delete env.__NEXT_PRIVATE_ORIGIN;
  delete env.__NEXT_PRIVATE_STANDALONE_CONFIG;
  const child = spawn(process.execPath, [join(root, "node_modules/next/dist/bin/next"), "start", "-H", "127.0.0.1", "-p", String(port)], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  servers.push(child);
  logs[name] = "";
  child.stdout.on("data", (d) => { logs[name] += d; });
  child.stderr.on("data", (d) => { logs[name] += d; });
  const origin = `http://127.0.0.1:${port}`;
  await waitFor(() => fetch(`${origin}/api/relay`, { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok), `the Pi server of ${name}`);
  const api = (path, init) => fetch(`${origin}${path}`, { ...init, signal: AbortSignal.timeout(20_000) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  const post = (path, body) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const state = () => api("/api/relay").then((r) => r.body);
  return { name, api, post, state };
}

try {
  console.log("building the shell");
  const shellDir = temp("shell");
  const built = spawnSync(process.execPath, [join(root, "scripts", "build-relay-shell.mjs"), "--out", shellDir], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);

  console.log("starting the relay and the entry host");
  relay = createRelay({ adminToken: ADMIN, dataFile: join(temp("relay"), "agents.json") });
  const relayPort = await relay.listen(0, "127.0.0.1");
  shellServer = serveStatic(shellDir);
  const shellPort = await free();
  await new Promise((r) => shellServer.listen(shellPort, "127.0.0.1", r));
  const entry = `http://localhost:${shellPort}`;

  console.log("starting two Pi servers");
  const [laptop, mini] = await Promise.all([computer("laptop"), computer("mini")]);
  console.log("servers up");

  const configured = await laptop.api("/api/relay", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: `ws://127.0.0.1:${relayPort}`, entryUrl: entry, enabled: true, adminToken: ADMIN }),
  });
  assert.equal(configured.status, 200, JSON.stringify(configured.body));
  await waitFor(() => laptop.state().then((s) => s.status.state === "online"), "the laptop to come online");
  assert.equal((await laptop.state()).account.joined, false);
  assert.equal((await laptop.post("/api/relay/account", { action: "create", name: "Laptop" })).status, 200);
  const started = await laptop.state();
  assert.equal(started.account.joined, true);
  assert.deepEqual(started.account.desktops.map((d) => [d.name, d.self, d.online]), [["Laptop", true, true]]);
  assert.match(started.account.joinToken, /^pij1_/);
  step("the first computer started a device account");

  // The second computer has no relay settings and no admin token: the join token is all it gets.
  assert.equal((await mini.post("/api/relay/account", { action: "join", token: "pij1_not-a-token", name: "Mini" })).status, 400);
  assert.equal((await mini.post("/api/relay/account", { action: "join", token: started.account.joinToken, name: "Mini" })).status, 200);
  await waitFor(() => mini.state().then((s) => s.status.state === "waiting" && s.account.waiting), "the second computer to wait for approval");
  const request = await waitFor(() => laptop.state().then((s) => s.account.requests[0]), "the join request on the first computer");
  assert.equal(request.name, "Mini");
  assert.equal((await mini.state()).account.joined, false, "asking is not joining");
  assert.equal((await laptop.post(`/api/relay/account/requests/${request.id}`, { action: "approve" })).status, 200);
  await waitFor(() => mini.state().then((s) => s.status.state === "online" && s.account.joined), "the second computer to join");
  await waitFor(() => laptop.state().then((s) => s.account.desktops.length === 2 && s.account.desktops.every((d) => d.online)), "both computers online on the list");
  const laptopId = (await laptop.state()).status.agentId;
  const miniId = (await mini.state()).status.agentId;
  assert.notEqual(laptopId, miniId);
  step("the second computer joined with the join token after approval on the first");

  for (const engine of engines) {
    console.log(`[${engine}]`);
    const browser = await (engine === "webkit" ? webkit : chromium).launch();
    const context = await browser.newContext(engine === "webkit" ? { ...devices["iPhone 14"] } : { viewport: { width: 390, height: 844 }, isMobile: true });
    const page = await context.newPage();
    currentPage = page;
    page.on("console", (m) => consoleLines.push(`[${engine}] ${m.type()}: ${m.text()}`.slice(0, 240)));
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const phone = `${engine} phone`;

    const pairing = await laptop.post("/api/relay/pairing", {});
    assert.equal(pairing.status, 200);
    await page.goto(pairing.body.url);
    await page.locator("#pair-name").fill(phone);
    await page.locator("#pair-button").click();
    const pending = await waitFor(() => laptop.state().then((s) => s.pending[0]), "the pairing request");
    assert.equal((await laptop.post(`/api/relay/pairing/${pending.id}`, { action: "approve" })).status, 200);
    await page.frameLocator("#app-frame").getByText("New Session").first().waitFor({ timeout: 60_000 });
    await waitFor(() => mini.state().then((s) => s.devices.some((d) => d.name === phone)), "the phone to reach the second computer's list");
    step("a phone paired with one computer is on the list of both");

    const appFrame = () => page.frames().find((f) => f !== page.mainFrame());
    const fromPhone = (path, init) => appFrame().evaluate(async ([p, i]) => {
      const r = await fetch(p, i);
      return { status: r.status, body: await r.json().catch(() => null) };
    }, [path, init]);
    const openComputer = async () => (await fromPhone("/api/relay")).body.status.agentId;
    assert.equal(await openComputer(), laptopId);
    const laptopPushKey = (await fromPhone("/api/push/config")).body.publicKey;

    // The shell asks the computer it is connected to for the others, and shows them in its menu.
    await page.locator("#status").click();
    const choices = page.locator("#desktops button.desktop");
    await waitFor(async () => (await choices.count()) === 2, "both computers in the shell menu");
    assert.deepEqual(await choices.evaluateAll((buttons) => buttons.map((b) => [b.querySelector(".desktop-name").textContent, b.querySelector(".desktop-state").textContent])), [["Laptop", "This one"], ["Mini", "Online"]]);
    assert.equal(await page.locator("#status-text").innerText(), "Laptop", "with several computers the pill names the open one");
    await page.screenshot({ path: join(out, `${engine}-menu.png`) });
    step("the shell menu lists the computers of the account");

    // State the app keeps in the browser: a draft belongs to one computer, the theme to the phone.
    await appFrame().evaluate(() => {
      localStorage.setItem("pi-chat-draft-v2:e2e", "written on the laptop");
      localStorage.setItem("pi-theme", "dark");
      sessionStorage.setItem("pi-web:tab-open-session", "laptop-session");
    });
    await choices.nth(1).click();
    await page.frameLocator("#app-frame").getByText("New Session").first().waitFor({ timeout: 60_000 });
    assert.equal(await openComputer(), miniId, "the app now talks to the second computer");
    assert.equal((await fromPhone("/api/relay")).body.local, false);
    assert.deepEqual(await appFrame().evaluate(() => [localStorage.getItem("pi-chat-draft-v2:e2e"), localStorage.getItem("pi-theme"), sessionStorage.getItem("pi-web:tab-open-session")]), [null, "dark", null]);
    assert.equal(await page.locator("#status-text").innerText(), "Mini");
    assert.equal((await fromPhone("/api/push/config")).body.publicKey, laptopPushKey, "both computers hand the phone the same push key");
    assert.notEqual((await mini.api("/api/push/config")).body.publicKey, laptopPushKey, "the second computer's own browser keeps its own key");
    step("switched to the second computer: same phone key, its own app state, one push key");

    await appFrame().evaluate(() => localStorage.setItem("pi-chat-draft-v2:e2e", "written on the mini"));
    await page.reload();
    await page.frameLocator("#app-frame").getByText("New Session").first().waitFor({ timeout: 60_000 });
    assert.equal(await openComputer(), miniId, "a reload stays on the computer that was open");
    await page.locator("#status").click();
    await waitFor(async () => (await choices.count()) === 2, "both computers in the shell menu");
    await choices.nth(0).click();
    await page.frameLocator("#app-frame").getByText("New Session").first().waitFor({ timeout: 60_000 });
    assert.equal(await openComputer(), laptopId);
    assert.equal(await appFrame().evaluate(() => localStorage.getItem("pi-chat-draft-v2:e2e")), "written on the laptop", "the first computer's draft came back");
    step("switching back restores the first computer's state");

    // A phone cannot change who is on the account.
    assert.equal((await fromPhone("/api/relay/account", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "leave" }) })).status, 403);
    assert.equal((await fromPhone(`/api/relay/account/desktops/${miniId}`, { method: "DELETE" })).status, 403);
    assert.equal((await fromPhone("/api/relay/account/requests/anything", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "approve" }) })).status, 403);
    assert.equal((await fromPhone("/api/relay")).body.account.joinToken, undefined, "the join token never leaves the computer");
    step("the account stays local-only: a phone cannot join, remove or approve computers");

    assert.deepEqual(errors, [], `page errors: ${errors.join("; ")}`);
    // Removed on the second computer, shut out of the first as well.
    const deviceId = (await mini.state()).devices.find((d) => d.name === phone).id;
    assert.equal((await mini.api(`/api/relay/devices/${deviceId}`, { method: "DELETE" })).status, 200);
    await waitFor(() => laptop.state().then((s) => !s.devices.some((d) => d.name === phone)), "the removal to reach the first computer");
    await page.reload();
    await page.getByText("does not accept this phone").waitFor({ timeout: 30_000 });
    step("a phone removed on one computer is shut out of the other");

    await browser.close();
  }

  // Taking a computer off the account cuts it off at the relay and replaces the join token.
  const before = (await laptop.state()).account.joinToken;
  assert.equal((await laptop.api(`/api/relay/account/desktops/${miniId}`, { method: "DELETE" })).status, 200);
  await waitFor(() => mini.state().then((s) => s.status.state !== "online"), "the removed computer to drop off the relay");
  const after = await laptop.state();
  assert.deepEqual(after.account.desktops.map((d) => d.name), ["Laptop"]);
  assert.notEqual(after.account.joinToken, before);
  step("a removed computer is cut off and the join token is replaced");
  console.log("PASS");
} catch (error) {
  failed = true;
  console.error("FAIL:", error.stack ?? error.message);
  const state = await currentPage?.evaluate(() => ({
    screen: [...document.querySelectorAll(".screen, #screen-app")].filter((s) => !s.hidden).map((s) => s.id),
    status: document.getElementById("status")?.dataset.state + " " + document.getElementById("status-text")?.textContent,
    message: document.getElementById("message-text")?.textContent,
    desktops: [...document.querySelectorAll("#desktops button")].map((b) => b.textContent),
    frame: document.getElementById("app-frame")?.getAttribute("src"),
  })).catch((e) => `unavailable: ${e.message}`);
  console.error("shell state:", JSON.stringify(state));
  console.error(consoleLines.slice(-25).join("\n"));
  for (const [name, log] of Object.entries(logs)) console.error(`Pi server log of ${name} (tail):\n${log.split("\n").slice(-12).join("\n")}`);
} finally {
  for (const child of servers) child.kill();
  shellServer?.close();
  await relay?.close();
  // A server that was just killed may still be writing: retry instead of failing a passed run.
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  process.exitCode = failed ? 1 : 0;
}
