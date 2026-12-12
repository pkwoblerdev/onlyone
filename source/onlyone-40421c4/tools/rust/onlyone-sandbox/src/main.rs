use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{exit, Command};
use std::ptr::{null, null_mut};
use std::thread;

use windows_sys::Win32::Foundation::{
    CloseHandle, DuplicateHandle, GetLastError, LocalFree, SetHandleInformation,
    DUPLICATE_SAME_ACCESS, GENERIC_READ, GENERIC_WRITE, HANDLE, HANDLE_FLAG_INHERIT,
    INVALID_HANDLE_VALUE, STILL_ACTIVE, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows_sys::Win32::Security::{
    FreeSid, GetTokenInformation, TokenCapabilities, SECURITY_ATTRIBUTES, SECURITY_CAPABILITIES,
    SID_AND_ATTRIBUTES, TOKEN_GROUPS,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ, FILE_SHARE_WRITE,
    OPEN_EXISTING,
};
use windows_sys::Win32::System::Console::{
    GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_JOB_TIME, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOB_OBJECT_LIMIT_PROCESS_MEMORY,
};
use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress, LoadLibraryW};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetCurrentProcess, GetExitCodeProcess,
    InitializeProcThreadAttributeList, OpenProcessToken, ResumeThread, TerminateProcess,
    UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
    CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, INFINITE,
    LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    STARTUPINFOW,
};

const PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES: usize = 0x0002_0009;
const SE_GROUP_ENABLED: u32 = 0x0000_0004;
const TOKEN_QUERY: u32 = 0x0008;
const CONTAINER_BASE_NAME: &str = "onlyone.sandbox";

#[link(name = "userenv")]
extern "system" {
    fn CreateAppContainerProfile(
        psz_app_container_name: *const u16,
        psz_display_name: *const u16,
        psz_description: *const u16,
        p_capabilities: *const SID_AND_ATTRIBUTES,
        dw_capability_count: u32,
        pp_sid_app_container_sid: *mut *mut core::ffi::c_void,
    ) -> i32;

    fn DeriveAppContainerSidFromAppContainerName(
        psz_app_container_name: *const u16,
        ppsid_app_container_sid: *mut *mut core::ffi::c_void,
    ) -> i32;
}

type DeriveCapabilitySidsFn = unsafe extern "system" fn(
    cap_name: *const u16,
    capability_group_sids: *mut *mut *mut core::ffi::c_void,
    capability_group_sid_count: *mut u32,
    capability_sids: *mut *mut *mut core::ffi::c_void,
    capability_sid_count: *mut u32,
) -> i32;

