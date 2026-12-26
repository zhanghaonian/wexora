/**
 * Windows 电脑操作增强版：鼠标移动/点击/拖拽/滚轮、Unicode 文本输入（自动粘贴 + 恢复原剪贴板）、
 * 组合键与虚拟键码按键、前台窗口信息与光标位置。
 */
import { runWinPowerShell, USER32_CSHARP } from './win32PowerShell.js'

export interface ComputerActionResult {
  ok: boolean
  error?: string
  detail?: Record<string, unknown>
}

function validCoord(x: number, y: number): boolean {
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= 100_000 && Math.abs(y) <= 100_000
}

function buttonFlags(button: 'left' | 'right' | 'middle'): { down: number; up: number } {
  if (button === 'right') return { down: 0x0008, up: 0x0010 }
  if (button === 'middle') return { down: 0x0020, up: 0x0040 }
  return { down: 0x0002, up: 0x0004 }
}

export function mouseClick(
  x: number,
  y: number,
  options?: { button?: 'left' | 'right' | 'middle'; count?: number; doubleClick?: boolean },
): Promise<ComputerActionResult> {
  if (!validCoord(x, y)) return Promise.resolve({ ok: false, error: 'invalid mouse coordinates' })
  const flags = buttonFlags(options?.button ?? 'left')
  const count = options?.doubleClick === true ? 2 : Math.max(1, Math.min(3, Math.round(options?.count ?? 1)))
  const clickSeq = Array.from({ length: count }, () =>
    `[Wexora.Win32]::mouse_event(${flags.down},0,0,0,[UIntPtr]::Zero); [Wexora.Win32]::mouse_event(${flags.up},0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 45`,
  ).join(' ')
  return runWinPowerShell(
    `${USER32_CSHARP}\n[Wexora.Win32]::SetCursorPos(${Math.round(x)}, ${Math.round(y)}) | Out-Null; Start-Sleep -Milliseconds 30; ${clickSeq}`,
  ).then((r) => ({ ok: r.ok, ...(r.error === undefined ? {} : { error: r.error }) }))
}

export function mouseMove(x: number, y: number): Promise<ComputerActionResult> {
  if (!validCoord(x, y)) return Promise.resolve({ ok: false, error: 'invalid mouse coordinates' })
  return runWinPowerShell(`${USER32_CSHARP}\n[Wexora.Win32]::SetCursorPos(${Math.round(x)}, ${Math.round(y)}) | Out-Null`).then((r) => ({
    ok: r.ok,
    ...(r.error === undefined ? {} : { error: r.error }),
  }))
}

export function mouseDrag(fromX: number, fromY: number, toX: number, toY: number): Promise<ComputerActionResult> {
  if (!validCoord(fromX, fromY) || !validCoord(toX, toY)) return Promise.resolve({ ok: false, error: 'invalid drag coordinates' })
  const script = `
${USER32_CSHARP}
$x1 = ${Math.round(fromX)}; $y1 = ${Math.round(fromY)}; $x2 = ${Math.round(toX)}; $y2 = ${Math.round(toY)}
[Wexora.Win32]::SetCursorPos($x1, $y1) | Out-Null
Start-Sleep -Milliseconds 80
[Wexora.Win32]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero)
$steps = 24
for ($i = 1; $i -le $steps; $i++) {
  $nx = [int]($x1 + ($x2 - $x1) * $i / $steps)
  $ny = [int]($y1 + ($y2 - $y1) * $i / $steps)
  [Wexora.Win32]::SetCursorPos($nx, $ny) | Out-Null
  Start-Sleep -Milliseconds 14
}
Start-Sleep -Milliseconds 60
[Wexora.Win32]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)
`
  return runWinPowerShell(script).then((r) => ({ ok: r.ok, ...(r.error === undefined ? {} : { error: r.error }) }))
}

