import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

async function source(relativePath) {
  return readFile(new URL(relativePath, root), "utf8");
}

test("a native notification opens its session only when it is clicked", async () => {
  const [notify, appShell, rust, lib, capability, permissions] = await Promise.all([
    source("lib/desktop-notify.ts"),
    source("components/AppShell.tsx"),
    source("src-tauri/src/shell/notification.rs"),
    source("src-tauri/src/lib.rs"),
    source("src-tauri/capabilities/desktop-dialog.json"),
    source("src-tauri/permissions/desktop-shell.toml"),
  ]);

  // Posted through the shell, which reports clicks; the plugin's send cannot.
  assert.match(notify, /invoke\("show_session_notification"/);
  assert.doesNotMatch(notify, /plugin-notification/);
  assert.match(lib, /show_session_notification,/);
  assert.match(capability, /"allow-show-session-notification"/);
  assert.match(permissions, /commands\.allow = \["show_session_notification"\]/);

  // The event is emitted only for a click on the notification itself.
  assert.match(rust, /pub const NOTIFICATION_CLICKED_EVENT: &str = "pi-agent-notification-clicked";/);
  // macOS: one delegate for the whole app; only a click on the body counts.
  assert.match(rust, /impl NSUserNotificationCenterDelegate for ClickDelegate/);
  assert.match(rust, /NSUserNotificationActivationType::ContentsClicked/);
  assert.match(rust, /center\.removeDeliveredNotification\(notification\)/);
  assert.match(rust, /if !clicked \{\s*return;\s*\}/);
  // Windows and Linux: the toast library reports a click only to a waiting thread.
  assert.match(rust, /if wait_for_click\(&app, &title, &body\) \{\s*notification_clicked\(&app, session_id\)/);
  assert.match(rust, /\*response == NotificationResponse::Default/);
  assert.match(rust, /fn notification_clicked\(app: &AppHandle, session_id: Option<String>\)/);
  // No notification may start an unbounded waiter, and the waiters are capped:
  // unanswered notifications leaked a thread (and a main-thread poll) each.
  assert.doesNotMatch(rust, /wait_for_click\(true\)/);
  assert.doesNotMatch(rust, /\.wait_for_click\(/);
  assert.match(rust, /const MAX_CLICK_WAITERS: usize = \d+;/);
  assert.match(rust, /ClickWaiters::new\(MAX_CLICK_WAITERS\)/);
  assert.match(rust, /let Some\(slot\) = CLICK_WAITERS\.try_claim\(\) else \{/);
  assert.match(notify, /listen<string>\("pi-agent-notification-clicked"/);
  assert.match(appShell, /onDesktopNotificationClicked\(/);

  // Window focus is never taken as a click (it jumped to the session whenever
  // the user switched back to the app).
  assert.doesNotMatch(notify, /onFocusChanged/);
});
