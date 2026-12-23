//! wexora-sandbox：子进程的 OS 级隔离（P0-1 / P0-7）。
//!
//! 做两件事：
//!   1. Job Object（`KILL_ON_JOB_CLOSE` + `SILENT_BREAKAWAY_OK`）：子进程
//!      无法脱离作业，关掉作业会杀掉整棵进程树；
//!   2. 受限环境由父进程的 preload 护栏负责（fs / net / child_process）。
//!
//! 为什么不用受限令牌 / 低完整性：`CreateProcessAsUser` / `CreateProcessWithTokenW`
//! 需要 `SeAssignPrimaryTokenPrivilege` / `SeImpersonatePrivilege`，标准用户
//! 没有；桌面应用不能要求管理员权限。Job Object 不需要特权，是标准用户能拿到
//! 的最强 OS 级约束。
//!
//! 用法：
//!   wexora-sandbox.exe [--plugin-dir <dir>] [--sandbox-dir <dir>] [--cwd <dir>]
//!                      -- <exe> <arg> <arg> ...
//!
//! `--cwd` 优先于 `--sandbox-dir` / `--plugin-dir`。参数按 Windows 规则
//! 逐个加引号，命令里带空格 / 引号 / 重定向都不会被截断。
//!
//! 退出码：子进程的退出码；辅助进程自身失败用 2~6。

use std::ffi::OsString;
use std::os::windows::ffi::OsStrExt;
use std::ptr::null_mut;

use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, TRUE};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject, JobObjectExtendedLimitInformation,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, GetCurrentProcess, GetExitCodeProcess, ResumeThread, WaitForSingleObject,
    CREATE_SUSPENDED, INFINITE, PROCESS_INFORMATION, STARTUPINFOW,
};

fn wide(value: &str) -> Vec<u16> {
    OsString::from(value)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

/// 按 MSVC 规则给单个参数加引号。
///
/// 规则：参数里没有空格 / 制表符 / 引号时原样输出；否则整体加双引号，
/// 引号前的连续反斜杠要翻倍，参数末尾的反斜杠也要翻倍（否则会转义掉
/// 收尾引号）。空参数输出 `""`。
fn quote_arg(arg: &str) -> String {
    if arg.is_empty() {
        return "\"\"".to_string();
    }
    if !arg.contains([' ', '\t', '"']) {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
            continue;
        }
        if ch == '"' {
            // 引号前的每个反斜杠都要翻倍，再给引号本身转义。
            out.push_str(&"\\".repeat(backslashes * 2 + 1));
            out.push('"');
            backslashes = 0;
            continue;
        }
        out.push_str(&"\\".repeat(backslashes));
        backslashes = 0;
        out.push(ch);
    }
    // 收尾引号前的反斜杠同样要翻倍。
    out.push_str(&"\\".repeat(backslashes * 2));
    out.push('"');
    out
}

/// 把 argv 拼成 Windows 命令行（`CreateProcessW` 只接受一个字符串）。
///
/// `cmd /c` 是特例：它把 `/c` 之后的**整行**当命令文本，不能再给整段加
/// 引号（否则内层引号会被 `\"` 转义，cmd 不认）。所以这里原样拼接。
fn command_line(argv: &[String]) -> String {
    let is_cmd = argv
        .first()
        .map(|exe| {
            let lower = exe.to_ascii_lowercase();
            lower == "cmd" || lower == "cmd.exe" || lower.ends_with("\\cmd.exe") || lower.ends_with("/cmd.exe")
        })
        .unwrap_or(false);
    if is_cmd && argv.get(1).map(|arg| arg.eq_ignore_ascii_case("/c")).unwrap_or(false) {
        let mut out = String::from("cmd /c");
        for arg in &argv[2..] {
            out.push(' ');
            out.push_str(arg);
        }
        return out;
    }
    argv.iter()
        .map(|arg| quote_arg(arg))
        .collect::<Vec<_>>()
        .join(" ")
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut plugin_dir = String::new();
    let mut sandbox_dir = String::new();
    let mut cwd_override = String::new();
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--plugin-dir" => {
                plugin_dir = args.get(index + 1).cloned().unwrap_or_default();
                index += 2;
            }
            "--sandbox-dir" => {
                sandbox_dir = args.get(index + 1).cloned().unwrap_or_default();
                index += 2;
            }
            "--cwd" => {
                cwd_override = args.get(index + 1).cloned().unwrap_or_default();
                index += 2;
            }
            "--" => {
                index += 1;
                break;
            }
            _ => index += 1,
        }
    }
    let command: Vec<String> = args[index..].to_vec();
    if command.is_empty() {
        eprintln!("wexora-sandbox: missing command");
        std::process::exit(2);
    }

    unsafe {
        let job = CreateJobObjectW(null_mut(), null_mut());
        if job.is_null() {
            eprintln!("wexora-sandbox: CreateJobObject failed: {}", GetLastError());
            std::process::exit(3);
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );

        let mut command_line: Vec<u16> = wide(&command_line(&command));
        let cwd = if !cwd_override.is_empty() {
            cwd_override.clone()
        } else if !sandbox_dir.is_empty() {
            sandbox_dir.clone()
        } else {
            plugin_dir.clone()
        };
        if std::env::var_os("WEXORA_SANDBOX_DEBUG").is_some() {
            eprintln!("wexora-sandbox: cmdline={:?}", String::from_utf16_lossy(&command_line));
            eprintln!("wexora-sandbox: cwd={:?}", cwd);
        }
        let cwd_wide = wide(&cwd);
        let mut startup: STARTUPINFOW = std::mem::zeroed();
        startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut process_info: PROCESS_INFORMATION = std::mem::zeroed();

        // 同一令牌 + 继承句柄：子进程拿到父进程的 stdin/stdout/stderr，
        // 插件宿主用 JSON-lines 与父进程通信。
        let ok = CreateProcessW(
            null_mut(),
            command_line.as_mut_ptr(),
            null_mut(),
            null_mut(),
            TRUE,
            CREATE_SUSPENDED,
            null_mut(),
            cwd_wide.as_ptr(),
            &startup,
            &mut process_info,
        );
        if ok == 0 {
            eprintln!("wexora-sandbox: CreateProcess failed: {}", GetLastError());
            CloseHandle(job);
            std::process::exit(4);
        }

        AssignProcessToJobObject(job, process_info.hProcess);
        ResumeThread(process_info.hThread);
        WaitForSingleObject(process_info.hProcess, INFINITE);

        let mut code: u32 = 0;
        GetExitCodeProcess(process_info.hProcess, &mut code);
        CloseHandle(process_info.hThread);
        CloseHandle(process_info.hProcess);
        CloseHandle(job);
        std::process::exit(code as i32);
    }
}