/** deltaY 采用网页约定：正值向下滚动，负值向上滚动。 */
export function mouseScroll(deltaY: number, x?: number, y?: number): Promise<ComputerActionResult> {
  if (!Number.isFinite(deltaY)) return Promise.resolve({ ok: false, error: 'deltaY must be finite' })
  const notches = Math.max(-25, Math.min(25, Math.round(deltaY / 120) || (deltaY > 0 ? 1 : -1)))
  const wheelDelta = -notches * 120
  const move = x !== undefined && y !== undefined && validCoord(x, y) ? `[Wexora.Win32]::SetCursorPos(${Math.round(x)}, ${Math.round(y)}) | Out-Null; ` : ''
  return runWinPowerShell(
    `${USER32_CSHARP}\n${move}[Wexora.Win32]::mouse_event(0x0800,0,0,${wheelDelta},[UIntPtr]::Zero)`,
  ).then((r) => ({ ok: r.ok, ...(r.error === undefined ? {} : { error: r.error }) }))
}

const SEND_KEYS_TOKENS: Record<string, string> = {
  '+': '{PLUS}',
  '^': '{CARET}',
  '%': '{PERCENT}',
  '~': '{TILDE}',
  '(': '{LPAREN}',
  ')': '{RPAREN}',
  '{': '{{}',
  '}': '{}}',
  '[': '{LBRACKET}',
  ']': '{RBRACKET}',
}

export function toSendKeysLiteral(text: string): string {
  let out = ''
  for (const ch of String(text ?? '')) {
    if (ch === '\r') continue
    if (ch === '\n') {
      out += '{ENTER}'
      continue
    }
    out += SEND_KEYS_TOKENS[ch] ?? ch
  }
  return out
}

export async function typeText(
  text: string,
  options?: { method?: 'auto' | 'paste' | 'keys'; clearFirst?: boolean },
): Promise<ComputerActionResult> {
  const value = String(text ?? '')
  if (value.length === 0) return { ok: false, error: 'text is required' }
  if (value.length > 50_000) return { ok: false, error: '单次输入文本超过 50,000 字符上限' }
  const method = options?.method ?? 'auto'
  const usePaste = method === 'paste' || (method === 'auto' && (value.length > 24 || /[^\x20-\x7e]/.test(value)))
  const clearPrefix = options?.clearFirst === true ? '$ws.SendWait(\'^a\'); Start-Sleep -Milliseconds 60; ' : ''

  if (usePaste) {
    const b64 = Buffer.from(value, 'utf8').toString('base64')
    const script = `
${USER32_CSHARP}
Add-Type -AssemblyName System.Windows.Forms
$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))
$backup = $null
$hadBackup = $false
try { $backup = [System.Windows.Forms.Clipboard]::GetText(); $hadBackup = $true } catch {}
try {
  [System.Windows.Forms.Clipboard]::SetText($t)
  Start-Sleep -Milliseconds 80
  $ws = New-Object -ComObject WScript.Shell
  ${clearPrefix}$ws.SendWait('^v')
  Start-Sleep -Milliseconds 220
} finally {
  if ($hadBackup) { try { if ($null -ne $backup -and $backup.Length -gt 0) { [System.Windows.Forms.Clipboard]::SetText($backup) } else { [System.Windows.Forms.Clipboard]::Clear() } } catch {} }
}
`
    const r = await runWinPowerShell(script, { timeoutMs: 20_000 })
    return { ok: r.ok, ...(r.error === undefined ? {} : { error: r.error }), detail: { method: 'paste' } }
  }

  const literal = toSendKeysLiteral(value)
  const payload = Buffer.from(literal, 'utf8').toString('base64')
  const clearKeys = options?.clearFirst === true ? '[System.Windows.Forms.SendKeys]::SendWait(\'^a\'); Start-Sleep -Milliseconds 60; ' : ''
  const r = await runWinPowerShell(`
${USER32_CSHARP}
$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}'))
Add-Type -AssemblyName System.Windows.Forms
${clearKeys}[System.Windows.Forms.SendKeys]::SendWait($t)
`)
  return { ok: r.ok, ...(r.error === undefined ? {} : { error: r.error }), detail: { method: 'keys' } }
}

interface ParsedKeyCombo {
  vk: number
  modifiers: number[]
}

