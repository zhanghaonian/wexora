/**
 * 电脑操作（P7-10，Windows PowerShell 最小版）。
 *
 * 只支持鼠标点击 / 键盘输入；不做窗口识别、控件树、录屏。
 */
import { spawn } from 'node:child_process'

function runPowerShell(script: string): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: 'computer use is only supported on Windows' })
  return new Promise((resolve) => {
    let stderr = ''
    let settled = false
    const proc = spawn('powershell', ['-NoProfile', '-Command', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const finish = (error?: string): void => {
      if (settled) return
      settled = true
      resolve({ ok: error === undefined, ...(error === undefined ? {} : { error }) })
    }
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    proc.on('error', (error) => finish(String(error)))
    proc.on('close', (code) => {
      if (code === 0) finish()
      else finish(`powershell exit ${code}: ${stderr.slice(0, 300)}`)
    })
  })
}

export function mouseClick(x: number, y: number): Promise<{ ok: boolean; error?: string }> {
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint data, System.IntPtr extra);\' -Name Win32 -Namespace W',
    `[W.Win32]::SetCursorPos(${Math.round(x)}, ${Math.round(y)})`,
    '[W.Win32]::mouse_event(0x0002, 0, 0, 0, [System.IntPtr]::Zero)',
    '[W.Win32]::mouse_event(0x0004, 0, 0, 0, [System.IntPtr]::Zero)',
  ].join('; ')
  return runPowerShell(script)
}

export function typeText(text: string): Promise<{ ok: boolean; error?: string }> {
  const escaped = String(text ?? '')
    .replace(/[`]/g, '``')
    .replace(/\r?\n/g, '{ENTER}')
    .replace(/([{}])/g, '{$1}')
  return runPowerShell(
    `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${escaped.replace(/'/g, "''")}')`,
  )
}

export function pressKey(key: string): Promise<{ ok: boolean; error?: string }> {
  const allowed = /^(?:\{[A-Za-z0-9]+\}|[A-Za-z0-9])$/
  const value = String(key ?? '')
  if (!allowed.test(value)) return Promise.resolve({ ok: false, error: 'unsupported key' })
  return runPowerShell(
    `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${value}')`,
  )
}
