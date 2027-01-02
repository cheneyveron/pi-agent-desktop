//! Keeps the app running on macOS: launchd starts it again after a crash or a kill.
//!
//! "Launch at login" is a LaunchAgent (`~/Library/LaunchAgents/<name>.plist`,
//! written by the autostart plugin). The plugin's agent only starts the app at
//! login. This module rewrites it with `KeepAlive` → `SuccessfulExit: false`:
//! launchd then starts the app again whenever it ends any other way than a
//! clean exit. Quitting from the menu or the tray exits 0 and stays quit.
//!
//! launchd only looks after a process it started itself, from the agent as it
//! was when it was loaded. So an app that finds launch-at-login switched on but
//! was started some other way (the Dock, the updater, an agent loaded before
//! this version) hands over once at startup: a detached helper reloads the
//! agent, launchd starts the app from it, and this process exits before it has
//! started anything. The switch in Settings is the one switch for both: off
//! means no agent, no handover, no restarts.
//!
//! Three things keep that from fighting the owner or the updater:
//! - a restart the app asks for (after an update, or "reconnect") exits with
//!   [`RELAUNCH_EXIT_CODE`] when supervised, so launchd starts the new binary
//!   at the same path; a child spawned by the old process would be killed with
//!   the job and leave nothing running;
//! - a second copy started while one is running waits for the first to end
//!   (the restart case), and exits 0 if it does not ([`hold_instance_lock`]);
//! - a handover is not repeated within [`HANDOVER_RETRY_AFTER`], so an agent
//!   that cannot be loaded leaves the app running unsupervised instead of
//!   starting and exiting in a loop.

// Pure parts are compiled everywhere for the tests; a debug build skips the
// instance lock so it can run beside the installed app.
#![cfg_attr(any(not(target_os = "macos"), debug_assertions), allow(dead_code))]

#[cfg(target_os = "macos")]
use std::path::Path;
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

/// Set by the LaunchAgent this module writes; tells the app it was started
/// from an agent of the current shape. Removed from the server's environment.
pub const SUPERVISED_ENV: &str = "PI_AGENT_SUPERVISED";
/// Changes whenever the agent's shape does, so older loaded agents are replaced.
const SUPERVISION_VERSION: &str = "1";
/// Passed when the agent could not be loaded: run without asking again.
pub const UNSUPERVISED_ARG: &str = "--unsupervised";
/// Exit status that asks launchd to start the app again (any non-zero would
/// do; this is sysexits' EX_TEMPFAIL).
pub const RELAUNCH_EXIT_CODE: i32 = 75;
/// launchd's own default, stated so a crash loop is one start every 10 s.
const THROTTLE_INTERVAL_SECS: u32 = 10;
/// A handover is tried at most this often.
const HANDOVER_RETRY_AFTER: Duration = Duration::from_secs(30);
/// How long a second copy waits for the running one to end.
const INSTANCE_WAIT: Duration = Duration::from_secs(10);

static SUPERVISED: AtomicBool = AtomicBool::new(false);
static STARTED_FOR_USER: AtomicBool = AtomicBool::new(false);

/// Whether launchd will start this process again if it dies.
pub fn is_supervised() -> bool {
    SUPERVISED.load(Ordering::SeqCst)
}

/// The user opened the app, and launchd started it on their behalf: it carries
/// the login-start argument but must show its window.
pub fn started_for_user() -> bool {
    STARTED_FOR_USER.load(Ordering::SeqCst)
}

fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn xml_unescape(value: &str) -> String {
    value
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

/// The LaunchAgent: what the autostart plugin writes, plus the restart rule.
pub(crate) fn launch_agent_plist(label: &str, program: &str, args: &[&str]) -> String {
    let arguments: String = std::iter::once(program)
        .chain(args.iter().copied())
        .map(|value| format!("    <string>{}</string>\n", xml_escape(value)))
        .collect();
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label}</string>
  <key>AssociatedBundleIdentifiers</key>
  <array></array>
  <key>ProgramArguments</key>
  <array>
{arguments}  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>{THROTTLE_INTERVAL_SECS}</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>{SUPERVISED_ENV}</key>
    <string>{SUPERVISION_VERSION}</string>
  </dict>
</dict>
</plist>
"#,
        label = xml_escape(label),
    )
}

