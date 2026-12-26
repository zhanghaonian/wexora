/**
 * 用操作系统默认应用打开文件或目录（后端 `host.openPath` 实现）。
 *
 * 不拼 shell 字符串（避免路径含 `&` / 引号时命令注入）：Windows 直接用
 * `explorer.exe <abs>`（文件走系统文件关联、目录打开资源管理器），
 * macOS 用 `open`，Linux 用 `xdg-open`，全部参数数组 + `shell: false`。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

export function openPathWithSystem(target: string): void {
  const trimmed = String(target ?? '').trim()
  if (trimmed.length === 0) throw new Error('path is required')
  const absolute = path.resolve(trimmed)
  if (!fs.existsSync(absolute)) throw new Error(`path does not exist: ${absolute}`)

  let command: string
  let args: string[]
  if (process.platform === 'win32') {
    command = 'explorer.exe'
    args = [absolute]
  } else if (process.platform === 'darwin') {
    command = 'open'
    args = [absolute]
  } else {
    command = 'xdg-open'
    args = [absolute]
  }

  const child = spawn(command, args, { detached: true, stdio: 'ignore', shell: false })
  // spawn 失败（例如 Linux 无 xdg-open）走异步 error 事件；必须挂监听防止未处理异常崩溃。
  child.on('error', (error) => {
    console.warn('[wexora-server] 系统打开路径失败：', error.message)
  })
  child.unref()
}

/** 在系统文件管理器中「选中并显示」目标文件（Windows explorer /select、macOS open -R）。 */
export function revealPathWithSystem(target: string): void {
  const trimmed = String(target ?? '').trim()
  if (trimmed.length === 0) throw new Error('path is required')
  const absolute = path.resolve(trimmed)
  if (!fs.existsSync(absolute)) throw new Error(`path does not exist: ${absolute}`)

  let command: string
  let args: string[]
  if (process.platform === 'win32') {
    command = 'explorer.exe'
    args = [`/select,${absolute}`]
  } else if (process.platform === 'darwin') {
    command = 'open'
    args = ['-R', absolute]
  } else {
    command = 'xdg-open'
    args = [fs.statSync(absolute).isDirectory() ? absolute : path.dirname(absolute)]
  }

  const child = spawn(command, args, { detached: true, stdio: 'ignore', shell: false })
  child.on('error', (error) => {
    console.warn('[wexora-server] 在文件管理器中显示失败：', error.message)
  })
  child.unref()
}
