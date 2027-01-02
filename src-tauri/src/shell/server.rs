use std::{
    io,
    process::{Child, Command},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};

#[cfg(windows)]
use std::{
    io::Write,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    process::Stdio,
};
#[cfg(unix)]
use std::{thread, time::Instant};

pub struct DesktopServer {
    child: Mutex<Option<ServerProcess>>,
    /// Set by `stop()`: the app is quitting, so nothing may start the server again.
    stopped: AtomicBool,
}

struct ServerProcess {
    child: Child,
    #[cfg(windows)]
    job: Option<OwnedHandle>,
}

/// When true, closing the main window quits the app; otherwise it hides to tray.
pub struct CloseQuits(pub Mutex<bool>);

pub struct DesktopApiToken(pub String);

/// How long the monitor waits before starting a server that died again: 1 s
/// after the first death, doubling up to a minute. A server that dies on every
/// start (a broken install, a port held by something else) is then retried once
/// a minute instead of spinning.
pub const SERVER_RESTART_MAX_DELAY: Duration = Duration::from_secs(60);

pub fn server_restart_delay(consecutive_failures: u32) -> Duration {
    let exponent = consecutive_failures.saturating_sub(1).min(6);
    Duration::from_secs(1 << exponent).min(SERVER_RESTART_MAX_DELAY)
}

impl DesktopServer {
    pub fn empty() -> Self {
        Self {
            child: Mutex::new(None),
            stopped: AtomicBool::new(false),
        }
    }

    pub fn spawn(command: &mut Command) -> io::Result<Self> {
        Ok(Self {
            child: Mutex::new(Some(spawn_process(command)?)),
            stopped: AtomicBool::new(false),
        })
    }

    /// Starts the server again after it died on its own. Refused once the app
    /// is quitting, and while a server process is still held and alive.
    pub fn respawn(&self, command: &mut Command) -> io::Result<()> {
        let Ok(mut guard) = self.child.lock() else {
            return Err(io::Error::other("server state lock poisoned"));
        };
        if self.stopped.load(Ordering::SeqCst) {
            return Err(io::Error::other("the app is quitting"));
        }
        if let Some(process) = guard.as_mut() {
            if process.child.try_wait()?.is_none() {
                return Err(io::Error::other("the server is still running"));
            }
        }
        // Whatever the dead server left running in its process group (a shell
        // command, a dev server an agent started) has no owner any more.
        #[cfg(unix)]
        if let Some(process) = guard.as_ref() {
            unsafe {
                libc::kill(-(process.child.id() as i32), libc::SIGTERM);
            }
        }
        // Dropping the dead process also closes its Windows job, which ends
        // the same leftovers there.
        *guard = None;
        *guard = Some(spawn_process(command)?);
        Ok(())
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    pub fn try_wait_child(&self) -> io::Result<Option<std::process::ExitStatus>> {
        let Ok(mut guard) = self.child.lock() else {
            return Ok(None);
        };
        match guard.as_mut() {
            Some(process) => process.child.try_wait(),
            None => Ok(None),
        }
    }

    /// The app is quitting: end the server for good.
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.discard();
    }

    /// Ends the current server process without forbidding the next one.
    pub fn discard(&self) {
        let Ok(mut guard) = self.child.lock() else {
            return;
        };
        let Some(process) = guard.take() else { return };
        #[cfg(unix)]
        terminate_process_tree(process.child);
        #[cfg(windows)]
        if let Some(job) = process.job {
            // Closing our sole handle also reaps descendants if Node exited first.
            drop(job);
        } else {
            let mut child = process.child;
            let _ = child.kill();
        }
    }
}

fn spawn_process(command: &mut Command) -> io::Result<ServerProcess> {
    #[cfg(windows)]
    command
        .env("PI_DESKTOP_WAIT_FOR_JOB", "1")
        .stdin(Stdio::piped());

    let child = command.spawn()?;
    #[cfg(windows)]
    let process = {
        let mut child = child;
        let job = match server_job(&child) {
            Ok(job) => Some(job),
            Err(error) => {
                // A restrictive enclosing job can deny nested jobs. Keep the
                // server usable and fall back to its process handle on exit.
                eprintln!("Could not assign Pi server to a Windows job: {error}");
                None
            }
        };
        let mut stdin = child.stdin.take().expect("piped server stdin");
        if let Err(error) = stdin.write_all(&[1]) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
        ServerProcess { child, job }
    };
    #[cfg(unix)]
    let process = ServerProcess { child };
    Ok(process)
}