/// The program a LaunchAgent starts: the first `ProgramArguments` string.
pub(crate) fn plist_program(plist: &str) -> Option<String> {
    let (_, rest) = plist.split_once("<key>ProgramArguments</key>")?;
    let (_, rest) = rest.split_once("<array>")?;
    let (array, _) = rest.split_once("</array>")?;
    let (_, rest) = array.split_once("<string>")?;
    let (program, _) = rest.split_once("</string>")?;
    Some(xml_unescape(program))
}

#[derive(Debug, PartialEq)]
pub(crate) enum Plan {
    /// Run as started; the reason goes to the log.
    Leave(&'static str),
    /// launchd started this process from the current agent.
    Supervised,
    /// Launch-at-login is on but launchd is not looking after this process.
    HandOver,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Facts {
    /// `--unsupervised`: the helper could not load the agent.
    pub told_to_run_unsupervised: bool,
    /// The LaunchAgent file exists: launch-at-login is switched on.
    pub agent_installed: bool,
    /// The agent starts this very executable (not another copy of the app).
    pub agent_starts_this_program: bool,
    /// launchd started this process as the agent's job, from its current shape.
    pub started_by_current_agent: bool,
    /// A handover was already tried moments ago.
    pub handover_just_tried: bool,
}

pub(crate) fn plan(facts: Facts) -> Plan {
    if !facts.agent_installed {
        return Plan::Leave("launch at login is off");
    }
    if !facts.agent_starts_this_program {
        return Plan::Leave("the login item starts another copy of the app");
    }
    if facts.started_by_current_agent {
        return Plan::Supervised;
    }
    if facts.told_to_run_unsupervised {
        return Plan::Leave("the login item could not be loaded");
    }
    if facts.handover_just_tried {
        return Plan::Leave("a handover to launchd was tried moments ago");
    }
    Plan::HandOver
}

/// `<unix seconds>\n<show|hidden|taken>`: when the last handover started and
/// whether the app launchd starts next should show its window.
fn parse_handover(content: &str) -> Option<(u64, &str)> {
    let mut lines = content.lines();
    let at = lines.next()?.trim().parse().ok()?;
    Some((at, lines.next().unwrap_or("").trim()))
}

fn handover_is_recent(at: u64, now: u64) -> bool {
    now >= at && now - at < HANDOVER_RETRY_AFTER.as_secs()
}

/// What the helper runs, detached from the app: reload the agent once the old
/// process is gone. `bootstrap` starts the app (RunAtLoad). If launchd refuses
/// the agent (login item disabled in System Settings), the app is opened the
/// ordinary way and told not to ask again.
const HANDOVER_SCRIPT: &str = r#"
domain="gui/$1"; label="$2"; plist="$3"; pid="$4"; app="$5"; shift 5
/bin/launchctl bootout "$domain/$label" 2>/dev/null
n=0
while kill -0 "$pid" 2>/dev/null && [ "$n" -lt 100 ]; do /bin/sleep 0.1; n=$((n+1)); done
n=0
while [ "$n" -lt 5 ]; do
  /bin/launchctl bootstrap "$domain" "$plist" 2>/dev/null && exit 0
  if /bin/launchctl print "$domain/$label" >/dev/null 2>&1; then
    /bin/launchctl kickstart "$domain/$label" 2>/dev/null
    exit 0
  fi
  n=$((n+1)); /bin/sleep 1
done
exec /usr/bin/open -a "$app" --args --unsupervised "$@"
"#;

/// Decides how this process runs and acts on it. Called first thing in setup,
/// before the server or a window exists. Returns lines for `desktop.log`; does
/// not return when the app is handed over to launchd.
#[cfg(target_os = "macos")]
pub fn ensure(label: &str, state_dir: &Path, log: &mut dyn FnMut(&str)) {
    use std::{env, fs, os::unix::process::CommandExt as _, process::Command};

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0);
    let handover_path = state_dir.join("launchd-handover");
    let handover = fs::read_to_string(&handover_path).ok();
    let handover = handover.as_deref().and_then(parse_handover);
    let handover_just_tried = handover.is_some_and(|(at, _)| handover_is_recent(at, now));
    if let Some((at, "show")) = handover {
        if handover_just_tried {
            STARTED_FOR_USER.store(true, Ordering::SeqCst);
        }
        // Read once: a later login start stays hidden.
        let _ = fs::write(&handover_path, format!("{at}\ntaken\n"));
    }

    let Some(home) = env::var_os("HOME").filter(|home| !home.is_empty()) else {
        return log("supervision: no HOME; running as started");
    };
    let Ok(program) = env::current_exe().and_then(|exe| exe.canonicalize()) else {
        return log("supervision: cannot resolve the executable; running as started");
    };
    let program_text = program.display().to_string();
    let plist_path = Path::new(&home)
        .join("Library/LaunchAgents")
        .join(format!("{label}.plist"));
    let installed = fs::read_to_string(&plist_path).ok();
    let agent_starts_this_program =
        installed
            .as_deref()
            .and_then(plist_program)
            .is_some_and(|installed_program| {
                Path::new(&installed_program)
                    .canonicalize()
                    .map(|path| path == program)
                    .unwrap_or(installed_program == program_text)
            });

    // launchd starts agents as children of pid 1 and names the job in
    // XPC_SERVICE_NAME; an app opened from the Dock has "application.<id>…".
    let started_by_agent = unsafe { libc::getppid() } == 1
        && env::var("XPC_SERVICE_NAME").is_ok_and(|name| name == label);
    let started_by_current_agent = started_by_agent
        && env::var(SUPERVISED_ENV).is_ok_and(|version| version == SUPERVISION_VERSION);
    let launched_at_login = env::args().any(|arg| arg == super::AUTOSTART_ARG);

    let facts = Facts {
        told_to_run_unsupervised: env::args().any(|arg| arg == UNSUPERVISED_ARG),
        agent_installed: installed.is_some(),
        agent_starts_this_program,
        started_by_current_agent,
        handover_just_tried,
    };

    // The file is brought up to date whenever it is ours, whatever happens
    // next: the next login then starts a supervised app in any case.
    let wanted = launch_agent_plist(label, &program_text, &[super::AUTOSTART_ARG]);
    if facts.agent_installed
        && facts.agent_starts_this_program
        && installed.as_deref() != Some(wanted.as_str())
    {
        match fs::write(&plist_path, &wanted) {
            Ok(()) => log("supervision: login item rewritten to restart the app if it dies"),
            Err(error) => {
                return log(&format!(
                    "supervision: cannot rewrite the login item ({error}); running as started"
                ))
            }
        }
    }

    match plan(facts) {
        Plan::Leave(reason) => log(&format!("supervision: not supervised ({reason})")),
        Plan::Supervised => {
            SUPERVISED.store(true, Ordering::SeqCst);
            log("supervision: launchd restarts the app if it dies");
        }
        Plan::HandOver => {
            let intent = if launched_at_login { "hidden" } else { "show" };
            if let Err(error) = fs::create_dir_all(state_dir)
                .and_then(|()| fs::write(&handover_path, format!("{now}\n{intent}\n")))
            {
                return log(&format!(
                    "supervision: cannot record the handover ({error}); running as started"
                ));
            }
            // The .app to reopen if launchd refuses the agent.
            let bundle = program
                .ancestors()
                .find(|path| path.extension().is_some_and(|ext| ext == "app"))
                .unwrap_or(&program)
                .to_path_buf();
            let mut helper = Command::new("/bin/sh");
            helper
                .arg("-c")
                .arg(HANDOVER_SCRIPT)
                .arg("pi-agent-handover")
                .arg(unsafe { libc::getuid() }.to_string())
                .arg(label)
                .arg(&plist_path)
                .arg(std::process::id().to_string())
                .arg(&bundle)
                .env_remove(SUPERVISED_ENV)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            if launched_at_login {
                helper.arg(super::AUTOSTART_ARG);
            }
            // Its own session: it must outlive this process, also when this
            // process is an older agent's job that launchd tears down.
            unsafe {
                helper.pre_exec(|| {
                    libc::setsid();
                    Ok(())
                });
            }
            match helper.spawn() {
                Ok(_) => {
                    log("supervision: handing over to launchd (this process exits, launchd starts the app)");
                    std::process::exit(0);
                }
                Err(error) => log(&format!(
                    "supervision: cannot start the handover ({error}); running as started"
                )),
            }
        }
    }
}

/// Launch-at-login was just switched on in Settings: the autostart plugin wrote
/// its plain agent, which gets the restart rule here. It takes effect the next
/// time launchd loads it (the next login, or the next start of the app).
#[cfg(target_os = "macos")]
pub fn upgrade_installed_agent(label: &str) -> std::io::Result<bool> {
    use std::{env, fs};

    let home = env::var_os("HOME")
        .filter(|home| !home.is_empty())
        .ok_or_else(|| std::io::Error::other("no HOME"))?;
    let plist_path = Path::new(&home)
        .join("Library/LaunchAgents")
        .join(format!("{label}.plist"));
    let Ok(installed) = fs::read_to_string(&plist_path) else {
        return Ok(false);
    };
    let program = env::current_exe()?.canonicalize()?;
    let program_text = program.display().to_string();
    let ours = plist_program(&installed).is_some_and(|installed_program| {
        Path::new(&installed_program)
            .canonicalize()
            .map(|path| path == program)
            .unwrap_or(installed_program == program_text)
    });
    let wanted = launch_agent_plist(label, &program_text, &[super::AUTOSTART_ARG]);
    if !ours || installed == wanted {
        return Ok(false);
    }
    fs::write(&plist_path, wanted)?;
    Ok(true)
}

/// A restart the user asked for from a visible window (an update, "reconnect"):
/// the app launchd starts next shows its window although it carries the
/// login-start argument.
#[cfg(target_os = "macos")]
pub fn show_window_after_relaunch(state_dir: &Path) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0);
    let _ = std::fs::write(state_dir.join("launchd-handover"), format!("{now}\nshow\n"));
}

