// End to end through the encrypted relay with a device account, in Chromium and WebKit:
//   PI_WEB_DESKTOP_BUILD=1 node node_modules/next/dist/bin/next build --webpack
//   node e2e/relay-account.mjs [chromium|webkit ...]
// Starts two production Pi servers (two computers, each with its own agent dir),
// the relay, and the phone shell on its own static origin. The first computer
// starts a device account, the second joins it with the join token and is
// allowed on the first; a phone paired with the first then opens the second from
// the shell's menu, keeps each computer's app state apart, and is shut out of
// both when it is removed on either. The desktop side: the first computer opens the
// second on a local port (what the app's backend menu loads), and a server without
// a window joins from PI_RELAY_JOIN_TOKEN.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, devices, webkit } from "playwright";
import { createRelay } from "../relay/server.mjs";
import { openSettingsSection } from "./settings-navigation.mjs";

// WebKit reports a ResizeObserver that could not deliver in one frame as a page error. It is a
// notice about layout timing, not an exception; the app's own error reporting drops it too
// (lib/telemetry/client.ts).
const isBrowserNotice = (message) => typeof message === "string" && message.startsWith("ResizeObserver loop");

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

/** End a Pi server and wait until it is gone, so nothing writes into a folder being removed. */
function stopServer(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
    const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
    child.once("exit", () => { clearTimeout(force); resolve(); });
    child.kill();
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
let openBrowser = null;
const logs = {};
const consoleLines = [];

/** One computer: a production Pi server with its own agent dir. */
async function computer(name, extraEnv = {}, seed = () => {}) {
  const port = await free();
  const dir = temp(name);
  // Before startup, so the first scan of the session catalogue sees it.
  seed(dir);
  const env = { ...process.env, NODE_ENV: "production", PI_WEB_DESKTOP_BUILD: "1", PI_CODING_AGENT_DIR: dir, PI_WEB_DISABLE_SCHEDULER: "1", ...extraEnv };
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
  return { name, api, post, state, origin, dir };
}

/** One project with one session, as pi writes them. */
function seedSession(agentDir, project, id, firstMessage) {
  const cwd = join(agentDir, project);
  mkdirSync(cwd, { recursive: true });
  const sessionDir = join(agentDir, "sessions", "e2e");
  mkdirSync(sessionDir, { recursive: true });
  const timestamp = "2026-08-23T00:00:00.000Z";
  const entries = [
    { type: "session", version: 3, id, timestamp, cwd },
    { type: "message", id: "m1", parentId: null, timestamp, message: { role: "user", content: firstMessage } },
    { type: "message", id: "m2", parentId: "m1", timestamp, message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
  ];
  writeFileSync(join(sessionDir, `2026-08-23T00-00-00-000Z_${id}.jsonl`), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

/** The first computer's models: a key, a sign-in with its refresh token, a provider of its own, a default. */
function seedModels(agentDir) {
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({
    openrouter: { type: "api_key", key: "sk-e2e-laptop" },
    anthropic: { type: "oauth", refresh: "REFRESH-E2E", access: "access-e2e", expires: Date.now() + 10 * 3_600_000 },
  }), { mode: 0o600 });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      "e2e-gateway": {
        baseUrl: "http://127.0.0.1:9/v1",
        api: "openai-completions",
        apiKey: "sk-gateway-laptop",
        models: [{ id: "e2e-model", name: "E2E model", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 }],
      },
    },
  }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "e2e-gateway", defaultModel: "e2e-model" }));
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
  const [laptop, mini] = await Promise.all([
    computer("laptop", {}, (dir) => { seedSession(dir, "proj-alpha", "laptop-s1", "Laptop first task"); seedModels(dir); }),
    computer("mini", {}, (dir) => seedSession(dir, "proj-beta", "mini-s1", "Mini first task")),
  ]);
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

  // What the desktop app's backend menu does: ask this computer's server for a local
  // address of the other computer, and load it in a window.
  assert.equal((await laptop.post(`/api/relay/peers/${"x".repeat(22)}`, {})).status, 404);
  assert.equal((await laptop.post(`/api/relay/peers/${laptopId}`, {})).status, 404, "a computer does not open itself");
  const opened = await laptop.post(`/api/relay/peers/${miniId}`, {});
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assert.equal(opened.body.name, "Mini");
  assert.match(opened.body.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal((await laptop.post(`/api/relay/peers/${miniId}`, {})).body.url, opened.body.url, "the same address every time");
  const throughLaptop = await fetch(`${opened.body.url}api/relay`).then((r) => r.json());
  assert.equal(throughLaptop.status.agentId, miniId);
  assert.equal(throughLaptop.local, false, "the second computer sees the first as a remote, not as its own window");
  assert.equal(throughLaptop.account.joinToken, undefined);
  step("the first computer reaches the second through a local port and the relay");

  // The same API call answered by the other computer: what the sidebar lists its sessions from.
  const forwarded = await laptop.api(`/api/relay/peers/${miniId}/x/api/sessions`);
  assert.equal(forwarded.status, 200, JSON.stringify(forwarded.body));
  assert.deepEqual(forwarded.body.sessions.map((session) => session.id), ["mini-s1"]);
  assert.equal((await laptop.api(`/api/relay/peers/${miniId}/x/api/sessions/ui-state`)).status, 200);
  assert.equal((await laptop.api(`/api/relay/peers/${miniId}/x/api/relay`)).status, 404, "no hop on to a third computer");
  assert.equal((await laptop.api(`/api/relay/peers/${miniId}/x/_next/static/x.js`)).status, 404, "only the API");
  assert.equal((await laptop.api(`/api/relay/peers/${"x".repeat(22)}/x/api/sessions`)).status, 404);
  // Forwarded, the call is a remote one there: what only the other computer's own window may do stays refused.
  const viaForward = await laptop.api(`/api/relay/peers/${miniId}/x/api/models/sharing`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on: true }) });
  assert.equal(viaForward.status, 403, JSON.stringify(viaForward.body));
  step("one computer answers API calls for another, as a remote and never for its relay routes");

  // One set of models for the group. It is turned on from the computer that has none of its own.
  const miniModels = () => mini.api(`/api/models?cwd=${encodeURIComponent(join(mini.dir, "proj-beta"))}`).then((r) => r.body);
  const hasGateway = (models) => models.modelList.some((model) => model.provider === "e2e-gateway" && model.id === "e2e-model");
  const sharing = (who) => who.api("/api/models/sharing").then((r) => r.body);
  const setSharing = (who, on) => who.api("/api/models/sharing", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on }) });
  const fileOf = (who, name) => existsSync(join(who.dir, name)) ? readFileSync(join(who.dir, name), "utf8") : "";
  const signedIn = (who) => who.api("/api/auth/providers").then((r) => r.body.oauthProviders.find((provider) => provider.id === "anthropic")?.loggedIn);
  assert.equal(hasGateway(await miniModels()), false);
  const ownProviders = (await mini.api("/api/auth/providers")).body;
  assert.equal(ownProviders.apiKeyProviders.find((provider) => provider.id === "openrouter")?.configured, false);
  assert.equal(ownProviders.oauthProviders.find((provider) => provider.id === "anthropic")?.loggedIn, false);
  assert.equal((await sharing(mini)).on, false);
  assert.deepEqual((await sharing(mini)).computers.map((c) => [c.name, c.online]), [["Laptop", true]]);
  // What the computers of a group tell each other is not for a page, here or through another computer.
  assert.equal((await laptop.api("/api/models/shared")).status, 404);
  assert.equal((await fetch(`${opened.body.url}api/models/shared`)).status, 404);
  assert.equal((await laptop.api(`/api/relay/peers/${miniId}/x/api/models/shared`)).status, 404);
  assert.equal((await laptop.post("/api/models/shared/sign-out", { provider: "anthropic" })).status, 404);
  assert.equal((await laptop.api(`/api/relay/peers/${miniId}/x/api/models/shared/store`)).status, 404);

  const turnedOn = await setSharing(mini, true);
  assert.equal(turnedOn.status, 200, JSON.stringify(turnedOn.body));
  assert.equal(turnedOn.body.on, true);
  // The first computer hears of it and adds what only it has; that reaches the second.
  await waitFor(async () => (await sharing(laptop)).on, "the first computer to hear that the group shares its models", 60_000);
  await waitFor(async () => hasGateway(await miniModels()), "the first computer's provider to reach the second", 60_000);
  assert.deepEqual((await miniModels()).defaultModel, { provider: "e2e-gateway", modelId: "e2e-model" });
  await waitFor(() => signedIn(mini), "the second computer to borrow the first one's sign-in", 60_000);
  // The settings show the group's key and the borrowed sign-in as this computer's state, without the secrets.
  const providers = (await mini.api("/api/auth/providers")).body;
  assert.equal(providers.apiKeyProviders.find((provider) => provider.id === "openrouter")?.configured, true);
  assert.doesNotMatch(JSON.stringify(providers), /sk-e2e-laptop|access-e2e/);
  assert.deepEqual((await sharing(mini)).borrowed, [{ provider: "anthropic", computer: "Laptop", online: true }]);
  assert.deepEqual((await sharing(laptop)).borrowed, []);
  // The group's key is in the second computer's own file; a sign-in never is, and its refresh token is nowhere.
  assert.match(fileOf(mini, "auth.json"), /sk-e2e-laptop/);
  assert.doesNotMatch(fileOf(mini, "auth.json"), /access-e2e|REFRESH-E2E/);
  assert.match(fileOf(mini, "pi-web/shared-models/sign-ins.json"), /access-e2e/);
  assert.doesNotMatch(fileOf(mini, "pi-web/shared-models/sign-ins.json") + fileOf(mini, "pi-web/shared-models.json"), /REFRESH-E2E/, "the refresh token stays on the computer that signed in");
  const shownConfig = (await mini.api("/api/models-config")).body;
  assert.ok(shownConfig.providers["e2e-gateway"], "the settings show the group's providers");
  assert.doesNotMatch(JSON.stringify(shownConfig), /sk-gateway-laptop/);
  // Either computer changes the set. On the second, through its settings: a key.
  assert.equal((await mini.post("/api/auth/api-key/openrouter", { apiKey: "sk-from-mini" })).status, 200);
  await waitFor(async () => /sk-from-mini/.test(fileOf(laptop, "auth.json")), "the key changed on the second computer to reach the first", 60_000);
  assert.match(fileOf(laptop, "auth.json"), /REFRESH-E2E/, "the first computer's sign-in is as it was");
  // On the first, straight in its files, as the pi CLI writes them.
  writeFileSync(join(laptop.dir, "settings.json"), JSON.stringify({ defaultProvider: "e2e-gateway", defaultModel: "e2e-model", defaultThinkingLevel: "low" }));
  await waitFor(async () => {
    await sharing(mini);
    return JSON.parse(fileOf(mini, "settings.json") || "{}").defaultThinkingLevel === "low";
  }, "the first computer's new default to reach the second", 60_000);
  step("the group shares one set of models: turned on and changed from either computer, sign-ins borrowed without a refresh token");

  for (const engine of engines) {
    console.log(`[${engine}]`);
    const browser = await (engine === "webkit" ? webkit : chromium).launch();
    openBrowser = browser;
    const context = await browser.newContext(engine === "webkit" ? { ...devices["iPhone 14"] } : { viewport: { width: 390, height: 844 }, isMobile: true });
    const page = await context.newPage();
    currentPage = page;
    page.on("console", (m) => consoleLines.push(`[${engine}] ${m.type()}: ${m.text()}`.slice(0, 240)));
    const errors = [];
    page.on("pageerror", (e) => isBrowserNotice(e.message) || errors.push(e.message));
    const phone = `${engine} phone`;

    // The desktop window of the first computer showing the second.
    {
      const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      // What the app's remote window sets before the page runs (src-tauri/src/backend.rs).
      await desktop.addInitScript((viewer) => {
        Object.defineProperty(window, "__PI_REMOTE_BACKEND__", { value: true });
        // The window also says which computer the person sits at (src-tauri/src/backend.rs).
        Object.defineProperty(window, "__PI_COMPUTER_HOST__", { value: Object.freeze({ viewer }) });
      }, laptopId);
      const view = await desktop.newPage();
      const viewErrors = [];
      view.on("pageerror", (e) => isBrowserNotice(e.message) || viewErrors.push(e.message));
      // The address the app claims to open its native menu: here it just must be asked for.
      // 204: the app swallows the navigation, so the page stays where it is.
      const asked = [];
      await view.route("https://pi-desktop.invalid/**", (route) => { asked.push(route.request().url()); return route.fulfill({ status: 204 }); });
      await view.goto(opened.body.url);
      await view.getByText("New Session").first().waitFor({ timeout: 60_000 });
      // The sidebar says whose sessions these are, and that row opens the switch menu.
      const switcher = view.locator(".sidebar-computer-row");
      await switcher.waitFor({ timeout: 30_000 });
      assert.equal((await switcher.innerText()).trim(), "Mini");
      const inView = (path, init) => view.evaluate(async ([p, i]) => {
        const r = await fetch(p, i);
        return { status: r.status, body: await r.json().catch(() => null) };
      }, [path, init]);
      assert.equal((await inView("/api/relay")).body.status.agentId, miniId);
      // An event stream through the port: the page stays live, not only its first load.
      const streamed = await view.evaluate(() => new Promise((resolve) => {
        const source = new EventSource("/api/agent/running/events");
        const done = (value) => { source.close(); resolve(value); };
        source.onopen = () => done("open");
        source.onerror = () => done("error");
        setTimeout(() => done("timeout"), 15_000);
      }));
      assert.equal(streamed, "open", "event streams open through the port");
      // Shown from another computer, the second computer's group settings stay its own.
      assert.equal((await inView("/api/relay/account", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "leave" }) })).status, 403);
      assert.equal((await inView(`/api/relay/peers/${laptopId}`, { method: "POST" })).status, 403);
      // One sidebar: the first computer's projects are listed here too. It is the computer
      // the person sits at, so it comes first and is not named; the second computer's are.
      const laptopProject = view.locator(`.sidebar-peer-project[data-computer="${laptopId}"]`).filter({ hasText: "proj-alpha" });
      await laptopProject.waitFor({ timeout: 30_000 });
      await laptopProject.getByText("Laptop first task").waitFor({ timeout: 30_000 });
      assert.equal(await laptopProject.locator(".sidebar-project-tree-computer").count(), 0);
      const miniProject = view.locator(".sidebar-project-tree-group:not(.sidebar-peer-project)").filter({ hasText: "proj-beta" });
      assert.equal((await miniProject.locator(".sidebar-project-tree-computer").innerText()).trim(), "Mini");
      assert.ok((await laptopProject.boundingBox()).y < (await miniProject.boundingBox()).y, "the computer the person sits at comes first");
      await view.screenshot({ path: join(out, `${engine}-desktop-peer.png`) });
      // Its session opens by asking the window for this computer's own window, at that session.
      await laptopProject.getByText("Laptop first task").click();
      await waitFor(async () => asked.some((url) => url.startsWith("https://pi-desktop.invalid/open-computer?")), "the window to be asked for the session", 10_000);
      const request = new URL(asked.find((url) => url.startsWith("https://pi-desktop.invalid/open-computer?")));
      assert.deepEqual([request.searchParams.get("id"), request.searchParams.get("path")], ["local", "/?session=laptop-s1"]);
      assert.deepEqual(viewErrors, [], `page errors in the desktop view: ${viewErrors.join("; ")}`);
      await switcher.click();
      await waitFor(async () => asked.includes("https://pi-desktop.invalid/backend-switcher"), "the switch menu to be asked for", 10_000);
      await desktop.close();
      step("a desktop window on the first computer shows the second computer's app, with both computers' projects");
    }

    // The first computer's own window: the second computer's projects sit in its sidebar.
    {
      const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await desktop.addInitScript(() => { Object.defineProperty(window, "__PI_COMPUTER_HOST__", { value: Object.freeze({}) }); });
      const view = await desktop.newPage();
      const viewErrors = [];
      view.on("pageerror", (e) => isBrowserNotice(e.message) || viewErrors.push(e.message));
      const asked = [];
      await view.route("https://pi-desktop.invalid/**", (route) => { asked.push(route.request().url()); return route.fulfill({ status: 204 }); });
      await view.goto(laptop.origin);
      await view.getByText("New Session").first().waitFor({ timeout: 60_000 });
      const miniProject = view.locator(`.sidebar-peer-project[data-computer="${miniId}"]`).filter({ hasText: "proj-beta" });
      await miniProject.waitFor({ timeout: 30_000 });
      await miniProject.getByText("Mini first task").waitFor({ timeout: 30_000 });
      assert.equal((await miniProject.locator(".sidebar-project-tree-computer").innerText()).trim(), "Mini");
      const ownProject = view.locator(".sidebar-project-tree-group:not(.sidebar-peer-project)").filter({ hasText: "proj-alpha" });
      await ownProject.waitFor({ timeout: 30_000 });
      assert.equal(await ownProject.locator(".sidebar-project-tree-computer").count(), 0, "this computer's own projects are not named");
      assert.ok((await ownProject.boundingBox()).y < (await miniProject.boundingBox()).y);
      // The section counts what it lists: this computer's project and the other one's.
      await waitFor(async () => (await view.locator(".sidebar-project-tree-title + .sidebar-project-tree-count").first().innerText()).trim() === "(2)", "the Projects count to include the other computer");
      await view.screenshot({ path: join(out, `${engine}-desktop-merged.png`) });
      await miniProject.getByText("Mini first task").click();
      // The row's + shows on hover, like on this computer's own projects.
      await miniProject.locator(".sidebar-project-tree-row").hover();
      await miniProject.locator(".sidebar-project-tree-action").click();
      await waitFor(async () => asked.length >= 2, "the window to be asked twice", 10_000);
      const requests = asked.map((url) => new URL(url)).map((url) => [url.pathname, url.searchParams.get("id"), url.searchParams.get("path")]);
      assert.deepEqual(requests, [
        ["/open-computer", miniId, "/?session=mini-s1"],
        ["/open-computer", miniId, `/?cwd=${encodeURIComponent(join(mini.dir, "proj-beta"))}`],
      ]);
      // Folding one of its projects is remembered like any other.
      await miniProject.locator(".sidebar-project-tree-row-main").click();
      await waitFor(async () => (await miniProject.locator(".sidebar-peer-session").count()) === 0, "the project to fold", 10_000);
      assert.equal((await miniProject.locator(".sidebar-project-tree-count").innerText()).trim(), "(1)");
      await miniProject.locator(".sidebar-project-tree-row-main").click();

      // Settings › General › Remote relay: one switch for the group's models, on, beside its explanation.
      const dialog = await openSettingsSection(view, "General");
      const modelsRow = dialog.locator(".relay-models");
      await modelsRow.scrollIntoViewIfNeeded();
      const toggle = modelsRow.getByRole("switch");
      assert.equal(await toggle.getAttribute("aria-checked"), "true");
      assert.equal(await toggle.isDisabled(), false, "any computer of the group may turn it off, in its own window");
      const rowBox = await modelsRow.boundingBox();
      const textBox = await modelsRow.locator(".settings-option-text").boundingBox();
      const titleBox = await modelsRow.locator(".settings-option-title").boundingBox();
      const toggleBox = await toggle.boundingBox();
      assert.ok(textBox.width > rowBox.width * 0.6, `the explanation is ${textBox.width}px wide in a row of ${rowBox.width}px`);
      assert.ok(titleBox.height < 30, `the title wraps: ${titleBox.height}px high`);
      assert.ok(toggleBox.x >= textBox.x + textBox.width - 1, "the switch sits beside its explanation");
      await view.screenshot({ path: join(out, `${engine}-settings-models.png`) });
      await view.keyboard.press("Escape");

      assert.deepEqual(viewErrors, [], `page errors in the first computer's window: ${viewErrors.join("; ")}`);
      await desktop.close();

      // A plain browser tab could show no other computer, so it lists none.
      const tab = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const plain = await tab.newPage();
      await plain.goto(laptop.origin);
      await plain.getByText("New Session").first().waitFor({ timeout: 60_000 });
      await plain.locator(".sidebar-project-tree-group").filter({ hasText: "proj-alpha" }).waitFor({ timeout: 30_000 });
      await plain.waitForTimeout(1500);
      assert.equal(await plain.locator(".sidebar-peer-project, .sidebar-peer-computer").count(), 0);
      await tab.close();
      step("the first computer's window lists the second computer's projects, named, and asks the window to open them");
    }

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

    // One sidebar on the phone too: nobody sits at a computer, so every project names its own.
    const frameUrls = [];
    page.on("framenavigated", (frame) => { if (frame !== page.mainFrame()) frameUrls.push(frame.url()); });
    const inApp = page.frameLocator("#app-frame");
    const phoneMini = inApp.locator(`.sidebar-peer-project[data-computer="${miniId}"]`).filter({ hasText: "proj-beta" });
    await phoneMini.waitFor({ state: "attached", timeout: 30_000 });
    await phoneMini.locator(".sidebar-peer-session").filter({ hasText: "Mini first task" }).waitFor({ state: "attached", timeout: 30_000 });
    assert.equal((await phoneMini.locator(".sidebar-project-tree-computer").textContent()).trim(), "Mini");
    const phoneOwn = inApp.locator(".sidebar-project-tree-group:not(.sidebar-peer-project)").filter({ hasText: "proj-alpha" });
    assert.equal((await phoneOwn.locator(".sidebar-project-tree-computer").textContent()).trim(), "Laptop");
    assert.equal((await fromPhone(`/api/relay/peers/${miniId}/x/api/models/shared`)).status, 404, "a phone gets no computer's keys");
    // A session of the other computer: the entry page switches to it and opens that session.
    await phoneMini.locator(".sidebar-peer-session").filter({ hasText: "Mini first task" }).evaluate((row) => row.click());
    await waitFor(async () => (await openComputer().catch(() => null)) === miniId, "the phone to switch to the second computer");
    assert.ok(frameUrls.some((url) => /[?&]session=mini-s1(?:&|$)/.test(url)), `the app opened at the session: ${frameUrls.join(" ")}`);
    assert.equal(await page.locator("#status-text").innerText(), "Mini");
    // Seen from the second computer, the first one's projects are the listed ones.
    await inApp.locator(`.sidebar-peer-project[data-computer="${laptopId}"]`).filter({ hasText: "proj-alpha" }).waitFor({ state: "attached", timeout: 30_000 });
    await page.screenshot({ path: join(out, `${engine}-phone-merged.png`) });
    // The page may ask only for computers of the list, and only for app pages.
    await page.evaluate(() => { window.__piShellOpenComputer("x".repeat(22), "/"); window.__piShellOpenComputer(42, "/"); });
    assert.equal(await openComputer(), miniId);
    await page.evaluate((id) => window.__piShellOpenComputer(id, "/api/relay"), laptopId);
    await waitFor(async () => (await openComputer().catch(() => null)) === laptopId, "the phone to switch back");
    await page.frameLocator("#app-frame").getByText("New Session").first().waitFor({ timeout: 60_000 });
    assert.ok(!frameUrls.some((url) => new URL(url).pathname.startsWith("/api/")), "a path that is not an app page opens the start page instead");
    step("the phone lists every computer's projects and opens a session on another computer");

    // A phone cannot change who is on the account.
    assert.equal((await fromPhone("/api/relay/account", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "leave" }) })).status, 403);
    assert.equal((await fromPhone(`/api/relay/account/desktops/${miniId}`, { method: "DELETE" })).status, 403);
    assert.equal((await fromPhone("/api/relay/account/requests/anything", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "approve" }) })).status, 403);
    assert.equal((await fromPhone("/api/relay")).body.account.joinToken, undefined, "the join token never leaves the computer");
    assert.equal((await fromPhone(`/api/relay/peers/${miniId}`, { method: "POST" })).status, 403, "a phone cannot open ports on a computer");
    assert.equal((await fromPhone("/api/models/sharing", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on: false }) })).status, 403, "nor turn the group's shared models on or off");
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

  // A sign-in the second computer borrows is the group's: signing out there signs out where it lives.
  assert.equal((await mini.post("/api/auth/logout/anthropic", {})).status, 200);
  assert.doesNotMatch(fileOf(laptop, "auth.json"), /REFRESH-E2E|access-e2e/);
  await waitFor(async () => !(await signedIn(mini)) && !(await signedIn(laptop)), "both computers to be signed out", 60_000);
  assert.deepEqual((await sharing(mini)).borrowed, []);
  // Turned off from the other computer, for the whole group. Each keeps the keys and models it has.
  assert.equal((await setSharing(laptop, false)).status, 200);
  await waitFor(async () => (await sharing(mini)).on === false, "the second computer to hear that the group stopped sharing", 60_000);
  assert.equal(hasGateway(await miniModels()), true, "what the set gave it stays its own");
  assert.equal(existsSync(join(mini.dir, "pi-web", "shared-models")), false);
  assert.doesNotMatch(fileOf(mini, "pi-web/shared-models.json"), /sk-/, "what it keeps of a set that is over holds no key");
  assert.equal((await mini.post("/api/auth/api-key/openrouter", { apiKey: "sk-mini-own" })).status, 200);
  await sharing(laptop);
  await new Promise((resolve) => setTimeout(resolve, 4000));
  assert.doesNotMatch(fileOf(laptop, "auth.json"), /sk-mini-own/, "nothing travels any more");
  step("signed out for the whole group from a borrowing computer; sharing stopped from the other, and each keeps its files");

  // A server without a window: the join token arrives in its environment, and it
  // still waits for a computer of the group to allow it.
  const before = (await laptop.state()).account.joinToken;
  const headless = await computer("server", { PI_RELAY_JOIN_TOKEN: before, PI_RELAY_COMPUTER_NAME: "Build server" });
  await waitFor(() => headless.state().then((s) => s.status.state === "waiting" && s.account.waiting), "the server to wait for approval");
  const asked = await waitFor(() => laptop.state().then((s) => s.account.requests.find((r) => r.name === "Build server")), "the server's join request");
  assert.equal((await laptop.post(`/api/relay/account/requests/${asked.id}`, { action: "approve" })).status, 200);
  await waitFor(() => headless.state().then((s) => s.status.state === "online" && s.account.joined), "the server to join");
  const serverId = (await headless.state()).status.agentId;
  const serverAddress = (await laptop.post(`/api/relay/peers/${serverId}`, {})).body.url;
  assert.notEqual(serverAddress, opened.body.url, "each computer has its own port");
  assert.equal((await fetch(`${serverAddress}api/relay`).then((r) => r.json())).status.agentId, serverId);
  step("a server joined from PI_RELAY_JOIN_TOKEN after approval, and the first computer shows it");

  // Taking a computer off the account cuts it off at the relay and replaces the join token.
  assert.equal((await laptop.api(`/api/relay/account/desktops/${miniId}`, { method: "DELETE" })).status, 200);
  await waitFor(() => mini.state().then((s) => s.status.state !== "online"), "the removed computer to drop off the relay");
  const after = await laptop.state();
  assert.deepEqual(after.account.desktops.map((d) => d.name), ["Laptop", "Build server"]);
  assert.notEqual(after.account.joinToken, before);
  const gone = await fetch(opened.body.url, { headers: { accept: "text/html" } });
  assert.equal(gone.status, 503);
  assert.match(await gone.text(), /no longer in this device group/);
  assert.equal((await laptop.post(`/api/relay/peers/${miniId}`, {})).status, 404);
  assert.equal((await fetch(`${serverAddress}api/relay`).then((r) => r.json())).status.agentId, serverId, "the computers still on the list are unaffected");
  step("a removed computer is cut off, its port answers no more, and the join token is replaced");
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
  // After a failure the browser is still open, and would keep this process alive.
  await openBrowser?.close().catch(() => {});
  await Promise.all(servers.map(stopServer));
  shellServer?.close();
  await relay?.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  process.exitCode = failed ? 1 : 0;
}
