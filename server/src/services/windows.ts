/**
 * Windows 窗口与 UIAutomation 控件树（P7-10 增强版）。
 *
 * - 窗口枚举输出 JSON，避免标题含 Tab / 引号时 TSV 解析错位；
 * - 支持按标题子串聚焦、点击；
 * - 支持读取可交互控件树（按钮 / 输入框 / 复选框 / 列表项 / 菜单等）与原生 UIA 模式操作
 *   （Invoke / ValuePattern.SetValue / Toggle / Select），不再只能盲点窗口中心坐标。
 */
import { runWinPowerShell, USER32_CSHARP } from './win32PowerShell.js'

export interface WindowInfo {
  title: string
  processId: number
  x: number
  y: number
  width: number
  height: number
  handle?: string
}

const FIND_TARGET_PS = `
$title = $args[0]
$targetPid = [uint32]$args[1]
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsOffscreenProperty, $false)
$windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
$target = $null
foreach ($w in $windows) {
  $r = $w.Current.BoundingRectangle
  if ($r.Width -le 10 -or $r.Height -le 10) { continue }
  if ($targetPid -gt 0 -and $w.Current.ProcessId -eq $targetPid) { $target = $w; break }
  if ($title.Length -gt 0 -and $w.Current.Name -like ('*' + $title + '*')) { $target = $w; break }
}
`

export async function listWindows(): Promise<{ ok: boolean; windows: WindowInfo[]; error?: string }> {
  const script = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
${USER32_CSHARP}
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsOffscreenProperty, $false)
$windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
$out = @()
foreach ($w in $windows) {
  try {
    $name = $w.Current.Name
    if ([string]::IsNullOrWhiteSpace($name)) { continue }
    $r = $w.Current.BoundingRectangle
    if ($r.Width -le 20 -or $r.Height -le 20) { continue }
    $out += @{ title = $name; processId = $w.Current.ProcessId; x = [int]$r.X; y = [int]$r.Y; width = [int]$r.Width; height = [int]$r.Height; handle = [string]$w.Current.NativeWindowHandle }
  } catch {}
}
if ($out.Count -eq 0) { '[]' } else { $out | ConvertTo-Json -Compress -Depth 3 }
`
  const result = await runWinPowerShell(script, { timeoutMs: 20_000 })
  if (!result.ok) return { ok: false, windows: [], error: result.error }
  try {
    const raw = result.stdout.trim()
    if (raw.length === 0) return { ok: true, windows: [] }
    const parsed = JSON.parse(raw) as WindowInfo | WindowInfo[]
    const list = Array.isArray(parsed) ? parsed : [parsed]
    return { ok: true, windows: list.filter((item) => item !== null && typeof item.title === 'string') }
  } catch (error) {
    return { ok: false, windows: [], error: error instanceof Error ? error.message : String(error) }
  }
}

export async function clickWindow(title: string, options?: { button?: 'left' | 'right' | 'middle' }): Promise<{ ok: boolean; error?: string }> {
  const flags = options?.button === 'right' ? [0x0008, 0x0010] : options?.button === 'middle' ? [0x0020, 0x0040] : [0x0002, 0x0004]
  const script = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
${USER32_CSHARP}
${FIND_TARGET_PS}
if ($null -eq $target) { [Console]::Error.WriteLine('window not found: ' + $title); exit 3 }
$hwnd = [IntPtr][int64]$target.Current.NativeWindowHandle
if ([Wexora.Win32]::IsIconic($hwnd)) { [Wexora.Win32]::ShowWindowAsync($hwnd, 9) | Out-Null; Start-Sleep -Milliseconds 150 }
[Wexora.Win32]::SetForegroundWindow($hwnd) | Out-Null
Start-Sleep -Milliseconds 120
$r = $target.Current.BoundingRectangle
$x = [int]($r.X + $r.Width / 2)
$y = [int]($r.Y + $r.Height / 2)
[Wexora.Win32]::SetCursorPos($x, $y) | Out-Null
[Wexora.Win32]::mouse_event(${flags[0]}, 0, 0, 0, [UIntPtr]::Zero)
[Wexora.Win32]::mouse_event(${flags[1]}, 0, 0, 0, [UIntPtr]::Zero)
`
  const result = await runWinPowerShell(script, { args: [title, '0'], timeoutMs: 20_000 })
  return { ok: result.ok, ...(result.ok ? {} : { error: result.stderr.trim() || result.error }) }
}

export interface UiElementInfo {
  id: string
  name: string
  automationId?: string
  controlType: string
  className?: string
  enabled: boolean
  x: number
  y: number
  width: number
  height: number
  centerX: number
  centerY: number
}

