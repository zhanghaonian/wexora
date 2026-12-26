/**
 * Windows 屏幕截图增强版：支持全部显示器（虚拟屏，含负坐标）/ 指定矩形 / 指定窗口、
 * DPI 感知、可选坐标网格叠加，并同步返回给视觉模型的压缩 JPEG 预览。
 */
import fs from 'node:fs'
import path from 'node:path'
import { runWinPowerShell, USER32_CSHARP } from './win32PowerShell.js'

export interface CaptureOptions {
  x?: number
  y?: number
  width?: number
  height?: number
  windowTitle?: string
  /** 叠加带屏幕坐标的网格，便于视觉模型精确定位。 */
  grid?: boolean
  /** 回传给模型的预览图最大宽度（默认 1600）。 */
  previewMaxWidth?: number
  signal?: AbortSignal
}

export interface CaptureResult {
  ok: boolean
  path: string
  width?: number
  height?: number
  originX?: number
  originY?: number
  bytes?: number
  preview?: { data: string; mimeType: string }
  error?: string
}

export function captureScreen(target: string, options: CaptureOptions = {}): Promise<CaptureResult> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, path: target, error: 'screen capture is only supported on Windows' })
  }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const previewMaxWidth = Math.max(400, Math.min(2560, Math.round(options.previewMaxWidth ?? 1600)))
  const script = `
${USER32_CSHARP}
Add-Type -AssemblyName System.Drawing
$left = [Wexora.Win32]::GetSystemMetrics(76)
$top = [Wexora.Win32]::GetSystemMetrics(77)
$width = [Wexora.Win32]::GetSystemMetrics(78)
$height = [Wexora.Win32]::GetSystemMetrics(79)

$winTitle = $args[1]
if ($winTitle.Length -gt 0) {
  $p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like ('*' + $winTitle + '*') } | Select-Object -First 1
  if ($null -eq $p) { [Console]::Error.WriteLine('window not found: ' + $winTitle); exit 3 }
  $r = New-Object Wexora.Win32+RECT
  if (-not [Wexora.Win32]::GetWindowRect($p.MainWindowHandle, [ref]$r)) { [Console]::Error.WriteLine('GetWindowRect failed'); exit 4 }
  $left = $r.Left; $top = $r.Top; $width = $r.Right - $r.Left; $height = $r.Bottom - $r.Top
} else {
  $gx = $args[2]; $gy = $args[3]; $gw = $args[4]; $gh = $args[5]
  if ($gw -gt 0 -and $gh -gt 0) { $left = [int]$gx; $top = [int]$gy; $width = [int]$gw; $height = [int]$gh }
}
$width = [Math]::Max(1, $width); $height = [Math]::Max(1, $height)

$bmp = New-Object System.Drawing.Bitmap $width, $height
$gfx = [System.Drawing.Graphics]::FromImage($bmp)
$gfx.CopyFromScreen($left, $top, 0, 0, (New-Object System.Drawing.Size $width, $height), [System.Drawing.CopyPixelOperation]::SourceCopy)

if ($args[6] -eq '1') {
  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(95, 255, 90, 0)), 1
  $font = New-Object System.Drawing.Font('Arial', 11, [System.Drawing.FontStyle]::Bold)
  $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(220, 255, 90, 0))
  for ($gx = 0; $gx -lt $width; $gx += 100) {
    $gfx.DrawLine($pen, $gx, 0, $gx, $height)
    $gfx.DrawString([string]($left + $gx), $font, $brush, ($gx + 3), 4)
  }
  for ($gy = 0; $gy -lt $height; $gy += 100) {
    $gfx.DrawLine($pen, 0, $gy, $width, $gy)
    $gfx.DrawString([string]($top + $gy), $font, $brush, 4, ($gy + 3))
  }
  $pen.Dispose(); $font.Dispose(); $brush.Dispose()
}

$target = $args[0]
$bmp.Save($target, [System.Drawing.Imaging.ImageFormat]::Png)

$pw = [Math]::Min(${previewMaxWidth}, $width)
$ph = [int][Math]::Round($height * ($pw / [double]$width))
$pbitmap = New-Object System.Drawing.Bitmap $pw, $ph
$pgfx = [System.Drawing.Graphics]::FromImage($pbitmap)
$pgfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$pgfx.DrawImage($bmp, 0, 0, $pw, $ph)
$ms = New-Object System.IO.MemoryStream
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
$ep = New-Object System.Drawing.Imaging.EncoderParameters 1
$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter -ArgumentList ([System.Drawing.Imaging.Encoder]::Quality), ([long]78)
$pbitmap.Save($ms, $codec, $ep)
$b64 = [Convert]::ToBase64String($ms.ToArray())

$gfx.Dispose(); $bmp.Dispose(); $pgfx.Dispose(); $pbitmap.Dispose(); $ms.Dispose(); $ep.Dispose()
Write-Output ('META:' + $width + ',' + $height + ',' + $left + ',' + $top)
Write-Output ('PREVIEW:' + $b64)
`
  const args = [
    target,
    options.windowTitle ?? '',
    String(Math.round(options.x ?? 0)),
    String(Math.round(options.y ?? 0)),
    String(Math.round(options.width ?? 0)),
    String(Math.round(options.height ?? 0)),
    options.grid === true ? '1' : '0',
  ]
  return runWinPowerShell(script, { args, timeoutMs: 30_000, ...(options.signal === undefined ? {} : { signal: options.signal }) }).then((r) => {
    if (!r.ok || !fs.existsSync(target)) {
      return { ok: false, path: target, error: (r.stderr.trim() || r.error || '截图失败') }
    }
    let width: number | undefined
    let height: number | undefined
    let originX: number | undefined
    let originY: number | undefined
    let preview: { data: string; mimeType: string } | undefined
    for (const line of r.stdout.split(/\r?\n/)) {
      if (line.startsWith('META:')) {
        const parts = line.slice(5).trim().split(',').map(Number)
        if (parts.length === 4 && parts.every(Number.isFinite)) {
          width = parts[0]; height = parts[1]; originX = parts[2]; originY = parts[3]
        }
      } else if (line.startsWith('PREVIEW:')) {
        preview = { data: line.slice(8).trim(), mimeType: 'image/jpeg' }
      }
    }
    return {
      ok: true,
      path: target,
      ...(width === undefined ? {} : { width, height, originX, originY }),
      bytes: fs.statSync(target).size,
      ...(preview === undefined ? {} : { preview }),
    }
  })
}

const RECORD_SCRIPT = [
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();\' -Name Dpi -Namespace W',
  '[W.Dpi]::SetProcessDPIAware() | Out-Null',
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
].join('\n')

export function recordScreen(
  dir: string,
  durationMs: number,
  fps = 2,
): Promise<{ ok: boolean; frames: number; dir: string; error?: string }> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, frames: 0, dir, error: 'screen recording is only supported on Windows' })
  }
  const duration = Math.max(0.5, Math.min(60, durationMs / 1000))
  const interval = Math.max(100, Math.round(1000 / Math.max(1, Math.min(10, fps))))
  fs.mkdirSync(dir, { recursive: true })
  return runWinPowerShell(RECORD_SCRIPT, {
    args: [dir, String(duration), String(interval)],
    timeoutMs: duration * 1000 + 30_000,
  }).then((r) => {
    const frames = Number(r.stdout.trim().split(/\s+/).pop()) || 0
    return {
      ok: r.ok,
      frames,
      dir,
      ...(r.error === undefined ? {} : { error: r.error }),
    }
  })
}
