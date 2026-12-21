/**
 * 屏幕截图（P7-14，Windows PowerShell + System.Drawing）。
 *
 * 只截主屏幕；录屏未做。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const SCRIPT = [
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  '$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
  '$bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height',
  '$gfx = [System.Drawing.Graphics]::FromImage($bmp)',
  '$gfx.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)',
  '$out = $args[0]',
  '$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)',
  '$gfx.Dispose()',
  '$bmp.Dispose()',
].join('; ')

export function captureScreen(target: string): Promise<{ ok: boolean; path: string; error?: string }> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, path: target, error: 'screenshot is only supported on Windows' })
  }
  const dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true })
  return new Promise((resolve) => {
    let stderr = ''
    let settled = false
    const proc = spawn('powershell', ['-NoProfile', '-Command', SCRIPT, target], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const finish = (error?: string): void => {
      if (settled) return
      settled = true
      resolve({ ok: error === undefined && fs.existsSync(target), path: target, ...(error === undefined ? {} : { error }) })
    }
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    proc.on('error', (error) => finish(String(error)))
    proc.on('close', (code) => {
      if (code === 0 && fs.existsSync(target)) finish()
      else finish(`powershell exit ${code}: ${stderr.slice(0, 300)}`)
    })
  })
}

const RECORD_SCRIPT = [
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  '$dir = $args[0]',
  '$duration = [double]$args[1]',
  '$interval = [int]$args[2]',
  '$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
  '$sw = [Diagnostics.Stopwatch]::StartNew()',
  '$i = 0',
  'while ($sw.Elapsed.TotalSeconds -lt $duration) {',
  '  $bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height',
  '  $gfx = [System.Drawing.Graphics]::FromImage($bmp)',
  '  $gfx.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)',
  '  $bmp.Save((Join-Path $dir ("frame-{0:D5}.png" -f $i)), [System.Drawing.Imaging.ImageFormat]::Png)',
  '  $gfx.Dispose()',
  '  $bmp.Dispose()',
  '  $i += 1',
  '  Start-Sleep -Milliseconds $interval',
  '}',
  'Write-Output $i',
].join('; ')

/** 屏幕录制（P7-14）：按 fps 截帧到目录，返回帧数。 */
export function recordScreen(
  dir: string,
  durationMs: number,
  fps = 2,
): Promise<{ ok: boolean; frames: number; dir: string; error?: string }> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, frames: 0, dir, error: 'screen recording is only supported on Windows' })
  }
  const duration = Math.max(1, Math.min(300, durationMs / 1000))
  const interval = Math.max(100, Math.round(1000 / Math.max(1, Math.min(10, fps))))
  fs.mkdirSync(dir, { recursive: true })
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const proc = spawn('powershell', ['-NoProfile', '-Command', RECORD_SCRIPT, dir, String(duration), String(interval)], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const finish = (error?: string): void => {
      if (settled) return
      settled = true
      const frames = Number(stdout.trim()) || 0
      resolve({ ok: error === undefined, frames, dir, ...(error === undefined ? {} : { error }) })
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
  })
}
