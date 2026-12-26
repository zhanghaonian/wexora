/**
 * 共享 Windows PowerShell 执行器。
 *
 * 设计要点：
 *   - 脚本写入临时 UTF-8 BOM `.ps1` 并以 `-File` 执行，避免 -Command 命令行长度与引号转义问题；
 *   - 参数通过 spawn argv 传递（`$args[...]`），不拼进脚本字符串，彻底防注入；
 *   - 强制 `[Console]::OutputEncoding = UTF8`，保证中文窗口标题 / UIAutomation 名称不乱码；
 *   - 超时与外部 AbortSignal 触发 taskkill 进程树清理；退出后清理临时脚本。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export interface PsResult {
  ok: boolean
  stdout: string
  stderr: string
  code: number | null
  error?: string
}

export interface PsOptions {
  args?: string[]
  timeoutMs?: number
  signal?: AbortSignal
}

const UTF8_PREFIX = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; $ErrorActionPreference = \'Stop\';'

export function runWinPowerShell(script: string, options: PsOptions = {}): Promise<PsResult> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, stdout: '', stderr: '', code: null, error: '仅支持 Windows 系统' })
  }
  const timeoutMs = Math.max(500, Math.min(180_000, options.timeoutMs ?? 20_000))
  const file = path.join(os.tmpdir(), `wexora-ps-${randomUUID()}.ps1`)
  const body = script.startsWith('param(') || script.startsWith('param (')
    ? script
    : `${UTF8_PREFIX}\n${script}`

  try {
    fs.writeFileSync(file, `﻿${body}`, 'utf8')
  } catch (error) {
    return Promise.resolve({
      ok: false,
      stdout: '',
      stderr: '',
      code: null,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...(options.args ?? [])], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const cleanupFile = (): void => {
      try {
        fs.rmSync(file, { force: true })
      } catch {
        /* 稍后由系统清理 */
      }
    }

    const killTree = (): void => {
      try {
        proc.kill()
      } catch {
        /* ignore */
      }
      if (proc.pid !== undefined) {
        try {
          spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref()
        } catch {
          /* ignore */
        }
      }
    }

    const timer = setTimeout(() => {
      if (settled) return
      killTree()
      finish(`PowerShell 执行超时（${timeoutMs}ms）`)
    }, timeoutMs)
    timer.unref?.()

    const onAbort = (): void => {
      killTree()
      finish('操作已取消')
    }

    function finish(error?: string, code: number | null = proc.exitCode): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      cleanupFile()
      resolve({
        ok: error === undefined && code === 0,
        stdout,
        stderr,
        code,
        ...(error === undefined && code === 0 ? {} : { error: error ?? `powershell exit ${String(code)}: ${stderr.slice(0, 500)}` }),
      })
    }

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout = (stdout + chunk.toString('utf8')).slice(0, 4_000_000)
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(0, 200_000)
    })
    proc.on('error', (error) => finish(error.message))
    proc.on('close', (code) => finish(code === 0 ? undefined : undefined, code))

    if (options.signal !== undefined) {
      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

/** 在 PowerShell 脚本里调用 user32 的通用 P/Invoke 类型（自动防重复 Add-Type 冲突）。 */
export const USER32_CSHARP = `
if (-not ([System.Management.Automation.PSTypeName]'Wexora.Win32').Type) {
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace Wexora {
  public static class Win32 {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  }
}
'@
}
[Wexora.Win32]::SetProcessDPIAware() | Out-Null
`
