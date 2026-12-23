/**
 * 设置面板 · 系统（P3-8 / P3-9 / P3-10）。
 *
 *   - 系统通知：长任务完成 / 审批待处理时弹系统通知（仅窗口不在前台时）；
 *   - 开机自启：写入 Windows 登录项（`app.setLoginItemSettings`）；
 *   - 版本更新：electron-updater + GitHub Releases（源在打包期写入
 *     `resources/app-update.yml`，运行期不需要用户填地址）。
 *
 * 更新状态由主进程推送（`wexora:update-state`），面板首次渲染时再用
 * `getUpdateState` 补一次，避免错过推送。浏览器 dev 模式下桥不存在，
 * 按钮会给出可读提示。
 */
import React from 'react'
import { AGENT_CSS, AgentButton, ErrorText, Hint, StatusChip } from '@/features/agent/tabs/shared'
import { notificationsEnabled, notify, setNotificationsEnabled } from './notify'

/** 与 `shell/src/preload.ts` 的 `UpdateState` 同形。 */
interface UpdateState {
  phase:
    | 'idle'
    | 'unsupported'
    | 'checking'
    | 'available'
    | 'not-available'
    | 'downloading'
    | 'downloaded'
    | 'error'
  currentVersion: string
  version?: string
  notes?: string
  percent?: number
  received?: number
  total?: number
  error?: string
}

interface UpdateBridge {
  appVersion?: () => Promise<string>
  getUpdateState?: () => Promise<UpdateState>
  checkUpdate?: () => Promise<UpdateState>
  downloadUpdate?: () => Promise<UpdateState>
  installUpdate?: () => void
  onUpdateState?: (callback: (state: UpdateState) => void) => () => void
}

function updateBridge(): UpdateBridge {
  return (typeof window === 'undefined' ? undefined : (window as unknown as { wexora?: UpdateBridge }).wexora) ?? {}
}

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || bytes <= 0) return ''
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