#[cfg(windows)]
fn server_job(child: &Child) -> io::Result<OwnedHandle> {
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    // SAFETY: null security attributes give us a non-inheritable handle to
    // a new unnamed job. Transfer its single reference to OwnedHandle.
    let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: both handles are live and the buffer matches the information class.
    unsafe {
        if SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        ) == 0
            || AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(job)
}

#[cfg(unix)]
fn terminate_process_tree(mut child: Child) {
    let pid = child.id();
    unsafe {
        // The Node server owns its process group, so this also stops any
        // agent/tool subprocesses that are active when the App quits.
        libc::kill(-(pid as i32), libc::SIGTERM);
    }

    // Reap on a detached thread so the quit/exit path never blocks on the
    // Node server's shutdown. The packaged server installs no SIGTERM
    // handler, so it normally dies immediately, but any child that ignores
    // SIGTERM must not stall the UI for the full grace window. If the main
    // process exits before this thread finishes, the server's own parent
    // watchdog (desktop/server-launcher.cjs) exits it within ~1 s, so no
    // orphan is left behind either way.
    thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => thread::sleep(Duration::from_millis(50)),
                Err(_) => return,
            }
        }

        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
        let _ = child.kill();
        let _ = child.wait();
    });
}

impl Drop for DesktopServer {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod restart_tests {
    use super::*;

    #[test]
    fn restart_delay_doubles_from_one_second_to_a_minute() {
        let delays: Vec<u64> = (0..=9)
            .map(|failures| server_restart_delay(failures).as_secs())
            .collect();
        assert_eq!(delays, [1, 1, 2, 4, 8, 16, 32, 60, 60, 60]);
        assert_eq!(server_restart_delay(u32::MAX), SERVER_RESTART_MAX_DELAY);
    }

    #[cfg(unix)]
    #[test]
    fn a_dead_server_is_started_again_but_never_after_stop() {
        let server = DesktopServer::spawn(Command::new("/bin/sh").args(["-c", "exit 3"])).unwrap();
        let status = loop {
            if let Some(status) = server.try_wait_child().unwrap() {
                break status;
            }
            thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(status.code(), Some(3));

        let mut long_lived = Command::new("/bin/sleep");
        long_lived.arg("30");
        server.respawn(&mut long_lived).unwrap();
        assert!(server.try_wait_child().unwrap().is_none());
        // A live server is never replaced: that would orphan it.
        assert!(server.respawn(&mut long_lived).is_err());

        server.stop();
        assert!(server.is_stopped());
        assert!(server.try_wait_child().unwrap().is_none());
        // Quitting wins over the monitor: nothing starts after stop().
        assert!(server.respawn(&mut long_lived).is_err());
        assert!(server.try_wait_child().unwrap().is_none());
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::{
        Foundation::WAIT_OBJECT_0,
        System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    };

    #[test]
    fn stop_reaps_the_entire_windows_server_job() {
        // Mirror the launcher's ready byte, then start a long-lived grandchild.
        // Both fixtures self-expire even if an assertion fails.
        let mut command = Command::new("node.exe");
        command
            .creation_flags(0x0800_0000)
            .stdout(Stdio::piped())
            .arg("-e")
            .arg(
                r#"
                const ready = Buffer.alloc(1);
                require('node:fs').readSync(0, ready, 0, 1, null);
                if (ready[0] !== 1) process.exit(2);
                const child = require('node:child_process').spawn(
                    process.execPath, ['-e', 'setTimeout(() => {}, 15000)'],
                    { stdio: 'ignore', windowsHide: true }
                );
                console.log(child.pid);
            "#,
            );
        let server = DesktopServer::spawn(&mut command).unwrap();
        let stdout = {
            let mut guard = server.child.lock().unwrap();
            let process = guard.as_mut().unwrap();
            assert!(process.job.is_some());
            process.child.stdout.take().unwrap()
        };
        let pid = BufReader::new(stdout)
            .lines()
            .next()
            .unwrap()
            .unwrap()
            .parse::<u32>()
            .unwrap();
        // SAFETY: request only wait access and take ownership of the returned handle.
        let raw = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
        assert!(!raw.is_null());
        let grandchild = unsafe { OwnedHandle::from_raw_handle(raw) };
        assert!(server.try_wait_child().unwrap().is_none());
        server.stop();
        server.stop();
        // SAFETY: grandchild owns the handle throughout this bounded wait.
        assert_eq!(
            unsafe { WaitForSingleObject(grandchild.as_raw_handle(), 5000) },
            WAIT_OBJECT_0
        );
    }
}
