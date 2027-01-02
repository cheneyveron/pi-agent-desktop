//! Native notifications that report a click on their body.
//!
//! The notification plugin's `show()` is fire-and-forget on desktop, so the UI
//! never learns that a notification was clicked. A click here brings the main
//! window forward and emits [`NOTIFICATION_CLICKED_EVENT`] with the session the
//! notification is about. Dismissing it or letting it expire does nothing.
//!
//! Nothing here may wait on a notification without a bound. Up to 0.9.10 every
//! notification got a thread that blocked until the user clicked or dismissed
//! it. On a computer nobody sits at, that never happens: after three days one
//! shell held 77 such threads, and on macOS each of them also had a 0.5 s timer
//! on the main thread asking Notification Center for every delivered
//! notification (a quarter to a half of a core).
//!
//! - macOS: no waiting at all. The notification carries its session, and one
//!   delegate for the whole app is told about clicks ([`macos`]).
//! - Windows and Linux: the toast library only reports a click to a thread that
//!   waits for it, so at most [`MAX_CLICK_WAITERS`] notifications are waited on
//!   at a time ([`ClickWaiters`]). One posted beyond that is still shown; a
//!   click on it just is not reported.

use tauri::{AppHandle, Emitter};

use crate::logging::desktop_log;

/// Emitted with the clicked notification's session id.
pub const NOTIFICATION_CLICKED_EVENT: &str = "pi-agent-notification-clicked";

#[tauri::command]
pub fn show_session_notification(
    app: AppHandle,
    title: String,
    body: String,
    session_id: Option<String>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        macos::show(&app, title, body, session_id)
    }
    #[cfg(not(target_os = "macos"))]
    {
        waited::show(app, title, body, session_id)
    }
}

/// The user clicked a notification: bring the window forward and open its session.
fn notification_clicked(app: &AppHandle, session_id: Option<String>) {
    super::show_main_window(app);
    if let Some(session_id) = session_id {
        if let Err(error) = app.emit(NOTIFICATION_CLICKED_EVENT, session_id) {
            desktop_log(app, &format!("notification click event failed: {error}"));
        }
    }
}

/// How many notifications may have a thread waiting for their click at once
/// (Windows and Linux). A toast that leaves the screen ends its wait; a Linux
/// notification server that keeps notifications until they are dismissed holds
/// the wait that long, which is why the number is capped.
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub(crate) const MAX_CLICK_WAITERS: usize = 8;

/// Counts the threads waiting for a click and refuses one past the cap.
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub(crate) struct ClickWaiters {
    active: std::sync::Mutex<usize>,
    cap: usize,
}

/// One waiting thread's place; gives it back when dropped, however the thread ends.
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub(crate) struct ClickWaiterSlot<'a>(&'a ClickWaiters);

#[cfg_attr(target_os = "macos", allow(dead_code))]
impl ClickWaiters {
    pub(crate) const fn new(cap: usize) -> Self {
        Self {
            active: std::sync::Mutex::new(0),
            cap,
        }
    }

    /// A count is always valid, so a waiter that panicked cannot poison it.
    fn count(&self) -> std::sync::MutexGuard<'_, usize> {
        self.active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// A place for one more waiter, or `None` when `cap` are already waiting.
    pub(crate) fn try_claim(&self) -> Option<ClickWaiterSlot<'_>> {
        let mut active = self.count();
        if *active >= self.cap {
            return None;
        }
        *active += 1;
        Some(ClickWaiterSlot(self))
    }

    #[cfg(test)]
    pub(crate) fn active(&self) -> usize {
        *self.count()
    }
}

impl Drop for ClickWaiterSlot<'_> {
    fn drop(&mut self) {
        let mut active = self.0.count();
        *active = active.saturating_sub(1);
    }
}

#[cfg(not(target_os = "macos"))]
mod waited {
    use notify_rust::{Notification, NotificationResponse};
    use tauri::AppHandle;

    use super::{notification_clicked, ClickWaiters, MAX_CLICK_WAITERS};
    use crate::logging::desktop_log;

    static CLICK_WAITERS: ClickWaiters = ClickWaiters::new(MAX_CLICK_WAITERS);