export function SystemSection(): React.ReactNode {
  const [enabled, setEnabled] = React.useState<boolean>(() => notificationsEnabled())
  const [loginItem, setLoginItem] = React.useState<boolean | undefined>(undefined)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')

  const [version, setVersion] = React.useState('')
  const [update, setUpdate] = React.useState<UpdateState | null>(null)

  React.useEffect(() => {
    const bridge = (window as unknown as { wexora?: { getLoginItem?: () => Promise<boolean> } }).wexora
    if (bridge?.getLoginItem === undefined) return
    void bridge.getLoginItem().then(setLoginItem, () => setLoginItem(undefined))
  }, [])

  // 更新状态：主进程推送 + 首次渲染补拉一次（面板可能晚于检查完成才打开）。
  React.useEffect(() => {
    const bridge = updateBridge()
    if (bridge.appVersion === undefined && bridge.getUpdateState === undefined) return
    if (bridge.appVersion !== undefined) {
      void bridge.appVersion().then(setVersion, () => undefined)
    }
    if (bridge.getUpdateState !== undefined) {
      void bridge.getUpdateState().then(setUpdate, () => undefined)
    }
    if (bridge.onUpdateState === undefined) return
    return bridge.onUpdateState(setUpdate)
  }, [])

  const toggleNotifications = (): void => {
    const next = !enabled
    setEnabled(next)
    setNotificationsEnabled(next)
    setNotice(next ? '已开启系统通知' : '已关闭系统通知')
  }

  const testNotification = async (): Promise<void> => {
    setError('')
    try {
      const sent = await notify({ title: 'Wexora', body: '这是一条测试通知。' })
      setNotice(sent ? '已发送测试通知' : '通知未发出（可能已关闭或被系统拦截）')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const toggleLoginItem = async (): Promise<void> => {
    setError('')
    const bridge = (window as unknown as { wexora?: { setLoginItem?: (v: boolean) => Promise<boolean> } }).wexora
    if (bridge?.setLoginItem === undefined) {
      setError('当前环境不支持开机自启（浏览器 dev 模式）')
      return
    }
    try {
      const next = await bridge.setLoginItem(!loginItem)
      setLoginItem(next)
      setNotice(next ? '已开启开机自启' : '已关闭开机自启')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const checkUpdate = async (): Promise<void> => {
    setError('')
    setNotice('')
    const bridge = updateBridge()
    if (bridge.checkUpdate === undefined) {
      setError('当前环境不支持更新检查（浏览器 dev 模式）')
      return
    }
    try {
      setUpdate(await bridge.checkUpdate())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const downloadUpdate = async (): Promise<void> => {
    setError('')
    const bridge = updateBridge()
    if (bridge.downloadUpdate === undefined) {
      setError('当前环境不支持更新下载')
      return
    }
    try {
      setUpdate(await bridge.downloadUpdate())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const installUpdate = (): void => {
    const bridge = updateBridge()
    if (bridge.installUpdate === undefined) {
      setError('当前环境不支持安装更新')
      return
    }
    bridge.installUpdate()
  }

  const phase = update?.phase ?? 'idle'
  const busy = phase === 'checking' || phase === 'downloading'
  const chip =
    phase === 'checking'
      ? { color: 'muted', label: '检查中' }
      : phase === 'available'
        ? { color: 'warn', label: `有新版本 ${update?.version ?? ''}` }
        : phase === 'downloading'
          ? { color: 'muted', label: `下载中 ${Math.round(update?.percent ?? 0)}%` }
          : phase === 'downloaded'
            ? { color: 'ok', label: '已下载' }
            : phase === 'not-available'
              ? { color: 'ok', label: '已是最新' }
              : phase === 'unsupported'
                ? { color: 'muted', label: '开发模式' }
                : phase === 'error'
                  ? { color: 'warn', label: '检查失败' }
                  : { color: 'muted', label: '未检查' }

  return (
    <div className="wx-agent-card">
      <style>{AGENT_CSS}</style>

      <div className="wx-agent-row">
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">系统通知</span>
          <span className="wx-agent-row-meta">审批待处理、长任务完成时提醒；窗口在前台时不弹。</span>
        </div>
        <StatusChip color={enabled ? 'ok' : 'muted'} label={enabled ? '已开启' : '已关闭'} />
      </div>
      <div className="wx-agent-row" style={{ marginTop: 8 }}>
        <div className="wx-agent-row-main">
          <AgentButton label={enabled ? '关闭通知' : '开启通知'} onClick={toggleNotifications} />
          <AgentButton label="发送测试通知" disabled={!enabled} onClick={() => void testNotification()} />
        </div>
      </div>

      <div className="wx-agent-row" style={{ marginTop: 16 }}>
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">开机自启</span>
          <span className="wx-agent-row-meta">登录系统后自动启动，最小化到托盘。</span>
        </div>
        <StatusChip
          color={loginItem === true ? 'ok' : 'muted'}
          label={loginItem === undefined ? '未知' : loginItem ? '已开启' : '已关闭'}
        />
      </div>
      <div className="wx-agent-row" style={{ marginTop: 8 }}>
        <div className="wx-agent-row-main">
          <AgentButton label={loginItem === true ? '关闭开机自启' : '开启开机自启'} onClick={() => void toggleLoginItem()} />
        </div>
      </div>

      {notice.length > 0 ? <Hint text={notice} /> : null}
      {error.length > 0 ? <ErrorText text={error} /> : null}

      <div className="wx-agent-row" style={{ marginTop: 16 }}>
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">版本更新</span>
          <span className="wx-agent-row-meta">
            当前版本 {version.length > 0 ? version : update?.currentVersion ?? '—'} · 更新源：GitHub Releases
            （zhanghaonian/wexora）
          </span>
        </div>
        <StatusChip color={chip.color} label={chip.label} />
      </div>

      {phase === 'downloading' ? (
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(update?.percent ?? 0)}
          style={{
            height: 6,
            borderRadius: 999,
            background: 'var(--wx-bg-layer-1)',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              height: '100%',
              width: `${Math.min(100, Math.max(0, update?.percent ?? 0))}%`,
              background: 'var(--wx-state-business-primary)',
              transition: 'width .2s ease',
            }}
          />
        </div>
      ) : null}

      <div className="wx-agent-row" style={{ marginTop: 8 }}>
        <div className="wx-agent-row-main">
          <AgentButton
            label={phase === 'checking' ? '检查中…' : '检查更新'}
            disabled={busy}
            onClick={() => void checkUpdate()}
          />
          {phase === 'available' ? (
            <AgentButton label="下载更新" variant="primary" disabled={busy} onClick={() => void downloadUpdate()} />
          ) : null}
          {phase === 'error' ? (
            <AgentButton label="重试" disabled={busy} onClick={() => void checkUpdate()} />
          ) : null}
          {phase === 'downloaded' ? (
            <AgentButton label="安装并重启" variant="primary" onClick={installUpdate} />
          ) : null}
        </div>
      </div>

      {update?.notes !== undefined && update.notes.length > 0 ? <Hint text={update.notes} /> : null}
      {update?.error !== undefined ? <ErrorText text={update.error} /> : null}
      {phase === 'downloading' && (update?.total ?? 0) > 0 ? (
        <Hint text={`${formatBytes(update?.received)} / ${formatBytes(update?.total)}`} />
      ) : null}
    </div>
  )
}