/// One running copy per data folder. LaunchServices already refuses to open an
/// app twice, but launchd starts the executable directly. A copy that finds
/// another one running waits for it to end (an app restarting itself starts
/// its successor before it exits) and gives up after [`INSTANCE_WAIT`].
///
/// Returns false when another copy keeps running: the caller exits 0, which
/// launchd does not answer with a restart.
#[cfg(target_os = "macos")]
pub fn hold_instance_lock(state_dir: &Path) -> bool {
    use std::{fs, os::fd::IntoRawFd as _, time::Instant};

    let _ = fs::create_dir_all(state_dir);
    let Ok(file) = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(state_dir.join("instance.lock"))
    else {
        // No lock file, no guard: starting beats refusing to start.
        return true;
    };
    // Held until the process ends, however it ends; never inherited (CLOEXEC).
    let fd = file.into_raw_fd();
    let deadline = Instant::now() + INSTANCE_WAIT;
    loop {
        if unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return true;
        }
        if std::io::Error::last_os_error().kind() != std::io::ErrorKind::WouldBlock {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROGRAM: &str = "/Applications/Pi Agent.app/Contents/MacOS/pi-agent-desktop";

    fn facts() -> Facts {
        Facts {
            told_to_run_unsupervised: false,
            agent_installed: true,
            agent_starts_this_program: true,
            started_by_current_agent: false,
            handover_just_tried: false,
        }
    }

    #[test]
    fn the_agent_restarts_after_a_crash_but_not_after_a_clean_quit() {
        let plist = launch_agent_plist("Pi Agent", PROGRAM, &["--autostart"]);
        let flat: String = plist.split_whitespace().collect();
        assert!(flat.contains("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>"));
        // Never the unconditional form: that would undo Quit.
        assert!(!flat.contains("<key>KeepAlive</key><true/>"));
        assert!(flat.contains("<key>RunAtLoad</key><true/>"));
        assert!(flat.contains("<key>ThrottleInterval</key><integer>10</integer>"));
        assert!(flat.contains("<key>PI_AGENT_SUPERVISED</key><string>1</string>"));
        assert!(plist.contains("<string>--autostart</string>"));
        assert_eq!(plist_program(&plist).as_deref(), Some(PROGRAM));
    }

    #[test]
    fn reads_the_program_of_the_agent_the_autostart_plugin_wrote() {
        // auto-launch 0.6.0's output for this app, as found installed.
        let plugin = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n  <dict>\n  <key>Label</key>\n  <string>Pi Agent</string>\n  <key>AssociatedBundleIdentifiers</key>\n  <array></array>\n  <key>ProgramArguments</key>\n  <array><string>/Applications/Pi Agent.app/Contents/MacOS/pi-agent-desktop</string><string>--autostart</string></array>\n  <key>RunAtLoad</key>\n  <true/>\n  </dict>\n</plist>";
        assert_eq!(plist_program(plugin).as_deref(), Some(PROGRAM));
        assert_ne!(
            plugin,
            launch_agent_plist("Pi Agent", PROGRAM, &["--autostart"])
        );
        assert_eq!(plist_program("bplist00\u{1}"), None);
    }

    #[test]
    fn names_with_markup_characters_survive_the_plist() {
        let program = "/Applications/R&D <beta>.app/Contents/MacOS/pi-agent-desktop";
        let plist = launch_agent_plist("R&D", program, &[]);
        assert!(plist.contains("<string>R&amp;D</string>"));
        assert_eq!(plist_program(&plist).as_deref(), Some(program));
    }

    #[test]
    fn supervision_follows_the_launch_at_login_switch() {
        assert_eq!(
            plan(Facts {
                agent_installed: false,
                ..facts()
            }),
            Plan::Leave("launch at login is off")
        );
        assert_eq!(plan(facts()), Plan::HandOver);
        assert_eq!(
            plan(Facts {
                started_by_current_agent: true,
                ..facts()
            }),
            Plan::Supervised
        );
    }

    #[test]
    fn a_handover_is_never_repeated_in_a_loop() {
        // launchd refused the agent and the helper opened the app plainly.
        assert!(matches!(
            plan(Facts {
                told_to_run_unsupervised: true,
                ..facts()
            }),
            Plan::Leave(_)
        ));
        // launchd started the app, but not in a way this build recognises.
        assert!(matches!(
            plan(Facts {
                handover_just_tried: true,
                ..facts()
            }),
            Plan::Leave(_)
        ));
        // A copy elsewhere (a mounted disk image, a test build) never takes
        // over the login item of the installed app.
        assert!(matches!(
            plan(Facts {
                agent_starts_this_program: false,
                ..facts()
            }),
            Plan::Leave(_)
        ));
    }

    #[test]
    fn a_handover_record_says_when_and_whether_to_show_the_window() {
        assert_eq!(
            parse_handover("1800000000\nshow\n"),
            Some((1_800_000_000, "show"))
        );
        assert_eq!(parse_handover("1800000000\n"), Some((1_800_000_000, "")));
        assert_eq!(parse_handover("garbage"), None);
        assert!(handover_is_recent(1_800_000_000, 1_800_000_029));
        assert!(!handover_is_recent(1_800_000_000, 1_800_000_030));
        // A clock set back does not make an old record recent for ever.
        assert!(!handover_is_recent(1_800_000_000, 1_799_999_000));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_second_copy_gets_the_lock_once_the_first_is_gone() {
        use std::os::fd::AsRawFd as _;

        let dir = std::env::temp_dir().join(format!("pi-instance-lock-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // The "first copy": another open file description holding the lock.
        let first = std::fs::File::create(dir.join("instance.lock")).unwrap();
        assert_eq!(unsafe { libc::flock(first.as_raw_fd(), libc::LOCK_EX) }, 0);
        let releaser = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            drop(first);
        });
        let started = std::time::Instant::now();
        assert!(hold_instance_lock(&dir));
        assert!(started.elapsed() >= Duration::from_millis(250));
        releaser.join().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
