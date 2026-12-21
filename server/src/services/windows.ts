/**
 * 系统窗口识别 / 点击（P7-10，Windows UIAutomation）。
 */
import { spawn } from 'node:child_process'

export interface WindowInfo {
  title: string
  processId: number
  x: number
  y: number
  width: number
  height: number
}

function runPowerShell(script: string): Promise<{ ok: boolean; stdout: string; error?: string }> {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, stdout: '', error: 'Windows only' })
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const proc = spawn('powershell', ['-NoProfile', '-Command', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const finish = (error?: string): void => {
      if (settled) return
      settled = true
      resolve({ ok: error === undefined, stdout, ...(error === undefined ? {} : { error }) })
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

const LIST_SCRIPT = [
  'Add-Type -AssemblyName UIAutomationClient',
  'Add-Type -AssemblyName UIAutomationTypes',
  '$root = [System.Windows.Automation.AutomationElement]::RootElement',
  '$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsOffscreenProperty, $false)',
  '$windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)',
  'foreach ($w in $windows) {',
  '  $name = $w.Current.Name',
  '  if ([string]::IsNullOrWhiteSpace($name)) { continue }',
  '  $r = $w.Current.BoundingRectangle',
  '  if ($r.Width -le 0 -or $r.Height -le 0) { continue }',
  '  "{0}`t{1}`t{2}`t{3}`t{4}`t{5}" -f $name, $w.Current.ProcessId, [int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height',
  '}',
].join('\n')

export async function listWindows(): Promise<{ ok: boolean; windows: WindowInfo[]; error?: string }> {
  const result = await runPowerShell(LIST_SCRIPT)
  if (!result.ok) return { ok: false, windows: [], error: result.error }
  const windows: WindowInfo[] = []
  for (const line of result.stdout.split(/\r?\n/)) {
    const parts = line.split('\t')
    if (parts.length < 6) continue
    windows.push({
      title: parts[0] as string,
      processId: Number(parts[1]),
      x: Number(parts[2]),
      y: Number(parts[3]),
      width: Number(parts[4]),
      height: Number(parts[5]),
    })
  }
  return { ok: true, windows }
}

export async function clickWindow(title: string): Promise<{ ok: boolean; error?: string }> {
  const safe = String(title ?? '').replace(/'/g, "''")
  const script = [
    'Add-Type -AssemblyName UIAutomationClient',
    'Add-Type -AssemblyName UIAutomationTypes',
    'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr hWnd);\' -Name Win32Fg -Namespace W',
    '$root = [System.Windows.Automation.AutomationElement]::RootElement',
    `$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, '${safe}')`,
    '$w = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)',
    'if ($null -eq $w) { exit 3 }',
    '$r = $w.Current.BoundingRectangle',
    '[W.Win32Fg]::SetForegroundWindow($w.Current.NativeWindowHandle)',
    '$x = [int]($r.X + $r.Width / 2)',
    '$y = [int]($r.Y + $r.Height / 2)',
    'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint data, System.IntPtr extra);\' -Name Win32Mouse -Namespace W',
    '[W.Win32Mouse]::SetCursorPos($x, $y)',
    '[W.Win32Mouse]::mouse_event(0x0002, 0, 0, 0, [System.IntPtr]::Zero)',
    '[W.Win32Mouse]::mouse_event(0x0004, 0, 0, 0, [System.IntPtr]::Zero)',
  ].join('\n')
  const result = await runPowerShell(script)
  return { ok: result.ok, ...(result.ok ? {} : { error: result.error ?? 'window not found' }) }
}
