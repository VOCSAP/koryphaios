use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::ptr::{null, null_mut};

use windows_sys::core::BOOL;
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, FILETIME, HANDLE, INVALID_HANDLE_VALUE, TRUE, WAIT_OBJECT_0};
use windows_sys::Win32::System::Console::SetConsoleCtrlHandler;
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetCurrentProcess, GetCurrentProcessId, GetExitCodeProcess,
    GetProcessTimes, InitializeProcThreadAttributeList, OpenProcess, UpdateProcThreadAttribute,
    WaitForMultipleObjects, WaitForSingleObject, EXTENDED_STARTUPINFO_PRESENT, INFINITE,
    LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, STARTUPINFOEXW,
};

use crate::{check_deck, command_line, Launch, Refusal, REFUSED_EXIT_CODE};

struct Handle(HANDLE);

impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: the handle was returned open by a Win32 call and is closed once.
        unsafe { CloseHandle(self.0) };
    }
}

fn os_error(call: &'static str) -> Refusal {
    // SAFETY: reads the calling thread's last-error value.
    Refusal::Os(call, unsafe { GetLastError() })
}

fn wide_nul(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain(std::iter::once(0)).collect()
}

/// The default routine exits the process, and the launcher's exit closes the
/// Job, killing the whole tile on a Ctrl+C typed into it. Passing a NULL
/// routine instead would set an ignore flag that the child inherits.
unsafe extern "system" fn keep_running(_ctrl_type: u32) -> BOOL {
    TRUE
}

fn parent_pid() -> Result<u32, Refusal> {
    // SAFETY: the snapshot handle is owned by `Handle`; `entry.dwSize` is set before the first read.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(os_error("CreateToolhelp32Snapshot"));
        }
        let snapshot = Handle(snapshot);
        let me = GetCurrentProcessId();
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snapshot.0, &mut entry);
        while more != 0 {
            if entry.th32ProcessID == me {
                return Ok(entry.th32ParentProcessID);
            }
            more = Process32NextW(snapshot.0, &mut entry);
        }
        Err(os_error("Process32NextW"))
    }
}

fn created_at(process: HANDLE) -> Result<u64, Refusal> {
    let mut times = [FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 }; 4];
    let [created, exited, kernel, user] = &mut times;
    // SAFETY: four valid FILETIME out-pointers.
    if unsafe { GetProcessTimes(process, created, exited, kernel, user) } == 0 {
        return Err(os_error("GetProcessTimes"));
    }
    Ok((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
}

/// Opens the Deck before anything else: the handle pins its identity, so the
/// parent and creation-time checks cannot be raced by a pid reuse afterwards.
fn open_deck(deck_pid: u32) -> Result<Handle, Refusal> {
    // SAFETY: a failed OpenProcess returns null and is reported, never wrapped.
    let deck = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, deck_pid) };
    if deck.is_null() {
        return Err(os_error("OpenProcess"));
    }
    let deck = Handle(deck);
    // SAFETY: GetCurrentProcess returns a pseudo-handle that needs no close.
    check_deck(deck_pid, parent_pid()?, created_at(deck.0)?, created_at(unsafe { GetCurrentProcess() })?)?;
    // SAFETY: valid handle, zero timeout.
    if unsafe { WaitForSingleObject(deck.0, 0) } == WAIT_OBJECT_0 {
        return Err(Refusal::DeckExited);
    }
    Ok(deck)
}

fn create_job() -> Result<Handle, Refusal> {
    // SAFETY: null attributes give a handle that no child inherits.
    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job.is_null() {
        return Err(os_error("CreateJobObjectW"));
    }
    let job = Handle(job);
    // SAFETY: an all-zero JOBOBJECT_EXTENDED_LIMIT_INFORMATION is a valid value with no limit set.
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
    // SAFETY: `info` is the structure the information class names, with its exact size.
    let set = unsafe {
        SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if set == 0 {
        return Err(os_error("SetInformationJobObject"));
    }
    Ok(job)
}

/// Creates the child already inside `job`, so no descendant it spawns can be
/// created before the Job holds it.
fn spawn_in_job(launch: &Launch, job: &Handle) -> Result<Handle, Refusal> {
    let program = wide_nul(launch.program.as_os_str());
    let args: Vec<Vec<u16>> = launch.args.iter().map(|arg| arg.encode_wide().collect()).collect();
    let mut line = command_line(&program[..program.len() - 1], &args);
    line.push(0);

    // SAFETY: the attribute list buffer is sized by the first call in pointer-aligned words, initialised by the second,
    // and deleted before it is freed; `job.0` outlives CreateProcessW.
    unsafe {
        let mut size = 0usize;
        InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size);
        let mut buffer = vec![0usize; size.div_ceil(size_of::<usize>())];
        let list: LPPROC_THREAD_ATTRIBUTE_LIST = buffer.as_mut_ptr().cast();
        if InitializeProcThreadAttributeList(list, 1, 0, &mut size) == 0 {
            return Err(os_error("InitializeProcThreadAttributeList"));
        }
        let jobs = [job.0];
        let updated = UpdateProcThreadAttribute(
            list,
            0,
            PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
            jobs.as_ptr().cast(),
            size_of::<HANDLE>(),
            null_mut(),
            null(),
        );
        if updated == 0 {
            let refusal = os_error("UpdateProcThreadAttribute");
            DeleteProcThreadAttributeList(list);
            return Err(refusal);
        }
        let mut startup: STARTUPINFOEXW = std::mem::zeroed();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        startup.lpAttributeList = list;
        let mut info: PROCESS_INFORMATION = std::mem::zeroed();
        let created = CreateProcessW(
            program.as_ptr(),
            line.as_mut_ptr(),
            null(),
            null(),
            0,
            EXTENDED_STARTUPINFO_PRESENT,
            null(),
            null(),
            &startup.StartupInfo,
            &mut info,
        );
        let refusal = (created == 0).then(|| os_error("CreateProcessW"));
        DeleteProcThreadAttributeList(list);
        if let Some(refusal) = refusal {
            return Err(refusal);
        }
        CloseHandle(info.hThread);
        Ok(Handle(info.hProcess))
    }
}

/// Runs the launch and returns the exit code the launcher must exit with.
pub fn run(launch: &Launch) -> Result<u32, Refusal> {
    // SAFETY: registers a routine with the right signature for the life of the process.
    if unsafe { SetConsoleCtrlHandler(Some(keep_running), TRUE) } == 0 {
        return Err(os_error("SetConsoleCtrlHandler"));
    }
    let deck = open_deck(launch.deck_pid)?;
    let job = create_job()?;
    let child = spawn_in_job(launch, &job)?;

    let waited = [child.0, deck.0];
    // SAFETY: two valid process handles.
    let signalled = unsafe { WaitForMultipleObjects(2, waited.as_ptr(), 0, INFINITE) };
    if signalled == WAIT_OBJECT_0 {
        let mut code = 0u32;
        // SAFETY: valid process handle and out-pointer.
        if unsafe { GetExitCodeProcess(child.0, &mut code) } == 0 {
            return Err(os_error("GetExitCodeProcess"));
        }
        drop(job);
        return Ok(code);
    }
    let refusal = if signalled == WAIT_OBJECT_0 + 1 { Refusal::DeckExited } else { os_error("WaitForMultipleObjects") };
    // SAFETY: valid job handle.
    unsafe { TerminateJobObject(job.0, REFUSED_EXIT_CODE as u32) };
    Err(refusal)
}
