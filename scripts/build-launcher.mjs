#!/usr/bin/env node
/**
 * 编译 Windows 沙箱兼容启动器 `shell/launcher/wexora-launcher.exe`。
 *
 * 为什么单独做成脚本：
 *   - Windows 的 rustc 默认在 `%USERPROFILE%\.cargo\bin`，未必在 PATH；
 *   - Git Bash / 部分机器 PATH 里 MSYS 的 `link.exe`（即 Unix `ln`）会抢在 MSVC
 *     `link.exe` 前面，报 `link: extra operand ...`；
 *   - 直接裸调 `rustc` 依赖调用方恰好配好了 vcvars 环境。
 *
 * 因此 Windows 下优先用 vswhere 找到 Visual Studio C++ 工具链，经 `vcvars64.bat`
 * 初始化 LIB / INCLUDE / MSVC link 后再调 rustc；找不到 vswhere 时回退直接 rustc。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(ROOT, 'shell', 'launcher', 'main.rs')
const OUT = path.join(ROOT, 'shell', 'launcher', 'wexora-launcher.exe')

function findRustc() {
  const local = path.join(process.env.USERPROFILE || '', '.cargo', 'bin', 'rustc.exe')
  if (process.platform === 'win32' && fs.existsSync(local)) return local
  return 'rustc'
}

function findVcvars64() {
  if (process.platform !== 'win32') return undefined
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const vswhere = path.join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  if (fs.existsSync(vswhere)) {
    try {
      const install = execFileSync(
        vswhere,
        ['-latest', '-products', '*', '-requires', 'Microsoft.VisualCpp.Tools.Host.x86.Target.x64', '-property', 'installationPath'],
        { encoding: 'utf8', windowsHide: true },
      ).trim().split(/\r?\n/)[0]
      if (install) {
        const bat = path.join(install, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat')
        if (fs.existsSync(bat)) return bat
      }
    } catch {
      /* vswhere 找不到则尝试默认路径 */
    }
  }
  const fallback = path.join(pf86, 'Microsoft Visual Studio', '2017', 'BuildTools', 'VC', 'Auxiliary', 'Build', 'vcvars64.bat')
  return fs.existsSync(fallback) ? fallback : undefined
}

const rustc = findRustc()
const rustcArgs = ['-O', '--edition', '2021', SRC, '-o', OUT]

if (process.platform === 'win32') {
  const vcvars = findVcvars64()
  if (vcvars) {
    // 写临时 .bat 再执行：避免 cmd /s /c 对多层嵌套引号的吞引号规则。
    const bat = path.join(os.tmpdir(), `wexora-launcher-${process.pid}.bat`)
    const lines = ['@echo off', `call "${vcvars}" >nul`, `if errorlevel 1 exit /b 1`, `"${rustc}" ${rustcArgs.map((a) => `"${a}"`).join(' ')}`, 'exit /b %errorlevel%']
    fs.writeFileSync(bat, lines.join('\r\n'), 'utf8')
    try {
      const r = spawnSync('cmd.exe', ['/d', '/c', bat], { cwd: ROOT, stdio: 'inherit', windowsHide: true })
      process.exit(r.status ?? 1)
    } finally {
      fs.rmSync(bat, { force: true })
    }
  }
}

const direct = spawnSync(rustc, rustcArgs, { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' })
if (direct.error) {
  console.error('[build-launcher] 找不到 rustc，请先安装 Rust（rustup）：https://rustup.rs', direct.error.message)
  process.exit(1)
}
process.exit(direct.status ?? 1)
