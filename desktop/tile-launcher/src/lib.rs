//! Root process of a Koryphaios tile on Windows: it starts the tile's program
//! inside a kill-on-close Job Object and exits with the program's exit code.
//!
//! Usage: `kory-tile-launcher --deck-pid <pid> -- <absolute .exe> [args...]`

use std::ffi::OsString;
use std::fmt;
use std::path::{Path, PathBuf};

#[cfg(windows)]
pub mod job;

/// Exit code of the launcher when it refuses or fails before the program's own code exists.
pub const REFUSED_EXIT_CODE: i32 = 125;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Launch {
    pub deck_pid: u32,
    pub program: PathBuf,
    pub args: Vec<OsString>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    Usage,
    ProgramNotAbsolute,
    ProgramNotExe,
    DeckNotParent,
    DeckBornAfterLauncher,
    DeckExited,
    /// A Win32 call failed: the call's name and `GetLastError()`.
    Os(&'static str, u32),
}

impl fmt::Display for Refusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Refusal::Usage => f.write_str("usage: kory-tile-launcher --deck-pid <pid> -- <absolute .exe> [args...]"),
            Refusal::ProgramNotAbsolute => f.write_str("program path is not absolute"),
            Refusal::ProgramNotExe => f.write_str("program is not an .exe"),
            Refusal::DeckNotParent => f.write_str("deck pid is not the parent of the launcher"),
            Refusal::DeckBornAfterLauncher => f.write_str("deck pid belongs to a process created after the launcher"),
            Refusal::DeckExited => f.write_str("deck process has exited"),
            Refusal::Os(call, code) => write!(f, "{call} failed (os error {code})"),
        }
    }
}

/// Parses the arguments that follow the launcher's own name.
pub fn parse_args(args: &[OsString]) -> Result<Launch, Refusal> {
    let [flag, pid, separator, program, rest @ ..] = args else {
        return Err(Refusal::Usage);
    };
    if flag != "--deck-pid" || separator != "--" {
        return Err(Refusal::Usage);
    }
    let deck_pid = pid
        .to_str()
        .and_then(|text| text.parse::<u32>().ok())
        .filter(|&pid| pid != 0)
        .ok_or(Refusal::Usage)?;
    let program = Path::new(program);
    if !program.is_absolute() {
        return Err(Refusal::ProgramNotAbsolute);
    }
    if !program.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("exe")) {
        return Err(Refusal::ProgramNotExe);
    }
    Ok(Launch { deck_pid, program: program.to_path_buf(), args: rest.to_vec() })
}

/// The Deck must be the launcher's parent, and a parent pid is only a number:
/// a process created after the launcher holds a reused pid, not the Deck.
/// Creation times are FILETIME values.
pub fn check_deck(deck_pid: u32, parent_pid: u32, deck_created: u64, launcher_created: u64) -> Result<(), Refusal> {
    if deck_pid != parent_pid {
        return Err(Refusal::DeckNotParent);
    }
    if deck_created > launcher_created {
        return Err(Refusal::DeckBornAfterLauncher);
    }
    Ok(())
}

const SPACE: u16 = b' ' as u16;
const TAB: u16 = b'\t' as u16;
const NEWLINE: u16 = b'\n' as u16;
const VTAB: u16 = 0x0b;
const QUOTE: u16 = b'"' as u16;
const BACKSLASH: u16 = b'\\' as u16;

/// The command line `CreateProcessW` receives, without its terminating NUL.
/// The program is always quoted (argv[0] is split on quotes only, and a path
/// cannot hold one); every other argument follows the MSVCRT rules, which
/// `CommandLineToArgvW` and Rust's `args_os` read back unchanged.
pub fn command_line(program: &[u16], args: &[Vec<u16>]) -> Vec<u16> {
    let mut line = Vec::with_capacity(program.len() + 2);
    line.push(QUOTE);
    line.extend_from_slice(program);
    line.push(QUOTE);
    for arg in args {
        line.push(SPACE);
        append_arg(&mut line, arg);
    }
    line
}

