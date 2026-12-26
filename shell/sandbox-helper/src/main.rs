//! wexora-sandbox：子进程的 OS 级隔离（P0-1 / P0-7）。
//!
//! 两种模式：
//!   1. 默认（不传 `--mode` / `--workspace-write`）：只有 Job Object
//!      （`KILL_ON_JOB_CLOSE`，且**不**设 `SILENT_BREAKAWAY_OK`，见 T-5），行为与旧版完全一致。
//!   2. 受限令牌模式（传了 `--mode` 或 `--workspace-write`）：用
//!      `CreateRestrictedToken` 造一个带 restricting SIDs 的 `WRITE_RESTRICTED`
//!      令牌，再 `CreateProcessAsUserW` 在该令牌下起子进程。
//!
//! 写入限制不是「打补丁」，而是 `WRITE_RESTRICTED` 令牌的语义本身：写访问要同时
//! 通过 pass-1（普通 SID）与 pass-2（restricting SIDs 的交集）。所以只有被显式
//! 授予写 ACE 的目录才可写，其余目录的写访问在创建对象时就被拒绝。
//!
//! 机制照抄 `@deepseek-ai/dsh-sandbox-windows-acl`（README.zh.md + lib/），
//! 不自行发明：
//!   - restricting SIDs = [登录 SID, Everyone]（+ 工作区写 SID，+ 临时写 SID）
//!   - Everyone **必须**保留：去掉后早期 DLL 初始化 0xC0000142、CNG 崩溃 0xE0434352
//!   - 令牌的 default DACL 必须补一条 restricting SID 的 ACE，否则新建对象
//!     （匿名管道等）在**创建时**就 ERROR_ACCESS_DENIED
//!   - 工作区写 SID = `S-1-4-<a>-<b>`，确定性派生自**规范**工作区路径
//!     （每台机器每个工作区只物化一次 ACE）
//!   - fail-closed：任何 Win32 失败 → 打印 API 名 + 错误码 + FormatMessageW 文本
//!     → `exit(127)`，**绝不**回落到无限制令牌
//!
//! 用法：
//!   wexora-sandbox.exe [--plugin-dir <dir>] [--sandbox-dir <dir>] [--cwd <dir>]
//!                      [--workspace-write <dir>] [--temp <dir>]
//!                      [--mode read-only|workspace-write]
//!                      -- <exe> <arg> <arg> ...
//!   wexora-sandbox.exe --capabilities
//!
//! `--cwd` 优先于 `--sandbox-dir` / `--plugin-dir`。参数按 Windows 规则
//! 逐个加引号，命令里带空格 / 引号 / 重定向都不会被截断。
//!
//! 退出码：子进程的退出码；辅助进程自身失败用 2~6；受限令牌路径的 Win32 失败用
//! 127（对齐 DSH runner 的签名，便于上层分类）。
//!
//! 已知边界（受限令牌固有，不是本实现的缺陷）：
//!   - **只限制「写」**：读、网络、进程可见性都不受限（`WRITE_RESTRICTED` 只交叉
//!     检查写访问）。所以「沙箱内读 credentials.json 被拒」用本机制做不到。
//!   - 不隔离控制台：子进程与父进程共享控制台，**不能**传 `CREATE_NO_WINDOW` /
//!     `CREATE_NEW_CONSOLE`（受限下令牌下会在 DLL 初始化期 0xC0000142 死掉）。
//!   - stdio 只能继承（`bInheritHandles = TRUE`）：受限进程内 `CreatePipe` 捕获
//!     孙进程输出会 EPERM。本程序不建管道，只透传继承来的句柄。
//!   - Everyone 若在某目录上已有写 ACE，该目录在两种模式下都可写（保留 Everyone
//!     是 0xC0000142 的代价）。
//!   - 硬链接是文件对象的别名，不是路径别名。
//!   - `whoami` / 令牌相关 cmdlet 在受限下令牌下会失败。

