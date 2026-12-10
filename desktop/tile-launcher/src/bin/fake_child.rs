//! Test double for the launcher's integration tests.
//!
//!   exit <code>                     exits with <code>
//!   sleep                           sleeps, bounded so a leaked copy ends by itself
//!   grandchild <pidfile>            starts a console-less `sleep`, writes its pid, sleeps
//!   breakaway <pidfile>             starts a console-less `sleep` and one created with
//!                                   CREATE_BREAKAWAY_FROM_JOB, writes "<pid> <breakaway pid>", sleeps
//!   args <outfile>                  writes the arguments it received after <outfile>
//!   handle <value> <pid>            exits 7 when <value> is a handle to process <pid>, 0 otherwise
//!   deck <pidfile> <launcher> ...   runs <launcher> --deck-pid <own pid> -- <self> ..., writes the launcher pid, sleeps

#[cfg(not(windows))]
compile_error!("fake-child is Windows-only");

#[cfg(windows)]
fn main() {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use windows_sys::Win32::System::Threading::{CREATE_BREAKAWAY_FROM_JOB, DETACHED_PROCESS};

    const SLEEP_LIMIT: std::time::Duration = std::time::Duration::from_secs(120);

    let args: Vec<String> = std::env::args().skip(1).collect();
    let me = std::env::current_exe().expect("current_exe");
    let write_pids = |path: &str, pids: &[u32]| {
        let tmp = format!("{path}.tmp");
        let text = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(" ");
        std::fs::write(&tmp, text).expect("write pids");
        std::fs::rename(&tmp, path).expect("rename pids");
    };
    let spawn_sleeper = |flags: u32| {
        Command::new(&me)
            .arg("sleep")
            .creation_flags(flags)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleeper")
    };

    match args.first().map(String::as_str) {
        Some("exit") => std::process::exit(args[1].parse().expect("exit code")),
        Some("sleep") => std::thread::sleep(SLEEP_LIMIT),
        Some("grandchild") => {
            write_pids(&args[1], &[spawn_sleeper(DETACHED_PROCESS).id()]);
            std::thread::sleep(SLEEP_LIMIT);
        }
        Some("breakaway") => {
            let in_job = spawn_sleeper(DETACHED_PROCESS).id();
            let away = spawn_sleeper(DETACHED_PROCESS | CREATE_BREAKAWAY_FROM_JOB).id();
            write_pids(&args[1], &[in_job, away]);
            std::thread::sleep(SLEEP_LIMIT);
        }
        Some("args") => std::fs::write(&args[1], format!("{:?}", &args[2..])).expect("write args"),
        Some("handle") => {
            use windows_sys::Win32::Foundation::{GetHandleInformation, HANDLE};
            use windows_sys::Win32::System::Threading::GetProcessId;
            let handle = args[1].parse::<usize>().expect("handle value") as HANDLE;
            let pid: u32 = args[2].parse().expect("pid");
            let mut flags = 0u32;
            // SAFETY: both calls only query a handle value and fail cleanly when it is not open here.
            let inherited = unsafe { GetHandleInformation(handle, &mut flags) != 0 && GetProcessId(handle) == pid };
            std::process::exit(if inherited { 7 } else { 0 });
        }
        Some("deck") => {
            #[expect(clippy::zombie_processes, reason = "the test kills this deck while its launcher still runs")]
            let launcher = Command::new(&args[2])
                .arg("--deck-pid")
                .arg(std::process::id().to_string())
                .arg("--")
                .arg(&me)
                .args(&args[3..])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn launcher");
            write_pids(&args[1], &[launcher.id()]);
            std::thread::sleep(SLEEP_LIMIT);
        }
        other => panic!("unknown mode {other:?}"),
    }
}