const ACTIONABLE_TYPES_PS = `
$ct = [System.Windows.Automation.ControlType]
$typeVals = @($ct::Button, $ct::Edit, $ct::CheckBox, $ct::RadioButton, $ct::ComboBox, $ct::ListItem, $ct::MenuItem, $ct::TabItem, $ct::Hyperlink, $ct::TreeItem, $ct::SplitButton, $ct::Slider)
$conds = @()
foreach ($tv in $typeVals) { $conds += (New-Object System.Windows.Automation.PropertyCondition -ArgumentList ([System.Windows.Automation.AutomationElement]::ControlTypeProperty), $tv) }
$orType = New-Object System.Windows.Automation.OrCondition($conds)
$visible = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsOffscreenProperty, $false)
$cond = New-Object System.Windows.Automation.AndCondition($visible, $orType)
`

export async function listUiElements(
  target: { title?: string; pid?: number } = {},
  options: { maxItems?: number } = {},
): Promise<{ ok: boolean; elements: UiElementInfo[]; windowTitle?: string; error?: string }> {
  const maxItems = Math.max(10, Math.min(300, Math.round(options.maxItems ?? 150)))
  const script = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
${USER32_CSHARP}
$title = $args[0]
$targetPid = [uint32]$args[1]
$target = $null
if ($title.Length -gt 0 -or $targetPid -gt 0) {
  ${FIND_TARGET_PS}
} else {
  $hwnd = [Wexora.Win32]::GetForegroundWindow()
  if ($hwnd -ne [IntPtr]::Zero) { $target = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd) }
}
if ($null -eq $target) { [Console]::Error.WriteLine('target window not found'); exit 3 }
${ACTIONABLE_TYPES_PS}
$nodes = $target.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
if ($nodes.Count -lt 2) {
  # 老派 Win32 / 自定义控件桥接可能把 Button/Edit 都暴露成 Pane（AutomationId 是句柄数字，输入框初始 Name 为空）。
  $allNodes = $target.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $list = New-Object System.Collections.ArrayList
  foreach ($n in $allNodes) {
    if ($list.Count -ge 300) { break }
    try {
      if ($n.Current.IsOffscreen) { continue }
      $r0 = $n.Current.BoundingRectangle
      if ($r0.Width -le 1 -or $r0.Height -le 1) { continue }
      $nm = [string]$n.Current.Name
      $cls = [string]$n.Current.ClassName
      $ctId = $n.Current.ControlType.Id
      $hasValuePattern = $false
      try { $vp = $null; $hasValuePattern = $n.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp) } catch {}
      $isEditLike = ($cls -match 'EDIT') -or $hasValuePattern
      $isNamedActionable = ($nm.Length -gt 0 -and $ctId -ne 50033 -and $ctId -ne 50020 -and $ctId -ne 50006)
      $isButtonClass = ($cls -match 'BUTTON')
      if ($isEditLike -or $isNamedActionable -or $isButtonClass) {
        [void]$list.Add($n)
      }
    } catch {}
  }
  if ($list.Count -gt 0) { $nodes = $list.ToArray([System.Windows.Automation.AutomationElement]) }
}
$out = @()
$index = 0
foreach ($n in $nodes) {
  if ($out.Count -ge ${maxItems}) { break }
  try {
    $r = $n.Current.BoundingRectangle
    if ($r.Width -le 1 -or $r.Height -le 1) { continue }
    $index++
    $ctName = [string]$n.Current.ControlType.ProgrammaticName
    $item = [ordered]@{
      id = ('u' + $index)
      name = [string]$n.Current.Name
      controlType = ($ctName -replace '^ControlType\.', '')
      enabled = [bool]$n.Current.IsEnabled
      x = [int]$r.X
      y = [int]$r.Y
      width = [int]$r.Width
      height = [int]$r.Height
      centerX = [int]($r.X + $r.Width / 2)
      centerY = [int]($r.Y + $r.Height / 2)
    }
    if (-not [string]::IsNullOrWhiteSpace($n.Current.AutomationId)) { $item.automationId = [string]$n.Current.AutomationId }
    if (-not [string]::IsNullOrWhiteSpace($n.Current.ClassName)) { $item.className = [string]$n.Current.ClassName }
    $out += [pscustomobject]$item
  } catch {}
}
$winTitle = [string]$target.Current.Name
ConvertTo-Json -Compress -Depth 4 -InputObject @{ windowTitle = $winTitle; items = $out }
`
  const result = await runWinPowerShell(script, {
    args: [target.title ?? '', String(Math.max(0, Math.round(target.pid ?? 0)))],
    timeoutMs: 25_000,
  })
  if (!result.ok) return { ok: false, elements: [], error: result.stderr.trim() || result.error }
  try {
    const parsed = JSON.parse(result.stdout.trim()) as { windowTitle?: string; items?: UiElementInfo[] | UiElementInfo }
    const items = parsed.items === undefined ? [] : Array.isArray(parsed.items) ? parsed.items : [parsed.items]
    return { ok: true, windowTitle: parsed.windowTitle ?? '', elements: items }
  } catch (error) {
    return { ok: false, elements: [], error: error instanceof Error ? error.message : String(error) }
  }
}

export type UiActionKind = 'invoke' | 'setValue' | 'toggle' | 'select' | 'focus' | 'click'

export async function uiElementAction(input: {
  action: UiActionKind
  windowTitle?: string
  pid?: number
  name?: string
  automationId?: string
  controlType?: string
  value?: string
}): Promise<{ ok: boolean; detail?: Record<string, unknown>; error?: string }> {
  const script = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
${USER32_CSHARP}
$title = $args[0]
$targetPid = [uint32]$args[1]
$elName = $args[2]
$elAutoId = $args[3]
$elType = $args[4]
$value = $args[5]
$mode = $args[6]

$target = $null
if ($title.Length -gt 0 -or $targetPid -gt 0) {
  ${FIND_TARGET_PS}
} else {
  $hwnd = [Wexora.Win32]::GetForegroundWindow()
  if ($hwnd -ne [IntPtr]::Zero) { $target = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd) }
}
if ($null -eq $target) { [Console]::Error.WriteLine('target window not found'); exit 3 }

$node = $null
if ($elAutoId.Length -gt 0) {
  $c = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $elAutoId)
  $node = $target.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $c)
}
if ($null -eq $node -and $elName.Length -gt 0) {
  $c = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $elName)
  $node = $target.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $c)
}
if ($null -eq $node -and $elName.Length -gt 0) {
  $all = $target.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $scanned = 0
  foreach ($n in $all) {
    $scanned++
    if ($scanned -gt 2500) { break }
    try {
      if ($n.Current.IsOffscreen) { continue }
      if ($n.Current.Name -like ('*' + $elName + '*')) {
        if ($elType.Length -gt 0 -and ($n.Current.ControlType.ProgrammaticName -notlike ('*' + $elType))) { continue }
        $node = $n; break
      }
    } catch {}
  }
}
if ($null -eq $node) { [Console]::Error.WriteLine('control not found (name/automationId mismatch)'); exit 4 }

$r = $node.Current.BoundingRectangle
function Invoke-ClickCenter {
  param([double]$rx, [double]$rw, [double]$ry, [double]$rh)
  $x = [int]($rx + $rw / 2); $y = [int]($ry + $rh / 2)
  [Wexora.Win32]::SetCursorPos($x, $y) | Out-Null
  Start-Sleep -Milliseconds 40
  [Wexora.Win32]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero)
  [Wexora.Win32]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)
}
try {
  switch ($mode) {
    'setValue' {
      $pat = $null
      if ($node.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pat)) {
        ([System.Windows.Automation.ValuePattern]$pat).SetValue($value)
      } else {
        # 不支持 ValuePattern 的老派输入控件：点击控件中心获得原生焦点 + 全选 + 剪贴板粘贴兜底。
        Invoke-ClickCenter $r.X $r.Width $r.Y $r.Height
        Start-Sleep -Milliseconds 120
        [System.Windows.Forms.SendKeys]::SendWait('^a')
        Start-Sleep -Milliseconds 50
        [System.Windows.Forms.Clipboard]::SetText($value)
        Start-Sleep -Milliseconds 60
        [System.Windows.Forms.SendKeys]::SendWait('^v')
        Start-Sleep -Milliseconds 150
      }
    }
    'invoke' {
      $pat = $null
      if ($node.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) {
        ([System.Windows.Automation.InvokePattern]$pat).Invoke()
      } else {
        # 不支持 InvokePattern 的老派控件：按元素中心做真实鼠标点击。
        Invoke-ClickCenter $r.X $r.Width $r.Y $r.Height
      }
    }
    'toggle' {
      $pat = $null
      if ($node.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pat)) {
        ([System.Windows.Automation.TogglePattern]$pat).Toggle()
      } else {
        Invoke-ClickCenter $r.X $r.Width $r.Y $r.Height
      }
    }
    'select' {
      $pat = $null
      if ($node.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pat)) {
        ([System.Windows.Automation.SelectionItemPattern]$pat).Select()
      } else {
        Invoke-ClickCenter $r.X $r.Width $r.Y $r.Height
      }
    }
    'focus' { $node.SetFocus() }
    'click' {
      Invoke-ClickCenter $r.X $r.Width $r.Y $r.Height
    }
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 5
}
@{ ok = $true; name = $node.Current.Name; action = $mode; x = [int]($r.X + $r.Width/2); y = [int]($r.Y + $r.Height/2) } | ConvertTo-Json -Compress
`
  const result = await runWinPowerShell(script, {
    args: [
      input.windowTitle ?? '',
      String(Math.max(0, Math.round(input.pid ?? 0))),
      input.name ?? '',
      input.automationId ?? '',
      input.controlType ?? '',
      input.value ?? '',
      input.action,
    ],
    timeoutMs: 25_000,
  })
  if (!result.ok) return { ok: false, error: result.stderr.trim() || result.error }
  try {
    return { ok: true, detail: JSON.parse(result.stdout.trim()) as Record<string, unknown> }
  } catch {
    return { ok: true }
  }
}