unsafe fn get_derive_capability_sids_fn() -> Result<DeriveCapabilitySidsFn, String> {
    let kb = to_wide("kernelbase.dll");
    let mut h = GetModuleHandleW(kb.as_ptr());
    if h.is_null() {
        h = LoadLibraryW(kb.as_ptr());
    }
    if h.is_null() {
        return Err(last_error_msg("LoadLibraryW kernelbase.dll failed"));
    }
    let proc = GetProcAddress(h, b"DeriveCapabilitySidsFromName\0".as_ptr());
    match proc {
        Some(p) => Ok(std::mem::transmute(p)),
        None => Err(last_error_msg("GetProcAddress DeriveCapabilitySidsFromName failed")),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct JobConfig {
    cmd: Option<String>,
    #[serde(default)]
    args: Vec<String>,
    cwd: Option<String>,
    env: Option<BTreeMap<String, String>>,
    #[serde(default)]
    timeout_ms: i64,
    #[serde(default)]
    max_memory_bytes: u64,
    #[serde(default)]
    max_processes: u32,
    #[serde(default)]
    cpu_ms: u32,
}

const MAX_PIPE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct JobResult {
    code: i32,
    stdout: String,
    stderr: String,
    killed: bool,
    reason: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    stdout_truncated: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    stderr_truncated: bool,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AppContainerConfig {
    action: Option<String>,
    mode: Option<String>,
    cmd: Option<String>,
    #[serde(default)]
    args: Vec<String>,
    cwd: Option<String>,
    #[serde(default)]
    grants: Vec<String>,
    #[serde(default)]
    capabilities: Vec<String>,
    env: Option<BTreeMap<String, String>>,
    #[serde(default)]
    timeout_ms: i64,
    #[serde(default)]
    max_memory_bytes: u64,
    #[serde(default)]
    max_processes: u32,
    #[serde(default)]
    cpu_ms: u32,
    stdout_path: Option<String>,
    stderr_path: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppContainerFailure {
    available: bool,
    reason: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppContainerProbe {
    available: bool,
    sid: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppContainerResult {
    available: bool,
    code: i32,
    stdout: String,
    stderr: String,
    killed: bool,
    reason: String,
    sid: String,
    capabilities: Vec<String>,
    capability_sids: Vec<String>,
    capabilities_in_token: Vec<String>,
    cleanup: String,
    cleanup_error: String,
}

fn to_wide(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

fn quote_arg(s: &str) -> String {
    if !s.is_empty() && !s.chars().any(|c| c.is_whitespace() || c == '"') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in s.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

fn build_command_line(cmd: &str, args: &[String]) -> Vec<u16> {
    let mut line = quote_arg(cmd);
    for arg in args {
        line.push(' ');
        line.push_str(&quote_arg(arg));
    }
    to_wide(&line)
}

fn build_env_block(env: &BTreeMap<String, String>) -> Vec<u16> {
    let mut entries: Vec<(String, String)> = env
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    entries.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
    let mut block = Vec::new();
    for (k, v) in entries {
        let item = format!("{k}={v}");
        block.extend(OsStr::new(&item).encode_wide());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

fn last_error_msg(context: &str) -> String {
    let code = unsafe { GetLastError() };
    format!("{context} (win32 error {code})")
}

unsafe fn create_job(memory: u64, processes: u32, cpu_ms: u32) -> Result<HANDLE, String> {
    let job = CreateJobObjectW(null(), null());
    if job.is_null() {
        return Err(last_error_msg("CreateJobObjectW failed"));
    }
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if memory > 0 {
        info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_PROCESS_MEMORY;
        info.ProcessMemoryLimit = memory as usize;
        info.JobMemoryLimit = memory as usize;
    }
    if processes > 0 {
        info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        info.BasicLimitInformation.ActiveProcessLimit = processes;
    }
    if cpu_ms > 0 {
        info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_TIME;
        info.BasicLimitInformation.PerJobUserTimeLimit = (cpu_ms as i64) * 10_000;
    }
    let ok = SetInformationJobObject(
        job,
        JobObjectExtendedLimitInformation,
        &info as *const _ as *const core::ffi::c_void,
        std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
    );
    if ok == 0 {
        let err = last_error_msg("SetInformationJobObject failed");
        CloseHandle(job);
        return Err(err);
    }
    Ok(job)
}

unsafe fn open_nul_read() -> Result<HANDLE, String> {
    let mut sa: SECURITY_ATTRIBUTES = std::mem::zeroed();
    sa.nLength = std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32;
    sa.bInheritHandle = 1;
    let nul = to_wide("NUL");
    let h = CreateFileW(
        nul.as_ptr(),
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        &sa,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        null_mut(),
    );
    if h == INVALID_HANDLE_VALUE {
        return Err(last_error_msg("CreateFileW NUL failed"));
    }
    Ok(h)
}

unsafe fn open_output_file(path: &str) -> Result<HANDLE, String> {
    let mut sa: SECURITY_ATTRIBUTES = std::mem::zeroed();
    sa.nLength = std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32;
    sa.bInheritHandle = 1;
    let wide = to_wide(path);
    let h = CreateFileW(
        wide.as_ptr(),
        GENERIC_WRITE,
        FILE_SHARE_READ,
        &sa,
        CREATE_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        null_mut(),
    );
    if h == INVALID_HANDLE_VALUE {
        return Err(last_error_msg(&format!("CreateFileW {path} failed")));
    }
    Ok(h)
}

unsafe fn dup_inheritable(handle: HANDLE) -> Result<HANDLE, String> {
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return Ok(handle);
    }
    let mut copy: HANDLE = null_mut();
    let cur = GetCurrentProcess();
    if DuplicateHandle(cur, handle, cur, &mut copy, 0, 1, DUPLICATE_SAME_ACCESS) == 0 {
        return Err(last_error_msg("DuplicateHandle failed"));
    }
    Ok(copy)
}

unsafe fn close_if_valid(h: HANDLE) {
    if !h.is_null() && h != INVALID_HANDLE_VALUE {
        CloseHandle(h);
    }
}

struct PipeOutput {
    bytes: Vec<u8>,
    truncated: bool,
}

fn read_pipe_thread(read_handle_raw: usize) -> thread::JoinHandle<PipeOutput> {
    thread::spawn(move || {
        use std::io::Read;
        use std::os::windows::io::{FromRawHandle, RawHandle};
        let mut file = unsafe { fs::File::from_raw_handle(read_handle_raw as RawHandle) };
        let mut data = Vec::new();
        let mut truncated = false;
        let mut buf = [0u8; 64 * 1024];
        loop {
            match file.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if data.len() < MAX_PIPE_BYTES {
                        let keep = (MAX_PIPE_BYTES - data.len()).min(n);
                        data.extend_from_slice(&buf[..keep]);
                        if keep < n {
                            truncated = true;
                        }
                    } else {
                        truncated = true;
                    }
                }
                Err(_) => break,
            }
        }
        PipeOutput {
            bytes: data,
            truncated,
        }
    })
}

fn read_config_text(config_path: Option<&str>) -> Result<String, String> {
    if let Some(p) = config_path {
        fs::read_to_string(p).map_err(|e| format!("cannot read config {p}: {e}"))
    } else {
        use std::io::Read;
        let mut s = String::new();
        std::io::stdin()
            .read_to_string(&mut s)
            .map_err(|e| format!("cannot read stdin: {e}"))?;
        Ok(s)
    }
}

fn run_job(config_path: Option<&str>, stream: bool) {
    let raw = match read_config_text(config_path) {
        Ok(s) => s,
        Err(e) => {
            if stream {
                eprintln!("job: {e}");
                exit(70);
            }
            let out = JobResult {
                code: -1,
                stderr: e,
                reason: "error".into(),
                ..Default::default()
            };
            println!("{}", serde_json::to_string(&out).unwrap());
            return;
        }
    };
    let cfg: JobConfig = match serde_json::from_str(&raw) {
        Ok(c) => c,
        Err(e) => {
            if stream {
                eprintln!("job: invalid config JSON: {e}");
                exit(70);
            }
            let out = JobResult {
                code: -1,
                stderr: format!("invalid config JSON: {e}"),
                reason: "error".into(),
                ..Default::default()
            };
            println!("{}", serde_json::to_string(&out).unwrap());
            return;
        }
    };

    let cmd = match cfg.cmd.as_deref() {
        Some(c) if !c.is_empty() => c,
        _ => {
            if stream {
                eprintln!("job: cmd is required");
                exit(70);
            }
            let out = JobResult {
                code: -1,
                stderr: "cmd is required".into(),
                reason: "error".into(),
                ..Default::default()
            };
            println!("{}", serde_json::to_string(&out).unwrap());
            return;
        }
    };

    let mut cmdline = build_command_line(cmd, &cfg.args);
    let cwd_wide = cfg.cwd.as_deref().filter(|s| !s.is_empty()).map(to_wide);
    let cwd_ptr = cwd_wide.as_ref().map_or(null(), |v| v.as_ptr());
    let env_block = cfg.env.as_ref().map(build_env_block);
    let env_ptr = env_block
        .as_ref()
        .map_or(null(), |v| v.as_ptr() as *const core::ffi::c_void);
    let env_flag = if env_block.is_some() {
        CREATE_UNICODE_ENVIRONMENT
    } else {
        0
    };

    unsafe {
        let job = match create_job(cfg.max_memory_bytes, cfg.max_processes, cfg.cpu_ms) {
            Ok(j) => j,
            Err(e) => {
                if stream {
                    eprintln!("job: {e}");
                    exit(70);
                }
                let out = JobResult {
                    code: -1,
                    stderr: e,
                    reason: "error".into(),
                    ..Default::default()
                };
                println!("{}", serde_json::to_string(&out).unwrap());
                return;
            }
        };

        if stream {
            let h_in = match dup_inheritable(GetStdHandle(STD_INPUT_HANDLE)) {
                Ok(h) => h,
                Err(e) => {
                    CloseHandle(job);
                    eprintln!("job: {e}");
                    exit(70);
                }
            };
            let h_out = match dup_inheritable(GetStdHandle(STD_OUTPUT_HANDLE)) {
                Ok(h) => h,
                Err(e) => {
                    close_if_valid(h_in);
                    CloseHandle(job);
                    eprintln!("job: {e}");
                    exit(70);
                }
            };
            let h_err = match dup_inheritable(GetStdHandle(STD_ERROR_HANDLE)) {
                Ok(h) => h,
                Err(e) => {
                    close_if_valid(h_in);
                    close_if_valid(h_out);
                    CloseHandle(job);
                    eprintln!("job: {e}");
                    exit(70);
                }
            };

            let mut si: STARTUPINFOW = std::mem::zeroed();
            si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
            si.dwFlags = STARTF_USESTDHANDLES;
            si.hStdInput = h_in;
            si.hStdOutput = h_out;
            si.hStdError = h_err;

            let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
            let ok = CreateProcessW(
                null(),
                cmdline.as_mut_ptr(),
                null(),
                null(),
                1,
                CREATE_SUSPENDED | env_flag,
                env_ptr,
                cwd_ptr,
                &si,
                &mut pi,
            );
            close_if_valid(h_in);
            close_if_valid(h_out);
            close_if_valid(h_err);

            if ok == 0 {
                let err = last_error_msg("CreateProcessW failed");
                CloseHandle(job);
                eprintln!("job: {err}");
                exit(70);
            }
            if AssignProcessToJobObject(job, pi.hProcess) == 0 {
                let err = last_error_msg("AssignProcessToJobObject failed");
                TerminateProcess(pi.hProcess, 1);
                TerminateJobObject(job, 1);
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
                CloseHandle(job);
                eprintln!("job: {err}");
                exit(70);
            }
            ResumeThread(pi.hThread);
            WaitForSingleObject(pi.hProcess, INFINITE);
            let mut code: u32 = 1;
            GetExitCodeProcess(pi.hProcess, &mut code);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            CloseHandle(job);
            exit(code as i32);
        }

        // Capture mode
        let h_in = match open_nul_read() {
            Ok(h) => h,
            Err(e) => {
                CloseHandle(job);
                let out = JobResult {
                    code: -1,
                    stderr: e,
                    reason: "error".into(),
                    ..Default::default()
                };
                println!("{}", serde_json::to_string(&out).unwrap());
                return;
            }
        };

        let mut sa: SECURITY_ATTRIBUTES = std::mem::zeroed();
        sa.nLength = std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32;
        sa.bInheritHandle = 1;

        let (mut out_read, mut out_write): (HANDLE, HANDLE) = (null_mut(), null_mut());
        let (mut err_read, mut err_write): (HANDLE, HANDLE) = (null_mut(), null_mut());
        if CreatePipe(&mut out_read, &mut out_write, &sa, 0) == 0
            || CreatePipe(&mut err_read, &mut err_write, &sa, 0) == 0
        {
            let err = last_error_msg("CreatePipe failed");
            close_if_valid(h_in);
            close_if_valid(out_read);
            close_if_valid(out_write);
            close_if_valid(err_read);
            close_if_valid(err_write);
            CloseHandle(job);
            let out = JobResult {
                code: -1,
                stderr: err,
                reason: "error".into(),
                ..Default::default()
            };
            println!("{}", serde_json::to_string(&out).unwrap());
            return;
        }
        SetHandleInformation(out_read, HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(err_read, HANDLE_FLAG_INHERIT, 0);

        let mut si: STARTUPINFOW = std::mem::zeroed();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = h_in;
        si.hStdOutput = out_write;
        si.hStdError = err_write;

        let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
        let ok = CreateProcessW(
            null(),
            cmdline.as_mut_ptr(),
            null(),
            null(),
            1,
            CREATE_SUSPENDED | CREATE_NO_WINDOW | env_flag,
            env_ptr,
            cwd_ptr,
            &si,
            &mut pi,
        );
        close_if_valid(h_in);
        close_if_valid(out_write);
        close_if_valid(err_write);

        if ok == 0 {
            let err = last_error_msg("CreateProcessW failed");
            close_if_valid(out_read);
            close_if_valid(err_read);
            CloseHandle(job);
            let out = JobResult {
                code: -1,
                stderr: err,
                reason: "error".into(),
                ..Default::default()
            };
            println!("{}", serde_json::to_string(&out).unwrap());
            return;
        }

        if AssignProcessToJobObject(job, pi.hProcess) == 0 {
            let err = last_error_msg("AssignProcessToJobObject failed");
            TerminateProcess(pi.hProcess, 1);
            TerminateJobObject(job, 1);
            close_if_valid(out_read);
            close_if_valid(err_read);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            CloseHandle(job);
            let out = JobResult {
                code: -1,
                stderr: err,
                reason: "error".into(),
                ..Default::default()
            };
            println!("{}", serde_json::to_string(&out).unwrap());
            return;
        }

        ResumeThread(pi.hThread);
        let out_reader = read_pipe_thread(out_read as usize);
        let err_reader = read_pipe_thread(err_read as usize);

        let timeout = if cfg.timeout_ms > 0 {
            cfg.timeout_ms as u32
        } else {
            30_000
        };
        let wait = WaitForSingleObject(pi.hProcess, timeout);
        let mut killed = false;
        let mut reason = String::new();
        if wait == WAIT_TIMEOUT {
            killed = true;
            reason = "timeout".to_string();
            TerminateJobObject(job, 1);
            WaitForSingleObject(pi.hProcess, 5000);
        }

        let mut exit_code: u32 = 0;
        let has_exit = GetExitCodeProcess(pi.hProcess, &mut exit_code) != 0 && exit_code != STILL_ACTIVE as u32;
        let code = if has_exit { exit_code as i32 } else { -1 };

        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        CloseHandle(job);

        let out_res = out_reader.join().unwrap_or(PipeOutput {
            bytes: Vec::new(),
            truncated: false,
        });
        let err_res = err_reader.join().unwrap_or(PipeOutput {
            bytes: Vec::new(),
            truncated: false,
        });

        let out = JobResult {
            code,
            stdout: String::from_utf8_lossy(&out_res.bytes).into_owned(),
            stderr: String::from_utf8_lossy(&err_res.bytes).into_owned(),
            killed,
            reason,
            stdout_truncated: out_res.truncated,
            stderr_truncated: err_res.truncated,
        };
        println!("{}", serde_json::to_string(&out).unwrap());
    }
}

unsafe fn sid_to_string(sid: *mut core::ffi::c_void) -> Result<String, String> {
    let mut text: *mut u16 = null_mut();
    if ConvertSidToStringSidW(sid, &mut text) == 0 {
        return Err(last_error_msg("ConvertSidToStringSidW failed"));
    }
    let mut len = 0usize;
    while *text.add(len) != 0 {
        len += 1;
    }
    let slice = std::slice::from_raw_parts(text, len);
    let s = String::from_utf16_lossy(slice);
    LocalFree(text as HANDLE);
    Ok(s)
}

unsafe fn derive_capability_sid(name: &str) -> Result<(*mut core::ffi::c_void, String), String> {
    let derive_fn = get_derive_capability_sids_fn()?;
    let wide = to_wide(name);
    let mut group_sids: *mut *mut core::ffi::c_void = null_mut();
    let mut group_count: u32 = 0;
    let mut cap_sids: *mut *mut core::ffi::c_void = null_mut();
    let mut cap_count: u32 = 0;
    if derive_fn(
        wide.as_ptr(),
        &mut group_sids,
        &mut group_count,
        &mut cap_sids,
        &mut cap_count,
    ) == 0
    {
        return Err(last_error_msg(&format!("DeriveCapabilitySidsFromName {name} failed")));
    }
    let mut res = Err(format!("no capability SID for {name}"));
    if cap_count > 0 && !cap_sids.is_null() {
        let cap_sid = *cap_sids;
        match sid_to_string(cap_sid) {
            Ok(txt) => res = Ok((cap_sid, txt)),
            Err(e) => {
                LocalFree(cap_sid as HANDLE);
                res = Err(e);
            }
        }
        for i in 1..cap_count as usize {
            let s = *cap_sids.add(i);
            if !s.is_null() {
                LocalFree(s as HANDLE);
            }
        }
    }
    for i in 0..group_count as usize {
        let s = *group_sids.add(i);
        if !s.is_null() {
            LocalFree(s as HANDLE);
        }
    }
    if !group_sids.is_null() {
        LocalFree(group_sids as HANDLE);
    }
    if !cap_sids.is_null() {
        LocalFree(cap_sids as HANDLE);
    }
    res
}

struct CapArray {
    entries: Vec<SID_AND_ATTRIBUTES>,
    sids: Vec<*mut core::ffi::c_void>,
    sid_strings: Vec<String>,
}

impl Drop for CapArray {
    fn drop(&mut self) {
        unsafe {
            for &s in &self.sids {
                if !s.is_null() {
                    LocalFree(s as HANDLE);
                }
            }
        }
    }
}

unsafe fn build_cap_array(names: &[String]) -> Result<CapArray, String> {
    let mut sids = Vec::with_capacity(names.len());
    let mut sid_strings = Vec::with_capacity(names.len());
    let mut entries = Vec::with_capacity(names.len());
    for name in names {
        match derive_capability_sid(name) {
            Ok((sid, text)) => {
                sids.push(sid);
                sid_strings.push(text);
                entries.push(SID_AND_ATTRIBUTES {
                    Sid: sid,
                    Attributes: SE_GROUP_ENABLED,
                });
            }
            Err(e) => {
                for s in sids {
                    LocalFree(s as HANDLE);
                }
                return Err(e);
            }
        }
    }
    Ok(CapArray {
        entries,
        sids,
        sid_strings,
    })
}

unsafe fn create_appcontainer_sid(name: &str, cap_names: &[String]) -> Result<(*mut core::ffi::c_void, String, Vec<String>), String> {
    let caps = build_cap_array(cap_names)?;
    let wide_name = to_wide(name);
    let wide_desc = to_wide("onlyone sandbox: no files outside the granted workspace, network only with net: on");
    let mut sid: *mut core::ffi::c_void = null_mut();
    let ptr = if caps.entries.is_empty() {
        null()
    } else {
        caps.entries.as_ptr()
    };
    let hr = CreateAppContainerProfile(
        wide_name.as_ptr(),
        wide_name.as_ptr(),
        wide_desc.as_ptr(),
        ptr,
        caps.entries.len() as u32,
        &mut sid,
    );
    if hr != 0 {
        let hr2 = DeriveAppContainerSidFromAppContainerName(wide_name.as_ptr(), &mut sid);
        if hr2 != 0 {
            return Err(format!(
                "AppContainer profile failed: create=0x{:08X} derive=0x{:08X}",
                hr as u32, hr2 as u32
            ));
        }
    }
    let sid_str = match sid_to_string(sid) {
        Ok(s) => s,
        Err(e) => {
            if !sid.is_null() {
                FreeSid(sid);
            }
            return Err(e);
        }
    };
    Ok((sid, sid_str, caps.sid_strings.clone()))
}

unsafe fn token_capabilities(process: HANDLE) -> Vec<String> {
    let mut token: HANDLE = null_mut();
    if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 {
        return Vec::new();
    }
    let min_size = std::mem::offset_of!(TOKEN_GROUPS, Groups);
    let mut size: u32 = 0;
    GetTokenInformation(token, TokenCapabilities, null_mut(), 0, &mut size);
    if (size as usize) < min_size {
        CloseHandle(token);
        return Vec::new();
    }
    let mut buf = vec![0u8; size as usize];
    let mut returned: u32 = 0;
    if GetTokenInformation(
        token,
        TokenCapabilities,
        buf.as_mut_ptr() as *mut core::ffi::c_void,
        size,
        &mut returned,
    ) == 0
    {
        CloseHandle(token);
        return Vec::new();
    }
    CloseHandle(token);
    if (returned as usize) < min_size {
        return Vec::new();
    }
    let groups_ptr = buf.as_ptr() as *const TOKEN_GROUPS;
    let count = (*groups_ptr).GroupCount as usize;
    let entry_size = std::mem::size_of::<SID_AND_ATTRIBUTES>();
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let offset = min_size + entry_size * i;
        if offset + entry_size > returned as usize || offset + entry_size > buf.len() {
            break;
        }
        let entry = &*(buf.as_ptr().add(offset) as *const SID_AND_ATTRIBUTES);
        if let Ok(s) = sid_to_string(entry.Sid) {
            out.push(s);
        }
    }
    out
}

unsafe fn start_appcontainer_process(
    app_wide: &[u16],
    cmdline: &mut [u16],
    cwd_ptr: *const u16,
    env_ptr: *const core::ffi::c_void,
    env_flag: u32,
    sid: *mut core::ffi::c_void,
    cap_names: &[String],
    h_in: HANDLE,
    h_out: HANDLE,
    h_err: HANDLE,
) -> Result<PROCESS_INFORMATION, String> {
    let mut size: usize = 0;
    InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size);
    let mut list_buf = vec![0u8; size];
    let list = list_buf.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
    if InitializeProcThreadAttributeList(list, 1, 0, &mut size) == 0 {
        return Err(last_error_msg("InitializeProcThreadAttributeList failed"));
    }

    let caps = match build_cap_array(cap_names) {
        Ok(c) => c,
        Err(e) => {
            DeleteProcThreadAttributeList(list);
            return Err(e);
        }
    };
    let mut sec_caps = SECURITY_CAPABILITIES {
        AppContainerSid: sid,
        Capabilities: if caps.entries.is_empty() {
            null_mut()
        } else {
            caps.entries.as_ptr() as *mut SID_AND_ATTRIBUTES
        },
        CapabilityCount: caps.entries.len() as u32,
        Reserved: 0,
    };

    if UpdateProcThreadAttribute(
        list,
        0,
        PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
        &mut sec_caps as *mut _ as *const core::ffi::c_void,
        std::mem::size_of::<SECURITY_CAPABILITIES>(),
        null_mut(),
        null_mut(),
    ) == 0
    {
        let err = last_error_msg("UpdateProcThreadAttribute failed");
        DeleteProcThreadAttributeList(list);
        return Err(err);
    }

    let mut si: STARTUPINFOEXW = std::mem::zeroed();
    si.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = h_in;
    si.StartupInfo.hStdOutput = h_out;
    si.StartupInfo.hStdError = h_err;
    si.lpAttributeList = list;

    let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
    let ok = CreateProcessW(
        app_wide.as_ptr(),
        cmdline.as_mut_ptr(),
        null(),
        null(),
        1,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | env_flag,
        env_ptr,
        cwd_ptr,
        &si.StartupInfo,
        &mut pi,
    );
    let err = if ok == 0 {
        Some(last_error_msg("CreateProcessW failed"))
    } else {
        None
    };
    DeleteProcThreadAttributeList(list);
    match err {
        Some(e) => Err(e),
        None => Ok(pi),
    }
}

fn run_icacls_grant(path_str: &str, sid_str: &str) -> Result<String, String> {
    let p = Path::new(path_str);
    if !p.exists() {
        return Err(format!("grant path not found: {path_str}"));
    }
    let full = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let full_str = full.to_string_lossy();
    let clean = full_str.strip_prefix(r"\\?\").unwrap_or(&full_str).to_string();
    let rule = if full.is_dir() {
        format!("*{sid_str}:(OI)(CI)(RX)")
    } else {
        format!("*{sid_str}:(RX)")
    };
    let out = Command::new("icacls.exe")
        .args([&clean, "/grant", &rule, "/Q"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("icacls failed on {clean}: {e}"))?;
    if !out.status.success() {
        let msg = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        return Err(format!("icacls failed on {clean}: {}", msg.trim()));
    }
    Ok(clean)
}

fn run_icacls_remove(path_str: &str, sid_str: &str) -> Result<(), String> {
    let target = format!("*{sid_str}");
    let out = Command::new("icacls.exe")
        .args([path_str, "/remove:g", &target, "/Q"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("{path_str}: {e}"))?;
    if !out.status.success() {
        let msg = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        return Err(format!("{path_str}: {}", msg.trim()));
    }
    Ok(())
}

fn write_ac_failure(stream: bool, reason: &str) -> ! {
    if stream {
        eprintln!("appcontainer: {reason}");
        exit(70);
    }
    let out = AppContainerFailure {
        available: false,
        reason: reason.to_string(),
    };
    println!("{}", serde_json::to_string(&out).unwrap());
    exit(0);
}

fn run_appcontainer(config_path: Option<&str>) {
    let raw = match read_config_text(config_path) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("appcontainer: {e}");
            exit(70);
        }
    };
    let cfg: AppContainerConfig = match serde_json::from_str(&raw) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("appcontainer: invalid config: {e}");
            exit(70);
        }
    };
    let stream = cfg.mode.as_deref() == Some("stream");
    let capabilities: Vec<String> = cfg
        .capabilities
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect();
    let container_name = if capabilities.is_empty() {
        CONTAINER_BASE_NAME.to_string()
    } else {
        format!("{CONTAINER_BASE_NAME}.net")
    };

    let (sid, sid_string, capability_sids) = unsafe {
        match create_appcontainer_sid(&container_name, &capabilities) {
            Ok(v) => v,
            Err(e) => write_ac_failure(stream, &format!("AppContainer profile unavailable: {e}")),
        }
    };

    if cfg.action.as_deref() == Some("probe") {
        let out = AppContainerProbe {
            available: true,
            sid: sid_string,
        };
        println!("{}", serde_json::to_string(&out).unwrap());
        unsafe { windows_sys::Win32::Security::FreeSid(sid) };
        return;
    }

    let cmd = match cfg.cmd.as_deref() {
        Some(c) if !c.is_empty() => c,
        _ => {
            unsafe { windows_sys::Win32::Security::FreeSid(sid) };
            write_ac_failure(stream, "config has no cmd");
        }
    };

    let app_wide = to_wide(cmd);
    let mut cmdline = build_command_line(cmd, &cfg.args);
    let cwd_wide = cfg.cwd.as_deref().filter(|s| !s.is_empty()).map(to_wide);
    let cwd_ptr = cwd_wide.as_ref().map_or(null(), |v| v.as_ptr());

    let env_block = cfg.env.as_ref().map(|m| {
        let mut map = m.clone();
        let has_local = map.keys().any(|k| k.eq_ignore_ascii_case("LOCALAPPDATA"));
        if !has_local {
            if let Ok(val) = std::env::var("LOCALAPPDATA") {
                map.insert("LOCALAPPDATA".to_string(), val);
            }
        }
        build_env_block(&map)
    });
    let env_ptr = env_block
        .as_ref()
        .map_or(null(), |v| v.as_ptr() as *const core::ffi::c_void);
    let env_flag = if env_block.is_some() {
        CREATE_UNICODE_ENVIRONMENT
    } else {
        0
    };

    let mut granted = Vec::new();
    let mut failure: Option<String> = None;
    for g in &cfg.grants {
        if g.is_empty() {
            continue;
        }
        match run_icacls_grant(g, &sid_string) {
            Ok(clean) => granted.push(clean),
            Err(e) => {
                failure = Some(e);
                break;
            }
        }
    }

    let mut code: i32 = -1;
    let mut killed = false;
    let mut caps_in_token = Vec::new();

    if failure.is_none() {
        unsafe {
            if stream {
                let h_in = dup_inheritable(GetStdHandle(STD_INPUT_HANDLE)).unwrap_or(INVALID_HANDLE_VALUE);
                let h_out = dup_inheritable(GetStdHandle(STD_OUTPUT_HANDLE)).unwrap_or(INVALID_HANDLE_VALUE);
                let h_err = dup_inheritable(GetStdHandle(STD_ERROR_HANDLE)).unwrap_or(INVALID_HANDLE_VALUE);
                let pi_res = start_appcontainer_process(
                    &app_wide,
                    &mut cmdline,
                    cwd_ptr,
                    env_ptr,
                    env_flag,
                    sid,
                    &capabilities,
                    h_in,
                    h_out,
                    h_err,
                );
                close_if_valid(h_in);
                close_if_valid(h_out);
                close_if_valid(h_err);
                match pi_res {
                    Ok(pi) => {
                        match create_job(cfg.max_memory_bytes, cfg.max_processes, cfg.cpu_ms) {
                            Ok(job) => {
                                if AssignProcessToJobObject(job, pi.hProcess) == 0 {
                                    failure = Some(format!("launch failed: {}", last_error_msg("AssignProcessToJobObject")));
                                    TerminateProcess(pi.hProcess, 1);
                                    TerminateJobObject(job, 1);
                                } else {
                                    ResumeThread(pi.hThread);
                                    WaitForSingleObject(pi.hProcess, INFINITE);
                                    let mut c: u32 = 1;
                                    GetExitCodeProcess(pi.hProcess, &mut c);
                                    code = c as i32;
                                }
                                CloseHandle(job);
                            }
                            Err(e) => {
                                TerminateProcess(pi.hProcess, 1);
                                failure = Some(format!("launch failed: {e}"));
                            }
                        }
                        CloseHandle(pi.hThread);
                        CloseHandle(pi.hProcess);
                    }
                    Err(e) => failure = Some(format!("launch failed: {e}")),
                }
            } else {
                let out_path = cfg.stdout_path.as_deref().unwrap_or("NUL");
                let err_path = cfg.stderr_path.as_deref().unwrap_or("NUL");
                let h_in = open_nul_read();
                let h_out = open_output_file(out_path);
                let h_err = open_output_file(err_path);
                match (h_in, h_out, h_err) {
                    (Ok(hi), Ok(ho), Ok(he)) => {
                        let pi_res = start_appcontainer_process(
                            &app_wide,
                            &mut cmdline,
                            cwd_ptr,
                            env_ptr,
                            env_flag,
                            sid,
                            &capabilities,
                            hi,
                            ho,
                            he,
                        );
                        close_if_valid(hi);
                        close_if_valid(ho);
                        close_if_valid(he);
                        match pi_res {
                            Ok(pi) => {
                                caps_in_token = token_capabilities(pi.hProcess);
                                match create_job(cfg.max_memory_bytes, cfg.max_processes, cfg.cpu_ms) {
                                    Ok(job) => {
                                        if AssignProcessToJobObject(job, pi.hProcess) == 0 {
                                            failure = Some(format!("launch failed: {}", last_error_msg("AssignProcessToJobObject")));
                                            TerminateProcess(pi.hProcess, 1);
                                            TerminateJobObject(job, 1);
                                        } else {
                                            ResumeThread(pi.hThread);
                                            let timeout = if cfg.timeout_ms > 0 {
                                                cfg.timeout_ms as u32
                                            } else {
                                                30_000
                                            };
                                            let wait = WaitForSingleObject(pi.hProcess, timeout);
                                            if wait == WAIT_TIMEOUT {
                                                killed = true;
                                                TerminateJobObject(job, 1);
                                                WaitForSingleObject(pi.hProcess, 5000);
                                            }
                                            let mut c: u32 = 0;
                                            let ok_code = GetExitCodeProcess(pi.hProcess, &mut c) != 0 && c != STILL_ACTIVE as u32;
                                            code = if ok_code { c as i32 } else { -1 };
                                        }
                                        CloseHandle(job);
                                    }
                                    Err(e) => {
                                        TerminateProcess(pi.hProcess, 1);
                                        failure = Some(format!("launch failed: {e}"));
                                    }
                                }
                                CloseHandle(pi.hThread);
                                CloseHandle(pi.hProcess);
                            }
                            Err(e) => failure = Some(format!("launch failed: {e}")),
                        }
                    }
                    (r1, r2, r3) => {
                        if let Ok(h) = r1 { close_if_valid(h); }
                        if let Ok(h) = r2 { close_if_valid(h); }
                        if let Ok(h) = r3 { close_if_valid(h); }
                        failure = Some("launch failed: cannot open capture IO handles".into());
                    }
                }
            }
        }
    }

    let mut cleanup_errors = Vec::new();
    for dir in &granted {
        if let Err(e) = run_icacls_remove(dir, &sid_string) {
            cleanup_errors.push(e);
        }
    }
    unsafe { windows_sys::Win32::Security::FreeSid(sid) };

    if let Some(f) = failure {
        write_ac_failure(stream, &f);
    }

    if stream {
        if !cleanup_errors.is_empty() {
            eprintln!("appcontainer: cleanup failed: {}", cleanup_errors.join(" | "));
        }
        exit(code);
    }

    let stdout = cfg
        .stdout_path
        .as_deref()
        .and_then(|p| fs::read(p).ok())
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default();
    let stderr = cfg
        .stderr_path
        .as_deref()
        .and_then(|p| fs::read(p).ok())
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default();

    let out = AppContainerResult {
        available: true,
        code,
        stdout,
        stderr,
        killed,
        reason: if killed { "timeout".into() } else { String::new() },
        sid: sid_string,
        capabilities,
        capability_sids,
        capabilities_in_token: caps_in_token,
        cleanup: if cleanup_errors.is_empty() {
            "ok".into()
        } else {
            "failed".into()
        },
        cleanup_error: cleanup_errors.join(" | "),
    };
    println!("{}", serde_json::to_string(&out).unwrap());
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("usage: onlyone-sandbox <job|appcontainer> [--config <path>] [--stream]");
        exit(2);
    }
    let mode = args[0].as_str();
    let mut config_path: Option<String> = None;
    let mut stream = false;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--config" => {
                i += 1;
                if i < args.len() {
                    config_path = Some(args[i].clone());
                }
            }
            "--stream" => stream = true,
            other => {
                eprintln!("unknown flag: {other}");
                exit(2);
            }
        }
        i += 1;
    }

    match mode {
        "job" => run_job(config_path.as_deref(), stream),
        "appcontainer" => run_appcontainer(config_path.as_deref()),
        other => {
            eprintln!("unknown mode: {other}");
            exit(2);
        }
    }
}
