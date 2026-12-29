// Standalone browser checks for the logo bridge the desktop shell injects into
// every window (desktop/backend-logo.js): what opens the computer switcher.
import assert from "node:assert/strict";
import { chromium } from "playwright";

const browser = await chromium.launch();
try {
  const logo = await browser.newPage();
  let requests = 0;
  await logo.route("https://pi-desktop.invalid/**", route => { requests++; return route.abort(); });
  await logo.route("https://remote.test/**", route => route.fulfill({ contentType: "text/html", body: '<a class="brand" href="/"><span>Remote logo</span></a>' }));
  await logo.addInitScript({ path: new URL("../desktop/backend-logo.js", import.meta.url).pathname });
  await logo.goto("https://remote.test/");
  const button = logo.getByRole("link", { name: "Switch computer" });
  await button.click();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(requests, 1);
  await logo.goto("https://remote.test/");
  await button.focus(); await logo.keyboard.press("Enter");
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(requests, 2);
  await logo.goto("https://remote.test/");
  await logo.locator(".brand").evaluate(element => element.remove());
  await logo.getByRole("button", { name: "Switch computer" }).waitFor({ state: "visible" });
  await logo.getByRole("button", { name: "Switch computer" }).click();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(requests, 3);
  await logo.route("https://settings.test/**", route => route.fulfill({ contentType: "text/html", body: '<head><meta charset="utf-8"><meta name="pi-backend-switcher" content="settings"></head><body><button data-backend-switcher>Mac mini</button></body>' }));
  await logo.goto("https://settings.test/");
  await logo.getByRole("button", { name: "Mac mini" }).click();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(requests, 4);
  await logo.goto("https://settings.test/");
  await logo.getByRole("button", { name: "Mac mini" }).evaluate(element => element.remove());
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await logo.getByRole("button", { name: "Switch computer" }).count(), 0, "settings-hosting pages get no floating fallback");
  console.log("Logo bridge browser checks passed.");
} finally {
  await browser.close();
}