const KEY_VK_MAP: Record<string, number> = {
  enter: 0x0d,
  return: 0x0d,
  tab: 0x09,
  esc: 0x1b,
  escape: 0x1b,
  space: 0x20,
  backspace: 0x08,
  delete: 0x2e,
  del: 0x2e,
  insert: 0x2d,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  up: 0x26,
  arrowup: 0x26,
  down: 0x28,
  arrowdown: 0x28,
  left: 0x25,
  arrowleft: 0x25,
  right: 0x27,
  arrowright: 0x27,
}

const MODIFIER_VK: Record<string, number> = {
  ctrl: 0x11,
  control: 0x11,
  alt: 0x12,
  shift: 0x10,
  win: 0x5b,
  meta: 0x5b,
  super: 0x5b,
}

export function parseKeyCombo(key: string): ParsedKeyCombo | null {
  const raw = String(key ?? '').trim()
  if (raw.length === 0) return null
  const braceMatch = /^\{([A-Za-z0-9]+)\}$/.exec(raw)
  const normalized = (braceMatch !== null ? braceMatch[1]! : raw).trim()
  if (normalized.toLowerCase().startsWith('ctrl+') || normalized.toLowerCase().startsWith('alt+') || normalized.toLowerCase().startsWith('shift+') || normalized.toLowerCase().startsWith('win+') || normalized.toLowerCase().startsWith('control+')) {
    const parts = normalized.split('+').map((p) => p.trim().toLowerCase()).filter(Boolean)
    const last = parts.pop()
    if (last === undefined) return null
    const modifiers: number[] = []
    for (const part of parts) {
      const vk = MODIFIER_VK[part]
      if (vk === undefined || modifiers.includes(vk)) return null
      modifiers.push(vk)
    }
    return keyVkOf(last, modifiers)
  }
  const lower = normalized.toLowerCase()
  return keyVkOf(lower, [])
}

function keyVkOf(keyName: string, modifiers: number[]): ParsedKeyCombo | null {
  const fn = /^f(\d{1,2})$/.exec(keyName)
  if (fn !== null) {
    const n = Number(fn[1])
    if (n >= 1 && n <= 24) return { vk: 0x70 + n - 1, modifiers }
  }
  if (KEY_VK_MAP[keyName] !== undefined) return { vk: KEY_VK_MAP[keyName]!, modifiers }
  if (/^[a-z0-9]$/.test(keyName)) return { vk: keyName.toUpperCase().charCodeAt(0), modifiers }
  const punct: Record<string, number> = { '-': 0xbd, '=': 0xbb, '[': 0xdb, ']': 0xdd, '\\': 0xdc, ';': 0xba, "'": 0xde, ',': 0xbc, '.': 0xbe, '/': 0xbf, '`': 0xc0 }
  if (punct[keyName] !== undefined) return { vk: punct[keyName]!, modifiers }
  return null
}

/** 模拟按键：支持 `ENTER` / `{ENTER}` / `ctrl+c` / `alt+f4` / `win+d` 等（虚拟键码直发，稳定处理中文键盘布局）。 */
export function pressKey(key: string): Promise<ComputerActionResult> {
  const combo = parseKeyCombo(key)
  if (combo === null) return Promise.resolve({ ok: false, error: 'unsupported key' })
  const script = [
    USER32_CSHARP,
    ...combo.modifiers.map((vk) => `[Wexora.Win32]::keybd_event(${vk},0,0,[UIntPtr]::Zero)`),
    `[Wexora.Win32]::keybd_event(${combo.vk},0,0,[UIntPtr]::Zero)`,
    'Start-Sleep -Milliseconds 30',
    `[Wexora.Win32]::keybd_event(${combo.vk},0,2,[UIntPtr]::Zero)`,
    ...combo.modifiers.slice().reverse().map((vk) => `[Wexora.Win32]::keybd_event(${vk},0,2,[UIntPtr]::Zero)`),
  ].join('\n')
  return runWinPowerShell(script).then((r) => ({ ok: r.ok, ...(r.error === undefined ? {} : { error: r.error }) }))
}

export interface DesktopObservation {
  screen: { left: number; top: number; width: number; height: number }
  cursor: { x: number; y: number }
  activeWindow?: { title: string; pid: number; handle: string; x: number; y: number; width: number; height: number }
}

