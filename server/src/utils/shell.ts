/**
 * Windows shell 解析与沙箱 argv 翻译。
 *
 * 背景（P0-1）：`CreateProcessW` 在 `lpApplicationName` 为 NULL 时，搜索顺序是
 * 「可执行文件目录 → 当前目录 → System32 → 16 位系统目录 → Windows 目录 → PATH」。
 * 也就是说 System32 里的 `bash.exe`（WSL 启动器）会先于 PATH 里的 Git Bash 命中。
 * 装了 WSL 但没装发行版的机器上，`bash` 会直接报「没有已安装的分发」。
 *
 * 这里显式解析出非 WSL 的 bash 绝对路径，沙箱与普通 spawn 都用它。
 */
import fs from 'node:fs'
import path from 'node:path'

export type ShellKind = 'cmd' | 'bash' | 'powershell'

let cachedBash: string | undefined

/**
 * 解析 bash 可执行文件。
 *
 * 优先 `WEXORA_BASH`，其次常见 Git 安装位置，最后按 PATH 查找但跳过
 * System32 / WindowsApps（WSL 与 Store 别名都在那里）。
 */
export function resolveBashPath(): string {
  if (process.platform !== 'win32') return 'bash'
  if (cachedBash !== undefined) return cachedBash

  const explicit = process.env.WEXORA_BASH?.trim()
  if (explicit !== undefined && explicit.length > 0 && fs.existsSync(explicit)) {
    cachedBash = explicit
    return cachedBash
  }

  const candidates: string[] = []
  for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
    if (root === undefined || root.length === 0) continue
    candidates.push(path.join(root, 'Git', 'bin', 'bash.exe'))
    candidates.push(path.join(root, 'Git', 'usr', 'bin', 'bash.exe'))
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir.length === 0) continue
    const upper = dir.toUpperCase()
    if (upper.includes('\\SYSTEM32') || upper.includes('/SYSTEM32')) continue
    if (upper.includes('\\WINDOWSAPPS') || upper.includes('/WINDOWSAPPS')) continue
    candidates.push(path.join(dir, 'bash.exe'))
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        cachedBash = candidate
        return cachedBash
      }
    } catch {
      /* 不可读的路径跳过 */
    }
  }
  cachedBash = 'bash'
  return cachedBash
}

/**
 * 把「shell + 命令」翻译成 argv，供 `wexora-sandbox.exe` 直接 `CreateProcess`。
 *
 * 返回 undefined 表示该组合无法用 argv 表达（例如 bash / powershell 还没
 * 生成临时脚本），调用方回退到 `shell: true` 的普通 spawn。
 */
export function sandboxArgvFor(
  shell: ShellKind,
  command: string,
  tempFile: string | undefined,
): string[] | undefined {
  if (process.platform !== 'win32') return undefined
  if (shell === 'cmd') return ['cmd', '/c', command]
  if (tempFile === undefined) return undefined
  if (shell === 'bash') return [resolveBashPath(), tempFile]
  return ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tempFile]
}

/**
 * 拼出 `wexora-sandbox.exe` 的完整 argv（含辅助进程自己的参数）。
 *
 * 抽成一个函数的原因：三个调用点（`run_command` / `job_start` / `notebook`）
 * 之前各自手写 `['--cwd', cwd, '--', ...argv]`，写入限制参数一旦加进来，
 * 三处必然漏一处——漏掉的那条路径就静默变成无限制执行。
 *
 * `writeArgs` 由 `sandbox/helper.ts` 的 `sandboxWriteArgs()` 产出；为空数组
 * 表示不加写入限制（辅助进程缺失 / 旧版本 / 非 Windows）。
 */
export function sandboxHelperArgs(
  commandArgv: string[],
  options: { cwd: string; writeArgs?: string[] },
): string[] {
  return ['--cwd', options.cwd, ...(options.writeArgs ?? []), '--', ...commandArgv]
}

/**
 * 普通 `spawn(..., { shell: true })` 用的命令字符串。
 *
 * bash / powershell 走临时脚本文件（换行与引号都安全）；路径带空格时显式加引号。
 */
export function shellSpawnCommand(
  shell: ShellKind,
  command: string,
  tempFile: string | undefined,
): string {
  if (process.platform !== 'win32') return command
  if (shell === 'bash') {
    if (tempFile === undefined) return command
    return `"${resolveBashPath()}" "${tempFile}"`
  }
  if (shell === 'powershell') {
    if (tempFile === undefined) return command
    return `powershell -NoProfile -ExecutionPolicy Bypass -File "${tempFile}"`
  }
  return command
}