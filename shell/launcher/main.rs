//! Wexora 启动器：设置 ELECTRON_DISABLE_SANDBOX 后拉起真正的 Electron 主程序。
//!
//! 背景：受限 Windows 环境下 Chromium 沙箱初始化失败会让 Electron 以
//! 0x80000003 静默崩溃，且 main.js 里的 appendSwitch('no-sandbox') 太晚。
//! 环境变量必须在进程启动前设置，所以用一个极小的原生包装器。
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

    // 只在本机策略要求时禁用沙箱；用户可用环境变量反向控制。
    if env::var("WEXORA_ENABLE_SANDBOX").ok().as_deref() != Some("1") {
        env::set_var("ELECTRON_DISABLE_SANDBOX", "1");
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