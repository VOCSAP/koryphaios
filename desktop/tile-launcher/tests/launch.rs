#![cfg(windows)]

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

use kory_tile_launcher::REFUSED_EXIT_CODE;
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows_sys::Win32::System::Threading::{
    GetExitCodeProcess, OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
};

const LAUNCHER: &str = env!("CARGO_BIN_EXE_kory-tile-launcher");
const FAKE_CHILD: &str = env!("CARGO_BIN_EXE_fake-child");
const EXIT_BOUND_MS: u32 = 5000;

struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("kory-tile-launcher-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create scratch dir");
        Scratch(dir)
    }

    fn file(&self, name: &str) -> String {
        self.0.join(name).to_string_lossy().into_owned()
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Process(HANDLE);

impl Process {
    fn open(pid: u32) -> Self {
        // SAFETY: plain OpenProcess; a null result fails the test before use.
        let handle =
            unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        assert!(!handle.is_null(), "pid {pid} is not running");
        Process(handle)
    }

    fn exits_within(&self, ms: u32) -> bool {
        // SAFETY: valid process handle.
        unsafe { WaitForSingleObject(self.0, ms) == WAIT_OBJECT_0 }
    }

    fn is_running(&self) -> bool {
        // SAFETY: valid process handle.
        unsafe { WaitForSingleObject(self.0, 0) == WAIT_TIMEOUT }
    }

    fn exit_code(&self) -> u32 {
        let mut code = 0u32;
        // SAFETY: valid process handle and out-pointer.
        assert_ne!(unsafe { GetExitCodeProcess(self.0, &mut code) }, 0, "GetExitCodeProcess");
        code
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        // SAFETY: the handle is owned; terminating an exited process is a no-op error.
        unsafe {
            TerminateProcess(self.0, 1);
            CloseHandle(self.0);
        }
    }
}

fn launcher_with_deck(deck_pid: u32, program: &str, args: &[&str]) -> Command {
    let mut command = Command::new(LAUNCHER);
    command.arg("--deck-pid").arg(deck_pid.to_string()).arg("--").arg(program).args(args);
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    command
}

fn launcher(program: &str, args: &[&str]) -> Command {
    launcher_with_deck(std::process::id(), program, args)
}

fn read_pids(path: &str) -> Vec<u32> {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(text) = std::fs::read_to_string(path) {
            return text.split(' ').map(|pid| pid.parse().expect("pid")).collect();
        }
        assert!(Instant::now() < deadline, "{path} was never written");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn refusal(output: &Output) -> String {
    assert_eq!(output.status.code(), Some(REFUSED_EXIT_CODE), "stderr: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8_lossy(&output.stderr).into_owned()
}

fn kill(mut child: Child) {
    child.kill().expect("kill");
    child.wait().expect("wait");
}

#[test]
fn exit_code_zero_is_propagated() {
    let output = launcher(FAKE_CHILD, &["exit", "0"]).output().expect("run launcher");
    assert_eq!(output.status.code(), Some(0), "stderr: {}", String::from_utf8_lossy(&output.stderr));
}

#[test]
fn nonzero_exit_code_is_propagated_exactly() {
    let output = launcher(FAKE_CHILD, &["exit", "3"]).output().expect("run launcher");
    assert_eq!(output.status.code(), Some(3), "stderr: {}", String::from_utf8_lossy(&output.stderr));
}

#[test]
fn console_less_grandchild_dies_with_the_launcher() {
    let scratch = Scratch::new("grandchild");
    let pids = scratch.file("pids");
    let running = launcher(FAKE_CHILD, &["grandchild", &pids]).spawn().expect("spawn launcher");
    let grandchild = Process::open(read_pids(&pids)[0]);
    kill(running);
    assert!(grandchild.exits_within(EXIT_BOUND_MS), "grandchild outlived the launcher");
}

#[test]
fn breakaway_child_survives_the_job() {
    let scratch = Scratch::new("breakaway");
    let pids_file = scratch.file("pids");
    let running = launcher(FAKE_CHILD, &["breakaway", &pids_file]).spawn().expect("spawn launcher");
    let pids = read_pids(&pids_file);
    let (in_job, away) = (Process::open(pids[0]), Process::open(pids[1]));
    kill(running);
    assert!(in_job.exits_within(EXIT_BOUND_MS), "in-job grandchild outlived the launcher");
    assert!(away.is_running(), "breakaway child was killed with the job");
}

#[test]
fn deck_death_terminates_the_job() {
    let scratch = Scratch::new("deck");
    let (launcher_file, grandchild_file) = (scratch.file("launcher"), scratch.file("grandchild"));
    let deck = Command::new(FAKE_CHILD)
        .args(["deck", &launcher_file, LAUNCHER, "grandchild", &grandchild_file])
        .stdin(Stdio::null())
        .spawn()
        .expect("spawn deck");
    let launched = Process::open(read_pids(&launcher_file)[0]);
    let grandchild = Process::open(read_pids(&grandchild_file)[0]);
    kill(deck);
    assert!(grandchild.exits_within(EXIT_BOUND_MS), "grandchild outlived the deck");
    assert!(launched.exits_within(EXIT_BOUND_MS), "launcher outlived the deck");
    assert_eq!(launched.exit_code(), REFUSED_EXIT_CODE as u32);
}

#[test]
fn deck_pid_of_a_foreign_process_is_refused() {
    let scratch = Scratch::new("foreign");
    let ran = scratch.file("ran");
    let stranger = Command::new(FAKE_CHILD).arg("sleep").stdin(Stdio::null()).spawn().expect("spawn stranger");
    let output = launcher_with_deck(stranger.id(), FAKE_CHILD, &["args", &ran]).output().expect("run launcher");
    kill(stranger);
    assert!(refusal(&output).contains("kory-launch: deck pid is not the parent"));
    assert!(!Path::new(&ran).exists(), "the program ran despite the refusal");
}

#[test]
fn the_program_inherits_no_handle_of_the_launcher() {
    let pid = std::process::id();
    // SAFETY: an inheritable query handle on this process, closed at the end of the test.
    let inheritable = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 1, pid) };
    assert!(!inheritable.is_null(), "OpenProcess");
    let value = (inheritable as usize).to_string();
    let pid_text = pid.to_string();
    let probe = ["handle", value.as_str(), pid_text.as_str()];

    let direct = Command::new(FAKE_CHILD).args(probe).status().expect("run fake child");
    let through_launcher = launcher(FAKE_CHILD, &probe).output().expect("run launcher");
    // SAFETY: the handle opened above, closed once.
    unsafe { CloseHandle(inheritable) };

    assert_eq!(direct.code(), Some(7), "the probe cannot see an inherited handle, so the next assertion proves nothing");
    assert_eq!(through_launcher.status.code(), Some(0), "the program inherited a handle of the launcher");
}

#[test]
fn the_launcher_does_not_import_the_vc_runtime() {
    let image = std::fs::read(LAUNCHER).expect("read launcher");
    assert!(
        !image.windows(b"VCRUNTIME".len()).any(|w| w == b"VCRUNTIME"),
        "the launcher links the VC++ runtime dynamically: build it with the crate's .cargo/config.toml (run cargo from desktop/tile-launcher)"
    );
}

#[test]
fn a_cmd_program_is_refused() {
    let output = launcher(r"C:\nodejs\clodex-claude.cmd", &[]).output().expect("run launcher");
    assert!(refusal(&output).contains("kory-launch: program is not an .exe"));
}

#[test]
fn a_relative_program_is_refused() {
    let output = launcher("fake-child.exe", &["exit", "0"]).output().expect("run launcher");
    assert!(refusal(&output).contains("kory-launch: program path is not absolute"));
}

#[test]
fn arguments_reach_the_program_unchanged() {
    let scratch = Scratch::new("args");
    let out = scratch.file("received");
    let sent = [
        "--settings",
        r#"{"statusLine":{"command":"C:\\x y\\s.cmd"}}"#,
        "two words",
        "",
        r"trailing backslash\",
        r"spaced trailing backslash \",
        r#"a "quoted" word"#,
        "accent é",
    ];
    let mut args = vec!["args", out.as_str()];
    args.extend(sent);
    let output = launcher(FAKE_CHILD, &args).output().expect("run launcher");
    assert_eq!(output.status.code(), Some(0), "stderr: {}", String::from_utf8_lossy(&output.stderr));
    assert_eq!(std::fs::read_to_string(&out).expect("received args"), format!("{sent:?}"));
}