export async function desktopInfo(): Promise<{ ok: boolean; info?: DesktopObservation; error?: string }> {
  const script = `
${USER32_CSHARP}
$sm = [Wexora.Win32]::GetSystemMetrics(76); $smTop = [Wexora.Win32]::GetSystemMetrics(77)
$sw = [Wexora.Win32]::GetSystemMetrics(78); $sh = [Wexora.Win32]::GetSystemMetrics(79)
$p = New-Object Wexora.Win32+POINT
[Wexora.Win32]::GetCursorPos([ref]$p) | Out-Null
$hwnd = [Wexora.Win32]::GetForegroundWindow()
$rect = New-Object Wexora.Win32+RECT
$active = $null
if ($hwnd -ne [IntPtr]::Zero -and [Wexora.Win32]::GetWindowRect($hwnd, [ref]$rect)) {
  $sb = New-Object System.Text.StringBuilder 512
  [Wexora.Win32]::GetWindowText($hwnd, $sb, 512) | Out-Null
  [uint32]$pidNum = 0
  [Wexora.Win32]::GetWindowThreadProcessId($hwnd, [ref]$pidNum) | Out-Null
  $active = @{ title = $sb.ToString(); pid = $pidNum; handle = $hwnd.ToInt64().ToString(); x = $rect.Left; y = $rect.Top; width = ($rect.Right - $rect.Left); height = ($rect.Bottom - $rect.Top) }
}
@{ screen = @{ left = $sm; top = $smTop; width = $sw; height = $sh }; cursor = @{ x = $p.X; y = $p.Y }; activeWindow = $active } | ConvertTo-Json -Depth 4 -Compress
`
  const r = await runWinPowerShell(script)
  if (!r.ok) return { ok: false, error: r.error }
  try {
    return { ok: true, info: JSON.parse(r.stdout.trim()) as DesktopObservation }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function focusWindow(target: { title?: string; pid?: number }): Promise<ComputerActionResult> {
  const script = `
${USER32_CSHARP}
$title = $args[0]
$targetPid = [uint32]$args[1]
$found = [IntPtr]::Zero
if ($title.Length -gt 0) {
  $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like ('*' + $title + '*') } | Select-Object -First 1
  if ($null -ne $procs) { $found = $procs.MainWindowHandle }
}
if ($found -eq [IntPtr]::Zero -and $targetPid -gt 0) {
  $p = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
  if ($null -ne $p) { $found = $p.MainWindowHandle }
}
if ($found -eq [IntPtr]::Zero) { [Console]::Error.WriteLine('window not found'); exit 3 }
if ([Wexora.Win32]::IsIconic($found)) { [Wexora.Win32]::ShowWindowAsync($found, 9) | Out-Null; Start-Sleep -Milliseconds 150 }
$fg = [Wexora.Win32]::GetForegroundWindow()
$curTid = [Wexora.Win32]::GetCurrentThreadId()
[uint32]$fgPid = 0
$fgTid = [Wexora.Win32]::GetWindowThreadProcessId($fg, [ref]$fgPid)
[Wexora.Win32]::AttachThreadInput($curTid, $fgTid, $true) | Out-Null
[Wexora.Win32]::ShowWindowAsync($found, 9) | Out-Null
[Wexora.Win32]::BringWindowToTop($found) | Out-Null
[Wexora.Win32]::SetForegroundWindow($found) | Out-Null
[Wexora.Win32]::AttachThreadInput($curTid, $fgTid, $false) | Out-Null
Start-Sleep -Milliseconds 180
$sb = New-Object System.Text.StringBuilder 512
[Wexora.Win32]::GetWindowText($found, $sb, 512) | Out-Null
@{ ok = $true; title = $sb.ToString() } | ConvertTo-Json -Compress
`
  return runWinPowerShell(script, {
    args: [target.title ?? '', String(Math.max(0, Math.round(target.pid ?? 0)))],
  }).then((r) => {
    if (!r.ok) return { ok: false, error: r.stderr.trim() || r.error }
    try {
      const parsed = JSON.parse(r.stdout.trim()) as { title?: string }
      return { ok: true, detail: { title: parsed.title ?? '' } }
    } catch {
      return { ok: true }
    }
  })
}