use std::ffi::{c_void, OsString};
use std::os::windows::ffi::OsStrExt;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, LocalFree, HANDLE, HLOCAL, TRUE};
use windows_sys::Win32::Security::{
    CopySid, CreateRestrictedToken, CreateWellKnownSid, EqualSid, GetAce, GetLengthSid,
    GetTokenInformation, IsValidSid, SetTokenInformation, ACCESS_ALLOWED_ACE, ACL,
    DACL_SECURITY_INFORMATION, DISABLE_MAX_PRIVILEGE, LUA_TOKEN, PSID, PSECURITY_DESCRIPTOR,
    SECURITY_MAX_SID_SIZE, SID_AND_ATTRIBUTES, SUB_CONTAINERS_AND_OBJECTS_INHERIT,
    TOKEN_ADJUST_DEFAULT, TOKEN_ASSIGN_PRIMARY, TOKEN_DEFAULT_DACL, TOKEN_DUPLICATE, TOKEN_QUERY,
    TokenDefaultDacl, TokenGroups, WinWorldSid, WRITE_RESTRICTED,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertStringSidToSidW, GetNamedSecurityInfoW, SetEntriesInAclW, SetNamedSecurityInfoW,
    EXPLICIT_ACCESS_W, GRANT_ACCESS, NO_MULTIPLE_TRUSTEE, SE_FILE_OBJECT, TRUSTEE_IS_SID,
    TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, FILE_ALL_ACCESS, FILE_DELETE_CHILD, FILE_GENERIC_WRITE, READ_CONTROL,
};
use windows_sys::Win32::System::Diagnostics::Debug::{
    FormatMessageW, FORMAT_MESSAGE_FROM_SYSTEM, FORMAT_MESSAGE_IGNORE_INSERTS,
};
use windows_sys::Win32::System::Environment::SetEnvironmentVariableW;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::SystemServices::SE_GROUP_LOGON_ID;
use windows_sys::Win32::System::Threading::{
    CreateProcessAsUserW, CreateProcessW, GetCurrentProcessId, GetExitCodeProcess, OpenProcess,
    OpenProcessToken, ResumeThread, WaitForSingleObject, CREATE_SUSPENDED, INFINITE,
    PROCESS_INFORMATION, PROCESS_QUERY_INFORMATION, STARTUPINFOW,
};

/// 受限令牌路径的失败退出码（对齐 DSH runner 的签名，便于上层分类）。
const EXIT_WIN32: i32 = 127;

/// `ACCESS_ALLOWED_ACE_TYPE`（windows-sys 0.59 没导出这个常量，ACE_HEADER 的
/// AceType 为 0 即 Allow ACE）。
const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;

/// 工作区写 ACE 的访问掩码：`FILE_GENERIC_WRITE` 去掉 `READ_CONTROL`，再加
/// `DELETE` 与 `FILE_DELETE_CHILD`（= 1114454，资源管理器显示为「修改」）。
/// 刻意不含 `WRITE_DAC` / `WRITE_OWNER`：否则子进程能给自己改 ACL 绕过限制。
const GRANT_MASK: u32 = FILE_GENERIC_WRITE - READ_CONTROL + DELETE + FILE_DELETE_CHILD;

/// `TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT`
/// —— `CreateRestrictedToken` + `CreateProcessAsUserW` + 改 default DACL 所需。
const TOKEN_ACCESS: u32 = TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT;

/// 受限令牌的 flags：`DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED`（= 13）。
///
/// 注意**不是** `SANDBOX_INERT`：DSH 的 lib/types-CNjZgO4h.js:1204 用的就是 13。
/// `SANDBOX_INERT` 会让令牌的 SID 对 LSA/网络不可见，DSH 没有用它。
const RESTRICTED_FLAGS: u32 = DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED;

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

// ---------------------------------------------------------------------------
// 失败上报：API 名 + Win32 错误码 + FormatMessageW 文本，然后 exit(127)。
// 绝不回落到无限制令牌（DSH 的 POC 就是在这里 fail-open 的）。
// ---------------------------------------------------------------------------

/// 把 Win32 错误码翻成可读文本（`FormatMessageW`，取系统消息表）。
fn format_message(code: u32) -> String {
    let mut buffer = [0u16; 512];
    let length = unsafe {
        FormatMessageW(
            FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
            null(),
            code,
            0,
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            null(),
        )
    };
    if length == 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buffer[..length as usize]).trim().to_string()
}

/// 上报一个 Win32 失败并退出 127。
fn fail_win32(api: &str, code: u32, detail: &str) -> ! {
    let text = format_message(code);
    if text.is_empty() {
        eprintln!("wexora-sandbox: {} failed (Win32 {:#x}) [{}]", api, code, detail);
    } else {
        eprintln!("wexora-sandbox: {} failed (Win32 {:#x}, {}) [{}]", api, code, text, detail);
    }
    std::process::exit(EXIT_WIN32);
}

/// 上报「刚刚发生的」Win32 失败（立刻取 `GetLastError`，不能被别的调用隔开）。
fn fail_last(api: &str, detail: &str) -> ! {
    let code = unsafe { GetLastError() };
    fail_win32(api, code, detail)
}

