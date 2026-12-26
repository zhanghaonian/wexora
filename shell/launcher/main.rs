//! Wexora 启动器：默认启用 Chromium 沙箱拉起真正的 Electron 主程序（U-3）。
//!
//! 背景：此前默认设 ELECTRON_DISABLE_SANDBOX=1，导致渲染进程整体无沙箱运行。
//! 现在默认移除该变量启用沙箱；仅当显式设 WEXORA_DISABLE_SANDBOX=1（或
//! WEXORA_ENABLE_SANDBOX=0）时才在启动前禁用。若受限 Windows 环境沙箱初始化
//! 仍失败（0x80000003 退出码），由主进程 main.ts 检测并一次性回退重启并告警。
//!
//! 关键：本文件用 `#![windows_subsystem = "windows"]` 编成 **GUI 子系统**，
//! 双击 `Wexora.exe` 不会弹出黑色控制台窗口（控制台子系统一定会弹）。
//! 出错时用 MessageBox 提示，而不是写 stderr（GUI 子系统没有控制台）。

#![cfg_attr(windows, windows_subsystem = "windows")]

use std::env;
use std::path::PathBuf;
use std::process::{Command, Stdio};

#[cfg(windows)]
fn show_error(message: &str) {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(hwnd: *const std::ffi::c_void, text: *const u16, caption: *const u16, flags: u32) -> i32;
    }

    let wide = |s: &str| -> Vec<u16> { OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect() };
    let text = wide(message);
    let caption = wide("Wexora");
    // MB_ICONERROR = 0x10
    unsafe {
        MessageBoxW(ptr::null(), text.as_ptr(), caption.as_ptr(), 0x10);
    }
}

#[cfg(not(windows))]
fn show_error(message: &str) {
    eprintln!("[Wexora] {}", message);
}

fn main() {
    let exe_path = env::current_exe().unwrap_or_else(|_| PathBuf::from("Wexora.exe"));
    let dir = exe_path.parent().unwrap_or_else(|| std::path::Path::new("."));
    let core = dir.join("Wexora-core.exe");

    // 防御性：若用户从源码目录双击了启动器而 core 不存在，给出明确提示而不是静默退出。
    if !core.exists() {
        show_error("找不到 Wexora-core.exe（应与本文件在同一目录）");
        std::process::exit(1);
    }

    // U-3：默认启用沙箱；仅显式 opt-out 时禁用，避免外部环境残留旧默认。
    let disable_sandbox = env::var("WEXORA_DISABLE_SANDBOX").ok().as_deref() == Some("1")
        || env::var("WEXORA_ENABLE_SANDBOX").ok().as_deref() == Some("0");
    if disable_sandbox {
        env::set_var("ELECTRON_DISABLE_SANDBOX", "1");
    } else {
        env::remove_var("ELECTRON_DISABLE_SANDBOX");
    }

    let mut cmd = Command::new(&core);
    cmd.current_dir(dir);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::null());
    cmd.stderr(Stdio::null());
    match cmd.status() {
        Ok(status) => {
            if let Some(code) = status.code() {
                std::process::exit(code);
            }
        }
        Err(error) => {
            show_error(&format!("启动失败：{}", error));
            std::process::exit(1);
        }
    }
}