    pub(super) fn show(
        app: AppHandle,
        title: String,
        body: String,
        session_id: Option<String>,
    ) -> Result<(), String> {
        let Some(slot) = CLICK_WAITERS.try_claim() else {
            // Every place is taken by a notification nobody has answered yet.
            // Show this one anyway; it just cannot report a click.
            if let Err(error) = notification(&app, &title, &body, false).show() {
                desktop_log(&app, &format!("notification failed: {error}"));
            }
            return Ok(());
        };
        std::thread::Builder::new()
            .name("notification".into())
            .spawn(move || {
                // Held until this thread ends, also when it unwinds.
                let _slot = slot;
                if wait_for_click(&app, &title, &body) {
                    notification_clicked(&app, session_id);
                }
            })
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    fn notification(app: &AppHandle, title: &str, body: &str, clickable: bool) -> Notification {
        let mut notification = Notification::new();
        notification.summary(title).body(body).auto_icon();
        #[cfg(windows)]
        if let Some(app_id) = windows_app_id(app) {
            notification.app_id(&app_id);
        }
        #[cfg(not(windows))]
        let _ = app;
        // XDG servers report a click on the body as the "default" action, but only
        // when the notification offers one.
        #[cfg(all(unix, not(target_os = "macos")))]
        if clickable {
            notification.action("default", "Open");
        }
        #[cfg(not(all(unix, not(target_os = "macos"))))]
        let _ = clickable;
        notification
    }

    /// Shows the notification and blocks until it is clicked (true) or goes away (false).
    fn wait_for_click(app: &AppHandle, title: &str, body: &str) -> bool {
        let handle = match notification(app, title, body, true).show() {
            Ok(handle) => handle,
            Err(error) => {
                desktop_log(app, &format!("notification failed: {error}"));
                return false;
            }
        };
        let mut clicked = false;
        let _ = handle.wait_for_response(|response: &NotificationResponse| {
            clicked = *response == NotificationResponse::Default;
        });
        clicked
    }

    /// The installed app's AppUserModelID, as the notification plugin sets it; a
    /// binary run from `target/` has none registered, so the default is kept.
    #[cfg(windows)]
    fn windows_app_id(app: &AppHandle) -> Option<String> {
        use std::path::MAIN_SEPARATOR as SEP;

        let exe = tauri::utils::platform::current_exe().ok()?;
        let dir = exe.parent()?.display().to_string();
        if dir.ends_with(&format!("{SEP}target{SEP}debug"))
            || dir.ends_with(&format!("{SEP}target{SEP}release"))
        {
            return None;
        }
        Some(app.config().identifier.clone())
    }
}

/// macOS: `NSUserNotificationCenter` with one delegate for every notification.
///
/// `mac-notification-sys` can report a click only to a caller that blocks in
/// `send()`, with a repeating main-thread timer per caller and no way to stop
/// waiting. So the notification is posted here directly: its `userInfo` names
/// the session, and Notification Center calls the delegate when it is clicked.
/// Nothing waits and nothing polls; a notification nobody clicks costs nothing
/// and simply stays in Notification Center.
#[cfg(target_os = "macos")]
#[allow(deprecated)] // NSUserNotification: what the notification plugin uses too.
mod macos {
    use std::sync::{
        atomic::{AtomicPtr, AtomicU64, Ordering},
        OnceLock,
    };

    use objc2::{
        define_class, msg_send,
        rc::Retained,
        runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject},
        ClassType, MainThreadMarker,
    };
    use objc2_foundation::{
        NSDictionary, NSString, NSUserNotification, NSUserNotificationActivationType,
        NSUserNotificationCenter, NSUserNotificationCenterDelegate,
    };
    use tauri::AppHandle;

    use super::notification_clicked;
    use crate::logging::desktop_log;

    /// `userInfo` key holding the session the notification is about.
    const SESSION_KEY: &str = "piAgentSessionId";

    /// The app the delegate reports clicks to.
    static APP: OnceLock<AppHandle> = OnceLock::new();
    /// The one delegate, created on first use and never released: Notification
    /// Center keeps only an unretained pointer to it.
    static DELEGATE: AtomicPtr<ClickDelegate> = AtomicPtr::new(std::ptr::null_mut());

    define_class!(
        // SAFETY: NSObject has no subclassing requirements, and the class has
        // no instance variables and no `Drop`.
        #[unsafe(super(NSObject))]
        #[name = "PiAgentNotificationClickDelegate"]
        struct ClickDelegate;

        unsafe impl NSObjectProtocol for ClickDelegate {}

        unsafe impl NSUserNotificationCenterDelegate for ClickDelegate {
            #[unsafe(method(userNotificationCenter:didActivateNotification:))]
            fn did_activate(
                &self,
                center: &NSUserNotificationCenter,
                notification: &NSUserNotification,
            ) {
                let clicked = notification.activationType()
                    == NSUserNotificationActivationType::ContentsClicked;
                let session_id = session_of(notification);
                // Answered: it has no further use in Notification Center.
                center.removeDeliveredNotification(notification);
                if !clicked {
                    return;
                }
                if let Some(app) = APP.get() {
                    notification_clicked(app, session_id);
                }
            }
        }
    );

    pub(super) fn show(
        app: &AppHandle,
        title: String,
        body: String,
        session_id: Option<String>,
    ) -> Result<(), String> {
        // Same identity the notification plugin uses; whichever sets it first wins.
        let identifier = app.config().identifier.clone();
        let _ = mac_notification_sys::set_application(if tauri::is_dev() {
            "com.apple.Terminal"
        } else {
            &identifier
        });
        let _ = APP.set(app.clone());

        app.run_on_main_thread(move || {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let center = NSUserNotificationCenter::defaultUserNotificationCenter();
            install_delegate(&center, mtm);
            let notification = build(&title, &body, session_id.as_deref());
            center.deliverNotification(&notification);
        })
        .map_err(|error| {
            desktop_log(app, &format!("notification failed: {error}"));
            error.to_string()
        })
    }