/// 上报一个非 Win32 的受限路径失败（前置条件不满足等）。
fn fail_conf(api: &str, detail: &str) -> ! {
    eprintln!("wexora-sandbox: {} failed [{}]", api, detail);
    std::process::exit(EXIT_WIN32);
}

// ---------------------------------------------------------------------------
// SHA-256（纯 Rust，不引 crate）
//
// 工作区写 SID 必须与 DSH 逐字节一致：`workspaceWriteSid()` 用
// `createHash("sha256").update(canonicalPath, "utf8")` 的前 8 字节。
// 只有 SID 一致，同一个工作区在 DSH 与本 helper 之间才能共用同一条 ACE
// （「每台机器每个工作区只物化一次」）。引入 `sha2` crate 违反「不加依赖」。
// ---------------------------------------------------------------------------

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

fn sha256(data: &[u8]) -> [u8; 32] {
    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut message = data.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in message.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (index, word) in chunk.chunks_exact(4).enumerate() {
            w[index] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for index in 16..64 {
            let s0 = w[index - 15].rotate_right(7) ^ w[index - 15].rotate_right(18) ^ (w[index - 15] >> 3);
            let s1 = w[index - 2].rotate_right(17) ^ w[index - 2].rotate_right(19) ^ (w[index - 2] >> 10);
            w[index] = w[index - 16]
                .wrapping_add(s0)
                .wrapping_add(w[index - 7])
                .wrapping_add(s1);
        }
        let mut a = state[0];
        let mut b = state[1];
        let mut c = state[2];
        let mut d = state[3];
        let mut e = state[4];
        let mut f = state[5];
        let mut g = state[6];
        let mut h = state[7];
        for index in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[index])
                .wrapping_add(w[index]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    let mut digest = [0u8; 32];
    for (index, word) in state.iter().enumerate() {
        digest[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    digest
}

/// 工作区写 SID：`S-1-4-<a>-<b>`，a/b 取 sha256(规范路径) 前 8 字节的小端
/// u32 对 `2^30-1` 取模 +1（与 DSH `workspaceWriteSid()` 逐字节一致）。
fn workspace_write_sid(canonical_workspace: &str) -> String {
    let digest = sha256(canonical_workspace.as_bytes());
    let a = u32::from_le_bytes([digest[0], digest[1], digest[2], digest[3]]) % (2u32.pow(30) - 1) + 1;
    let b = u32::from_le_bytes([digest[4], digest[5], digest[6], digest[7]]) % (2u32.pow(30) - 1) + 1;
    format!("S-1-4-{}-{}", a, b)
}

/// 私有临时目录写 SID：`S-1-4-<a>-<b>-1`，输入前缀 `"temp\0"`（与 DSH
/// `tempWriteSid()` 一致）。第三个子授权把临时身份与工作区身份隔离开，
/// 这样同一个工作区的不同会话不会互相写对方的临时目录。
fn temp_write_sid(canonical_temp: &str) -> String {
    let mut input = b"temp\0".to_vec();
    input.extend_from_slice(canonical_temp.as_bytes());
    let digest = sha256(&input);
    let a = u32::from_le_bytes([digest[0], digest[1], digest[2], digest[3]]) % (2u32.pow(30) - 1) + 1;
    let b = u32::from_le_bytes([digest[4], digest[5], digest[6], digest[7]]) % (2u32.pow(30) - 1) + 1;
    format!("S-1-4-{}-{}-1", a, b)
}

/// 规范化路径：`std::fs::canonicalize` 返回带 `\\?\` 前缀的扩展长度路径，
/// 而 DSH 的 `realpathSync.native` 返回的是**不带**前缀的普通路径。写 SID 必须
/// 与 DSH 一致，所以这里把前缀剥掉（`\\?\UNC\srv\share` → `\\srv\share`）。
fn canonical_path(path: &str) -> String {
    let raw = match std::fs::canonicalize(path) {
        Ok(value) => value.to_string_lossy().into_owned(),
        // 目录不存在时保留原样：后面 GetNamedSecurityInfoW 会以 127 失败，
        // 不会静默用错路径。
        Err(_) => return path.to_string(),
    };
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{}", rest);
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    raw
}

/// 路径包含判断（用于拒绝「临时目录在工作区里面」这种自相矛盾的配置）。
fn contains_directory(parent: &str, child: &str) -> bool {
    let parent = parent.trim_end_matches(['\\', '/']).to_ascii_lowercase();
    let child = child.trim_end_matches(['\\', '/']).to_ascii_lowercase();
    child == parent || child.starts_with(&(parent + "\\"))
}

// ---------------------------------------------------------------------------
// 受限令牌
// ---------------------------------------------------------------------------

/// 打开当前进程令牌（`TOKEN_ACCESS`）。用真实进程句柄而不是
/// `GetCurrentProcess()` 伪句柄：`OpenProcessToken` 需要可寻址的进程句柄。
unsafe fn open_current_process_token() -> HANDLE {
    let process = OpenProcess(PROCESS_QUERY_INFORMATION, 0, GetCurrentProcessId());
    if process.is_null() {
        fail_last("OpenProcess", "current process");
    }
    let mut token: HANDLE = null_mut();
    if OpenProcessToken(process, TOKEN_ACCESS, &mut token) == 0 {
        let code = GetLastError();
        CloseHandle(process);
        fail_win32("OpenProcessToken", code, "current process");
    }
    CloseHandle(process);
    if token.is_null() {
        fail_win32("OpenProcessToken", GetLastError(), "null token handle");
    }
    token
}

/// 从令牌的 `TokenGroups` 里找出登录会话 SID（属性 `SE_GROUP_LOGON_ID`，
/// 形如 `S-1-5-5-x-y`）并复制出来。
///
/// 为什么需要它：受限令牌要靠它访问 WinSta0 / 桌面等「按登录会话」授权的对象，
/// 少了它子进程连窗口站都进不去。
///
/// 返回 `Vec<u32>` 而不是 `Vec<u8>`：SID 的子授权是 u32，需要对齐。
unsafe fn find_logon_sid(token: HANDLE) -> Vec<u32> {
    let mut needed: u32 = 0;
    // 第一次调用只取长度（必然「失败」，返回值不看）。
    let _ = GetTokenInformation(token, TokenGroups, null_mut(), 0, &mut needed);
    if needed < 8 {
        fail_last("GetTokenInformation", "TokenGroups size query");
    }
    let mut buffer = vec![0u8; needed as usize];
    let mut written: u32 = needed;
    if GetTokenInformation(token, TokenGroups, buffer.as_mut_ptr() as *mut c_void, needed, &mut written) == 0 {
        fail_last("GetTokenInformation", "TokenGroups");
    }
    let count = u32::from_ne_bytes([buffer[0], buffer[1], buffer[2], buffer[3]]);
    for index in 0..count as usize {
        // TOKEN_GROUPS 布局：GroupCount@0(u32) + Groups[]@8，每项 16 字节
        // （Sid 指针 @0，Attributes u32 @8）。
        let base = 8 + index * 16;
        if base + 16 > buffer.len() {
            break;
        }
        let sid_ptr = std::ptr::read_unaligned(buffer.as_ptr().add(base) as *const PSID);
        let attributes = u32::from_ne_bytes([
            buffer[base + 8],
            buffer[base + 9],
            buffer[base + 10],
            buffer[base + 11],
        ]);
        if sid_ptr.is_null() {
            continue;
        }
        if (attributes & SE_GROUP_LOGON_ID as u32) != (SE_GROUP_LOGON_ID as u32) {
            continue;
        }
        let length = GetLengthSid(sid_ptr);
        if length == 0 {
            fail_last("GetLengthSid", "logon SID");
        }
        let mut copy = vec![0u32; (length as usize + 3) / 4];
        if CopySid(length, copy.as_mut_ptr() as PSID, sid_ptr) == 0 {
            fail_last("CopySid", "logon SID");
        }
        return copy;
    }
    eprintln!(
        "wexora-sandbox: CreateRestrictedToken prerequisite failed: no logon SID found among {} token groups",
        count
    );
    std::process::exit(EXIT_WIN32);
}

/// 造一个 well-known SID（`SECURITY_MAX_SID_SIZE` = 68 字节缓冲区）。
unsafe fn make_well_known_sid(kind: i32) -> Vec<u32> {
    let mut buffer = vec![0u32; (SECURITY_MAX_SID_SIZE as usize + 3) / 4];
    let mut size = SECURITY_MAX_SID_SIZE;
    if CreateWellKnownSid(kind, null_mut(), buffer.as_mut_ptr() as PSID, &mut size) == 0 {
        fail_last("CreateWellKnownSid", "WinWorldSid");
    }
    if IsValidSid(buffer.as_ptr() as PSID) == 0 {
        fail_last("IsValidSid", "WinWorldSid");
    }
    buffer
}

/// 把 SDDL 字符串解析成 SID（`ConvertStringSidToSidW` 返回 LocalAlloc 的内存，
/// 必须 `LocalFree`）。
unsafe fn parse_sid(sddl: &str) -> PSID {
    let text = wide(sddl);
    let mut sid: PSID = null_mut();
    if ConvertStringSidToSidW(text.as_ptr(), &mut sid) == 0 {
        fail_last("ConvertStringSidToSidW", sddl);
    }
    if sid.is_null() {
        fail_win32("ConvertStringSidToSidW", GetLastError(), sddl);
    }
    sid
}

/// `CreateRestrictedToken`：把 restricting SIDs 装进令牌。
///
/// flags = `DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED`（13）。
/// restricting SIDs 的**顺序**：登录 SID、Everyone、工作区写 SID、临时写 SID。
unsafe fn create_restricted_token(token: HANDLE, restricting: &[PSID]) -> HANDLE {
    let sids: Vec<SID_AND_ATTRIBUTES> = restricting
        .iter()
        .map(|sid| SID_AND_ATTRIBUTES {
            Sid: *sid,
            Attributes: 0,
        })
        .collect();
    let mut restricted: HANDLE = null_mut();
    if CreateRestrictedToken(
        token,
        RESTRICTED_FLAGS,
        0,
        null(),
        0,
        null(),
        sids.len() as u32,
        sids.as_ptr(),
        &mut restricted,
    ) == 0
    {
        fail_last("CreateRestrictedToken", "restricting SIDs");
    }
    if restricted.is_null() {
        fail_win32("CreateRestrictedToken", GetLastError(), "null token handle");
    }
    restricted
}

/// 给令牌的 **default DACL** 补一条 `FILE_ALL_ACCESS` 的 Allow ACE。
///
/// 为什么必须做：受限令牌原样继承用户的 default DACL，而它**不**包含任何
/// restricting SID。于是新建对象（匿名管道、事件、文件映射……）在创建时就要过
/// pass-2，直接 ERROR_ACCESS_DENIED（Node 侧表现为 spawn EPERM）。补的这条 ACE
/// 必须指向一个 restricting SID（workspace-write 用写 SID，read-only 用
/// Everyone），这样新对象自己的 DACL 能过 pass-2，而**创建本身**仍然被父目录的
/// DACL 挡住——所以工作区之外的目录依然不可创建。
unsafe fn set_token_default_dacl(token: HANDLE, sid: PSID) {
    let mut needed: u32 = 0;
    let _ = GetTokenInformation(token, TokenDefaultDacl, null_mut(), 0, &mut needed);
    if needed == 0 {
        fail_last("GetTokenInformation", "TokenDefaultDacl size query");
    }
    let mut buffer = vec![0u8; needed as usize];
    let mut written: u32 = needed;
    if GetTokenInformation(token, TokenDefaultDacl, buffer.as_mut_ptr() as *mut c_void, needed, &mut written) == 0 {
        fail_last("GetTokenInformation", "TokenDefaultDacl");
    }
    let current = std::ptr::read_unaligned(buffer.as_ptr() as *const *mut ACL);
    if current.is_null() {
        fail_conf("SetTokenInformation", "the token carries no default DACL to extend");
    }

    let entry = explicit_access(sid, GRANT_ACCESS, FILE_ALL_ACCESS);
    let mut merged: *mut ACL = null_mut();
    let code = SetEntriesInAclW(1, &entry, current, &mut merged);
    if code != 0 {
        fail_win32("SetEntriesInAclW", code, "default DACL merge");
    }
    if merged.is_null() {
        fail_conf("SetEntriesInAclW", "null merged default DACL");
    }

    // TOKEN_DEFAULT_DACL 就是「一个 ACL 指针」。
    let info: TOKEN_DEFAULT_DACL = TOKEN_DEFAULT_DACL { DefaultDacl: merged };
    let ok = SetTokenInformation(
        token,
        TokenDefaultDacl,
        &info as *const TOKEN_DEFAULT_DACL as *const c_void,
        std::mem::size_of::<TOKEN_DEFAULT_DACL>() as u32,
    );
    LocalFree(merged as HLOCAL);
    if ok == 0 {
        fail_last("SetTokenInformation", "TokenDefaultDacl");
    }
}

/// 打包一个 `EXPLICIT_ACCESS_W`（trustee 是 SID，OI|CI 继承）。
fn explicit_access(sid: PSID, mode: i32, permissions: u32) -> EXPLICIT_ACCESS_W {
    EXPLICIT_ACCESS_W {
        grfAccessPermissions: permissions,
        grfAccessMode: mode,
        grfInheritance: SUB_CONTAINERS_AND_OBJECTS_INHERIT,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            // trustee 名字就是 SID 指针本身（TRUSTEE_IS_SID）。
            ptstrName: sid as *mut u16,
        },
    }
}

/// 目录的显式 DACL 是否**已经**带着这条精确的写 ACE。
///
/// 幂等复用缓存：`SetNamedSecurityInfoW` 是**急切全树传播**，大工作区上实测
/// 数十秒。ACE 已在就直接跳过，后续每次 provision 都是 O(1)。
unsafe fn has_exact_grant(acl: *const ACL, want: PSID) -> bool {
    if acl.is_null() {
        return false;
    }
    let count = (*acl).AceCount as u32;
    for index in 0..count {
        let mut ace: *mut c_void = null_mut();
        if GetAce(acl, index, &mut ace) == 0 {
            return false;
        }
        if ace.is_null() {
            return false;
        }
        let header = ace as *const windows_sys::Win32::Security::ACE_HEADER;
        if (*header).AceType != ACCESS_ALLOWED_ACE_TYPE {
            continue;
        }
        if (*header).AceFlags != SUB_CONTAINERS_AND_OBJECTS_INHERIT as u8 {
            continue;
        }
        let allowed = ace as *const ACCESS_ALLOWED_ACE;
        if (*allowed).Mask != GRANT_MASK {
            continue;
        }
        // ACE 里的 SID 是**内联**的（紧跟 4 字节 Mask，不是指针），
        // 所以取 `SidStart` 的地址就是 SID 的起始。
        let inline_sid = &(*allowed).SidStart as *const u32 as PSID;
        if EqualSid(inline_sid, want) != 0 {
            return true;
        }
    }
    false
}

/// 给目录根授写 ACE（`GRANT_MASK`，OI|CI 继承）。
///
/// 代价：`SetNamedSecurityInfoW` 急切全树传播，大工作区数十秒；所以 ACE 已存在
/// 时直接跳过（见 `has_exact_grant`）。目录必须由调用者拥有（owner 隐式
/// WRITE_DAC），否则 `SetNamedSecurityInfoW` 以 ERROR_ACCESS_DENIED 失败。
///
/// 分配契约：`GetNamedSecurityInfoW` 返回的 ACL 指针**位于**安全描述符那块内存
/// 内部，只能 `LocalFree` 描述符本身，且必须在 `SetEntriesInAclW` 消费完 ACL
/// 之后才能释放（提前释放会踩坏堆）。
unsafe fn grant_write(path: &str, sid: PSID) {
    let path_wide = wide(path);
    let mut owner: PSID = null_mut();
    let mut group: PSID = null_mut();
    let mut dacl: *mut ACL = null_mut();
    let mut sacl: *mut ACL = null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();

    let code = GetNamedSecurityInfoW(
        path_wide.as_ptr(),
        SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION,
        &mut owner,
        &mut group,
        &mut dacl,
        &mut sacl,
        &mut descriptor,
    );
    if code != 0 {
        fail_win32("GetNamedSecurityInfoW", code, path);
    }

    if !dacl.is_null() && has_exact_grant(dacl, sid) {
        LocalFree(descriptor as HLOCAL);
        return;
    }

    let entry = explicit_access(sid, GRANT_ACCESS, GRANT_MASK);
    let mut merged: *mut ACL = null_mut();
    let code = SetEntriesInAclW(1, &entry, dacl, &mut merged);
    if code != 0 {
        LocalFree(descriptor as HLOCAL);
        fail_win32("SetEntriesInAclW", code, path);
    }
    if merged.is_null() {
        LocalFree(descriptor as HLOCAL);
        fail_conf("SetEntriesInAclW", path);
    }

    // 先释放描述符（oldAcl 已被 SetEntriesInAclW 消费完），再应用新 ACL。
    LocalFree(descriptor as HLOCAL);
    let code = SetNamedSecurityInfoW(
        path_wide.as_ptr(),
        SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION,
        null_mut(),
        null_mut(),
        merged,
        null_mut(),
    );
    LocalFree(merged as HLOCAL);
    if code != 0 {
        fail_win32("SetNamedSecurityInfoW", code, path);
    }
}

/// 受限路径的完整准备：造 SID → 授 ACE → 造受限令牌 → 补 default DACL →
/// 改写 TMP/TEMP。返回受限令牌句柄。
///
/// `workspace` 在 read-only 下为空；`temp` 为空表示不授临时目录。
unsafe fn prepare_restricted_token(workspace: &str, temp: &str, read_only: bool) -> HANDLE {
    let workspace_canonical = if read_only { String::new() } else { canonical_path(workspace) };
    let temp_canonical = if temp.is_empty() { String::new() } else { canonical_path(temp) };

    // 写 SID 字符串（read-only 下不参与）。
    let workspace_sid_text = if read_only { String::new() } else { workspace_write_sid(&workspace_canonical) };
    let temp_sid_text = if temp_canonical.is_empty() { String::new() } else { temp_write_sid(&temp_canonical) };

    let token = open_current_process_token();
    let logon_sid = find_logon_sid(token);
    let world_sid = make_well_known_sid(WinWorldSid);

    // 工作区 / 临时写 SID（LocalAlloc，退出前 LocalFree）。
    let workspace_sid = if read_only { null_mut() } else { parse_sid(&workspace_sid_text) };
    let temp_sid = if temp_sid_text.is_empty() { null_mut() } else { parse_sid(&temp_sid_text) };

    // restricting SIDs：[登录 SID, Everyone] (+ 写 SID)。Everyone 必须保留。
    let mut restricting: Vec<PSID> = vec![logon_sid.as_ptr() as PSID, world_sid.as_ptr() as PSID];
    if !workspace_sid.is_null() {
        restricting.push(workspace_sid);
    }
    if !temp_sid.is_null() {
        restricting.push(temp_sid);
    }

    let restricted = create_restricted_token(token, &restricting);

    // default DACL 指向「写 SID，其次 Everyone」——read-only 下就是 Everyone。
    let dacl_sid = if !temp_sid.is_null() {
        temp_sid
    } else if !workspace_sid.is_null() {
        workspace_sid
    } else {
        world_sid.as_ptr() as PSID
    };
    set_token_default_dacl(restricted, dacl_sid);

    // 授 ACE：工作区常驻（复用缓存），临时目录按会话授予。
    // read-only **不授任何 ACE**（零 DACL 改动、零传播开销）。
    if !workspace_sid.is_null() {
        if std::env::var_os("WEXORA_SANDBOX_DEBUG").is_some() {
            eprintln!("wexora-sandbox: workspace={:?} writeSid={}", workspace_canonical, workspace_sid_text);
        }
        grant_write(&workspace_canonical, workspace_sid);
    }
    if !temp_sid.is_null() {
        if std::env::var_os("WEXORA_SANDBOX_DEBUG").is_some() {
            eprintln!("wexora-sandbox: temp={:?} tempWriteSid={}", temp_canonical, temp_sid_text);
        }
        grant_write(&temp_canonical, temp_sid);
    }

    // TMP/TEMP 改写：在**本进程**环境里改，子进程用 lpEnvironment=NULL 继承，
    // 于是不需要自己拼环境块（DSH runner 就是这么做的）。不改写的话 npm /
    // python / git 这类会写临时文件的命令会大面积 EPERM。
    if !temp_canonical.is_empty() {
        let temp_wide = wide(&temp_canonical);
        if SetEnvironmentVariableW(wide("TMP").as_ptr(), temp_wide.as_ptr()) == 0 {
            fail_last("SetEnvironmentVariableW", "TMP");
        }
        if SetEnvironmentVariableW(wide("TEMP").as_ptr(), temp_wide.as_ptr()) == 0 {
            fail_last("SetEnvironmentVariableW", "TEMP");
        }
    }

    // 写 SID 已经进了令牌（CreateRestrictedToken 复制过）与 ACE，可以释放。
    if !workspace_sid.is_null() {
        LocalFree(workspace_sid as HLOCAL);
    }
    if !temp_sid.is_null() {
        LocalFree(temp_sid as HLOCAL);
    }
    CloseHandle(token);
    restricted
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();

    // 能力探测：必须在参数解析最前面、**任何 Win32 调用之前**返回。
    // 旧二进制不认识这个参数，会把它当命令执行而失败 → 上层据此判定「不支持」，
    // 自动降级为 Job-Object-only。所以这里只打印能力，不建 Job Object、不起子进程。
    if args.iter().any(|arg| arg == "--capabilities") {
        println!("workspace-write");
        println!("read-only");
        return;
    }

    let mut plugin_dir = String::new();
    let mut sandbox_dir = String::new();
    let mut cwd_override = String::new();
    let mut workspace_write = String::new();
    let mut temp_dir = String::new();
    let mut mode: Option<String> = None;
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
            "--workspace-write" => {
                workspace_write = args.get(index + 1).cloned().unwrap_or_default();
                index += 2;
            }
            "--temp" => {
                temp_dir = args.get(index + 1).cloned().unwrap_or_default();
                index += 2;
            }
            "--mode" => {
                mode = Some(args.get(index + 1).cloned().unwrap_or_default());
                index += 2;
            }
            // 调试/验证用：打印确定性派生的工作区写 SID 后退出（不碰 Win32）。
            "--print-write-sid" => {
                let path = args.get(index + 1).cloned().unwrap_or_default();
                println!("{}", workspace_write_sid(&canonical_path(&path)));
                return;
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

    // `--mode` 单独出现就必须启用受限令牌路径；只给 `--workspace-write` 而没给
    // `--mode` 时按 workspace-write 处理。两者都缺 → 只走现有 Job Object。
    let restricted = mode.is_some() || !workspace_write.is_empty();
    let mode_value = match mode.as_deref() {
        Some(value) => value.to_ascii_lowercase(),
        None => "workspace-write".to_string(),
    };
    let read_only = if restricted {
        match mode_value.as_str() {
            "read-only" => {
                if !workspace_write.is_empty() {
                    eprintln!("wexora-sandbox: --mode read-only does not accept --workspace-write");
                    std::process::exit(2);
                }
                if !temp_dir.is_empty() {
                    eprintln!("wexora-sandbox: --mode read-only does not accept --temp");
                    std::process::exit(2);
                }
                true
            }
            "workspace-write" => {
                if workspace_write.is_empty() {
                    eprintln!("wexora-sandbox: --mode workspace-write requires --workspace-write <dir>");
                    std::process::exit(2);
                }
                false
            }
            other => {
                eprintln!("wexora-sandbox: unknown --mode {:?} (expected read-only or workspace-write)", other);
                std::process::exit(2);
            }
        }
    } else {
        false
    };

    // 临时目录必须存在，且不能在工作区里面（否则「临时目录可写」等于「工作区可写」）。
    if !temp_dir.is_empty() {
        if !std::path::Path::new(&temp_dir).is_dir() {
            eprintln!("wexora-sandbox: --temp is not an existing directory: {}", temp_dir);
            std::process::exit(2);
        }
        if !read_only && contains_directory(&workspace_write, &temp_dir) {
            eprintln!(
                "wexora-sandbox: --temp must be outside the workspace: workspace={} temp={}",
                workspace_write, temp_dir
            );
            std::process::exit(2);
        }
    }
    if read_only {
        temp_dir.clear();
    }

    unsafe {
        // 受限令牌准备（fail-closed：任何失败在 exit(127) 处终止，不会起子进程）。
        let restricted_token = if restricted {
            Some(prepare_restricted_token(&workspace_write, &temp_dir, read_only))
        } else {
            None
        };

        let job = CreateJobObjectW(null_mut(), null_mut());
        if job.is_null() {
            eprintln!("wexora-sandbox: CreateJobObject failed: {}", GetLastError());
            std::process::exit(3);
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        // T-5：**不**设 `JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK`。
        // 该标志允许「作业内进程自己创建的子进程」脱离作业，于是被沙箱
        // 收拢的进程只要 `start /b` 一下就能把孙进程放到作业外，`KILL_ON_JOB_CLOSE`
        // 也就收不到它——进程树隔离出现一个静默缺口。去掉后孙进程会自动
        // 继承作业归属；要显式脱离必须用 `CREATE_BREAKAWAY_FROM_JOB`，而作业
        // 没有设 `JOB_OBJECT_LIMIT_BREAKAWAY_OK`，那条路同样走不通。
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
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
        //
        // 受限路径**不能**加 CREATE_NO_WINDOW / CREATE_NEW_CONSOLE：受限下令牌
        // 下子进程会在 DLL 初始化期以 0xC0000142 死掉。只留 CREATE_SUSPENDED。
        let ok = match restricted_token {
            Some(token) => CreateProcessAsUserW(
                token,
                null(),
                command_line.as_mut_ptr(),
                null(),
                null(),
                TRUE,
                CREATE_SUSPENDED,
                null(),
                cwd_wide.as_ptr(),
                &startup,
                &mut process_info,
            ),
            None => CreateProcessW(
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
            ),
        };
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
        if let Some(token) = restricted_token {
            CloseHandle(token);
        }
        std::process::exit(code as i32);
    }
}