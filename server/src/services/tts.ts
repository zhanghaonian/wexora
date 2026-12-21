/**
 * 语音合成（P7-08，Windows SAPI）。
 *
 * 用 PowerShell System.Speech.Synthesis 朗读文本；非 Windows 返回不可用。
 */
import { spawn } from 'node:child_process'

export function speak(text: string, options: { rate?: number; volume?: number } = {}): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: 'tts is only supported on Windows' })
  const content = String(text ?? '').slice(0, 2_000)
  if (content.trim().length === 0) return Promise.resolve({ ok: false, error: 'text is empty' })
  const rate = Math.max(-10, Math.min(10, Math.round(options.rate ?? 0)))
  const volume = Math.max(0, Math.min(100, Math.round(options.volume ?? 100)))
  const script = [
    'Add-Type -AssemblyName System.Speech',
    '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    `$s.Rate = ${rate}`,
    `$s.Volume = ${volume}`,
    `$s.Speak([Console]::In.ReadToEnd())`,
    '$s.Dispose()',
  ].join('; ')
  return new Promise((resolve) => {
    let stderr = ''
    let settled = false
    const proc = spawn('powershell', ['-NoProfile', '-Command', script], {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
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
    proc.stdin?.end(content, 'utf8')
  })
}