    /// Points Notification Center at the shared delegate. Done before every
    /// delivery because the notification plugin installs its own on first use.
    fn install_delegate(center: &NSUserNotificationCenter, _mtm: MainThreadMarker) {
        let mut delegate = DELEGATE.load(Ordering::Acquire);
        if delegate.is_null() {
            // SAFETY: `new` on an NSObject subclass without instance variables.
            let created: Retained<ClickDelegate> =
                unsafe { msg_send![ClickDelegate::class(), new] };
            delegate = Retained::into_raw(created);
            DELEGATE.store(delegate, Ordering::Release);
        }
        // SAFETY: the delegate is never released, so the unretained pointer
        // Notification Center keeps stays valid for the life of the process.
        unsafe {
            center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        }
    }

    fn build(title: &str, body: &str, session_id: Option<&str>) -> Retained<NSUserNotification> {
        let notification = NSUserNotification::new();
        // Notification Center replaces a notification that has the identifier
        // of an earlier one, and all without one count as the same.
        notification.setIdentifier(Some(&NSString::from_str(&unique_identifier())));
        notification.setTitle(Some(&NSString::from_str(title)));
        notification.setInformativeText(Some(&NSString::from_str(body)));
        notification.setHasActionButton(false);
        if let Some(session_id) = session_id {
            let key = NSString::from_str(SESSION_KEY);
            let value = NSString::from_str(session_id);
            let value: &AnyObject = &value;
            let info = NSDictionary::<NSString, AnyObject>::from_slices(&[&*key], &[value]);
            // SAFETY: the dictionary holds one string, a property list value.
            unsafe { notification.setUserInfo(Some(&info)) };
        }
        notification
    }

    fn unique_identifier() -> String {
        static POSTED: AtomicU64 = AtomicU64::new(0);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos())
            .unwrap_or(0);
        format!(
            "pi-agent-{}-{nanos}-{}",
            std::process::id(),
            POSTED.fetch_add(1, Ordering::Relaxed)
        )
    }

    fn session_of(notification: &NSUserNotification) -> Option<String> {
        let info = notification.userInfo()?;
        let value = info.objectForKey(&NSString::from_str(SESSION_KEY))?;
        let value = value.downcast::<NSString>().ok()?;
        Some(value.to_string())
    }

    #[cfg(test)]
    mod tests {
        use super::{build, session_of};

        #[test]
        fn a_notification_carries_its_session_for_the_click_delegate() {
            let notification = build("Done", "The run finished", Some("session-42"));
            assert_eq!(session_of(&notification).as_deref(), Some("session-42"));
            assert_eq!(notification.title().unwrap().to_string(), "Done");
            assert_eq!(
                notification.informativeText().unwrap().to_string(),
                "The run finished"
            );
        }

        #[test]
        fn every_notification_has_its_own_identifier() {
            let first = build("Done", "", None).identifier().unwrap().to_string();
            let second = build("Done", "", None).identifier().unwrap().to_string();
            assert_ne!(first, second, "equal identifiers replace each other");
        }

        #[test]
        fn a_notification_without_a_session_only_brings_the_window_forward() {
            assert_eq!(session_of(&build("Done", "", None)), None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{ClickWaiters, MAX_CLICK_WAITERS};

    #[test]
    fn click_waiters_never_exceed_the_cap() {
        let waiters = ClickWaiters::new(MAX_CLICK_WAITERS);
        let mut slots = Vec::new();
        for _ in 0..MAX_CLICK_WAITERS {
            slots.push(waiters.try_claim().expect("a place below the cap"));
        }
        // 77 unanswered notifications must not become 77 threads.
        for _ in 0..77 {
            assert!(waiters.try_claim().is_none());
        }
        assert_eq!(waiters.active(), MAX_CLICK_WAITERS);
    }

    #[test]
    fn a_finished_waiter_frees_its_place() {
        let waiters = ClickWaiters::new(2);
        let first = waiters.try_claim().unwrap();
        let _second = waiters.try_claim().unwrap();
        assert!(waiters.try_claim().is_none());
        drop(first);
        assert_eq!(waiters.active(), 1);
        assert!(waiters.try_claim().is_some());
        assert_eq!(waiters.active(), 1, "the unused claim was given back");
    }

    #[test]
    fn a_waiter_that_panics_still_frees_its_place() {
        static WAITERS: ClickWaiters = ClickWaiters::new(1);
        let slot = WAITERS.try_claim().unwrap();
        let thread = std::thread::spawn(move || {
            let _slot = slot;
            panic!("the toast library failed");
        });
        assert!(thread.join().is_err());
        assert_eq!(WAITERS.active(), 0);
    }

    #[test]
    fn concurrent_claims_share_the_cap() {
        static WAITERS: ClickWaiters = ClickWaiters::new(MAX_CLICK_WAITERS);
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(32));
        let threads: Vec<_> = (0..32)
            .map(|_| {
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    WAITERS.try_claim().map(std::mem::forget).is_some()
                })
            })
            .collect();
        let claimed = threads
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .filter(|claimed| *claimed)
            .count();
        assert_eq!(claimed, MAX_CLICK_WAITERS);
        assert_eq!(WAITERS.active(), MAX_CLICK_WAITERS);
    }
}