fn append_arg(line: &mut Vec<u16>, arg: &[u16]) {
    let needs_quotes = arg.is_empty() || arg.iter().any(|&c| matches!(c, SPACE | TAB | NEWLINE | VTAB | QUOTE));
    if !needs_quotes {
        line.extend_from_slice(arg);
        return;
    }
    line.push(QUOTE);
    let mut backslashes = 0usize;
    for &c in arg {
        if c == BACKSLASH {
            backslashes += 1;
            continue;
        }
        let escaped = if c == QUOTE { backslashes * 2 + 1 } else { backslashes };
        line.extend(std::iter::repeat_n(BACKSLASH, escaped));
        line.push(c);
        backslashes = 0;
    }
    line.extend(std::iter::repeat_n(BACKSLASH, backslashes * 2));
    line.push(QUOTE);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os(values: &[&str]) -> Vec<OsString> {
        values.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_the_one_accepted_shape() {
        let launch = parse_args(&os(&["--deck-pid", "4242", "--", r"C:\Tools\claude.exe", "--session-id", "x y"])).unwrap();
        assert_eq!(launch.deck_pid, 4242);
        assert_eq!(launch.program, PathBuf::from(r"C:\Tools\claude.exe"));
        assert_eq!(launch.args, os(&["--session-id", "x y"]));
    }

    #[test]
    fn accepts_an_uppercase_exe_extension() {
        assert!(parse_args(&os(&["--deck-pid", "1", "--", r"C:\Tools\CLAUDE.EXE"])).is_ok());
    }

    #[test]
    fn refuses_a_relative_program() {
        assert_eq!(parse_args(&os(&["--deck-pid", "1", "--", "claude.exe"])), Err(Refusal::ProgramNotAbsolute));
        assert_eq!(parse_args(&os(&["--deck-pid", "1", "--", r"Tools\claude.exe"])), Err(Refusal::ProgramNotAbsolute));
        assert_eq!(parse_args(&os(&["--deck-pid", "1", "--", r"\Tools\claude.exe"])), Err(Refusal::ProgramNotAbsolute));
    }

    #[test]
    fn refuses_a_program_that_is_not_an_exe() {
        for program in [r"C:\nodejs\clodex-claude.cmd", r"C:\x\a.bat", r"C:\x\a.ps1", r"C:\x\claude", r"C:\x\a.exe.cmd"] {
            assert_eq!(parse_args(&os(&["--deck-pid", "1", "--", program])), Err(Refusal::ProgramNotExe), "{program}");
        }
    }

    #[test]
    fn refuses_any_other_shape() {
        for args in [
            os(&[]),
            os(&["--deck-pid", "1", "--"]),
            os(&["--deck-pid", "1", r"C:\a.exe"]),
            os(&["--deck-pid", "1", "-", r"C:\a.exe"]),
            os(&["--pid", "1", "--", r"C:\a.exe"]),
            os(&["--deck-pid", "0", "--", r"C:\a.exe"]),
            os(&["--deck-pid", "-3", "--", r"C:\a.exe"]),
            os(&["--deck-pid", "12x", "--", r"C:\a.exe"]),
        ] {
            assert_eq!(parse_args(&args), Err(Refusal::Usage), "{args:?}");
        }
    }

    #[test]
    fn deck_must_be_the_parent() {
        assert_eq!(check_deck(10, 11, 5, 9), Err(Refusal::DeckNotParent));
        assert_eq!(check_deck(10, 10, 5, 9), Ok(()));
    }

    #[test]
    fn deck_created_after_the_launcher_is_a_reused_pid() {
        assert_eq!(check_deck(10, 10, 10, 9), Err(Refusal::DeckBornAfterLauncher));
        assert_eq!(check_deck(10, 10, 9, 9), Ok(()));
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().collect()
    }

    #[test]
    fn plain_arguments_stay_bare_and_others_are_quoted() {
        let line = command_line(&wide(r"C:\Program Files\x.exe"), &[wide("--a"), wide("b c"), wide("")]);
        assert_eq!(String::from_utf16(&line).unwrap(), r#""C:\Program Files\x.exe" --a "b c" """#);
    }

    #[test]
    fn backslashes_double_only_before_a_quote() {
        let line = command_line(&wide(r"C:\x.exe"), &[wide(r"a\b"), wide(r"a b\"), wide(r#"say "hi"\"#), wide(r#"a\"b"#)]);
        assert_eq!(String::from_utf16(&line).unwrap(), r#""C:\x.exe" a\b "a b\\" "say \"hi\"\\" "a\\\"b""#);
    }

    #[cfg(windows)]
    fn command_line_to_argv(line: &[u16]) -> Vec<String> {
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::UI::Shell::CommandLineToArgvW;
        let mut terminated = line.to_vec();
        terminated.push(0);
        let mut count = 0i32;
        // SAFETY: `terminated` is NUL-terminated; the returned block is freed once, after it is read.
        unsafe {
            let argv = CommandLineToArgvW(terminated.as_ptr(), &mut count);
            assert!(!argv.is_null(), "CommandLineToArgvW failed");
            let out = (0..count as usize)
                .map(|i| {
                    let arg = *argv.add(i);
                    let len = (0..).take_while(|&n| *arg.add(n) != 0).count();
                    String::from_utf16(std::slice::from_raw_parts(arg, len)).unwrap()
                })
                .collect();
            LocalFree(argv.cast());
            out
        }
    }

    #[cfg(windows)]
    #[test]
    fn command_line_round_trips_through_command_line_to_argv() {
        let program = r"C:\Program Files\Kory Tools\claude.exe";
        let args = [
            "--session-id",
            "plain",
            "two words",
            "",
            r#"a "quoted" word"#,
            r#"""#,
            r"trailing backslash\",
            r"spaced trailing backslash \",
            r"two\\",
            r#"backslash then quote\""#,
            r#"mid\"quote"#,
            "tab\there",
            "new\nline",
            "--settings",
            r#"{"statusLine":{"command":"C:\\x y\\s.cmd"}}"#,
            "accent é and \u{1F600}",
        ];
        let line = command_line(&wide(program), &args.iter().map(|a| wide(a)).collect::<Vec<_>>());
        let parsed = command_line_to_argv(&line);
        let mut expected = vec![program.to_string()];
        expected.extend(args.iter().map(|a| a.to_string()));
        assert_eq!(parsed, expected);
    }
}
