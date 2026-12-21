/**
 * 剪贴板读写（P7-13，Windows PowerShell）。
 *
 * 非 Windows 返回不可用；不缓存历史，只读写当前剪贴板。
 */
import { spawn } from 'node:child_process'

function runPowerShell(script: string, input?: string): Promise<{ ok: boolean; text: string; error?: string }> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, text: '', error: 'clipboard is only supported on Windows' })
  }
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const proc = spawn('powershell', ['-NoProfile', '-Command', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const finish = (error?: string): void => {
      if (settled) return
      settled = true
      resolve({ ok: error === undefined, text: stdout.trim(), ...(error === undefined ? {} : { error }) })
    }
    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    proc.on('error', (error) => finish(String(error)))
    proc.on('close', (code) => {
      if (code === 0) finish()
      else finish(`powershell exit ${code}: ${stderr.slice(0, 300)}`)
    })
    if (input !== undefined) proc.stdin?.end(input, 'utf8')
    else proc.stdin?.end()
  })
}

export async function readClipboard(): Promise<{ ok: boolean; text: string; error?: string }> {
  return runPowerShell('Get-Clipboard -Raw')
}

export async function writeClipboard(text: string): Promise<{ ok: boolean; error?: string }> {
  const result = await runPowerShell('Set-Clipboard -Value ([Console]::In.ReadToEnd())', text)
  return { ok: result.ok, ...(result.error === undefined ? {} : { error: result.error }) }
}
