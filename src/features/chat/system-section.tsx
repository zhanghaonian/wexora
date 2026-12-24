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
 *
 * 外部链接（发行说明 / 官网 / 问题反馈）走普通 `<a target="_blank">`，
 * 主进程的 `setWindowOpenHandler` 会统一交给系统浏览器打开。
 */
import React from 'react'
import { AgentButton, ErrorText, Hint, StatusChip } from '@/features/agent/tabs/shared'
import { notificationsEnabled, notify, setNotificationsEnabled } from './notify'

const REPO_URL = 'https://github.com/zhanghaonian/wexora'
const RELEASES_URL = `${REPO_URL}/releases`
const LATEST_URL = `${REPO_URL}/releases/latest`
const SITE_URL = 'https://zhanghaonian.github.io/wexora/'
const ISSUES_URL = `${REPO_URL}/issues`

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

const SYS_CSS = `
.wx-sys{display:flex;flex-direction:column;gap:14px;color:var(--wx-label-primary);max-width:680px}
.wx-sys-head{display:flex;align-items:center;gap:12px}
.wx-sys-headIcon{display:inline-flex;flex:none;align-items:center;justify-content:center;width:38px;height:38px;
  border-radius:11px;background:var(--wx-state-business-primary);color:var(--wx-label-primary-foreground);
  box-shadow:0 4px 12px color-mix(in srgb,var(--wx-state-business-primary) 24%,transparent)}
.wx-sys-title{margin:0;font-size:18px;line-height:26px;font-weight:650;letter-spacing:-.01em}
.wx-sys-subtitle{margin:1px 0 0;font-size:12.5px;line-height:18px;color:var(--wx-label-tertiary)}
.wx-sys-card{box-sizing:border-box;border:1px solid var(--wx-border-l2);border-radius:14px;
  background:var(--wx-bg-layer-2);padding:16px 18px;display:flex;flex-direction:column;gap:12px;
  transition:border-color .16s var(--wx-ease-in-out),box-shadow .16s var(--wx-ease-in-out)}
.wx-sys-card:hover{border-color:var(--wx-border-l3);box-shadow:0 6px 18px rgba(0,0,0,.05)}
.wx-sys-cardTop{display:flex;align-items:flex-start;gap:12px;min-width:0}
.wx-sys-icon{display:inline-flex;flex:none;align-items:center;justify-content:center;width:36px;height:36px;
  border-radius:10px;background:color-mix(in srgb,var(--wx-state-business-primary) 12%,transparent);
  color:var(--wx-state-business-primary)}
.wx-sys-icon[data-tone="run"]{background:color-mix(in srgb,var(--wx-success) 12%,transparent);color:var(--wx-success)}
.wx-sys-icon[data-tone="update"]{background:color-mix(in srgb,var(--wx-warn) 14%,transparent);color:var(--wx-warn)}
.wx-sys-cardText{min-width:0;flex:1;display:flex;flex-direction:column;gap:3px}
.wx-sys-cardTitle{margin:0;font-size:14px;line-height:20px;font-weight:600}
.wx-sys-cardDesc{margin:0;font-size:12px;line-height:18px;color:var(--wx-label-tertiary);overflow-wrap:anywhere}
.wx-sys-cardMeta{font-size:11.5px;line-height:17px;color:var(--wx-label-tertiary);overflow-wrap:anywhere}
.wx-sys-cardMeta a{color:var(--wx-state-business-primary);text-decoration:none}
.wx-sys-cardMeta a:hover{text-decoration:underline}
.wx-sys-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:10px;
  border-top:1px solid var(--wx-border-l1)}
.wx-sys-links{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.wx-sys-link{box-sizing:border-box;display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px;
  border:1px solid var(--wx-border-l2);border-radius:8px;background:var(--wx-bg-layer-1);
  color:var(--wx-label-secondary);font-size:12px;line-height:18px;text-decoration:none;white-space:nowrap;
  transition:border-color .16s var(--wx-ease-in-out),color .16s var(--wx-ease-in-out)}
.wx-sys-link:hover{border-color:var(--wx-state-business-primary);color:var(--wx-state-business-primary)}
.wx-sys-link svg{flex:none}
.wx-sys-progress{height:6px;border-radius:999px;background:var(--wx-bg-layer-1);overflow:hidden}
.wx-sys-progress>i{display:block;height:100%;background:var(--wx-state-business-primary);transition:width .2s ease}
.wx-sys-notes{margin:0;padding:10px 12px;border-radius:10px;background:var(--wx-bg-layer-1);
  border:1px solid var(--wx-border-l1);color:var(--wx-label-secondary);font-size:12px;line-height:18px;
  white-space:pre-wrap;overflow-wrap:anywhere;max-height:160px;overflow:auto}
.wx-sys-about{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
  font-size:11.5px;line-height:17px;color:var(--wx-label-tertiary)}
`

function BellIcon(): React.ReactNode {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M18 8.5a6 6 0 1 0-12 0c0 4.2-1.4 5.6-1.8 6.1-.2.3 0 .7.4.7h14.8c.4 0 .6-.4.4-.7-.4-.5-1.8-1.9-1.8-6.1Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path d="M9.8 18.2a2.4 2.4 0 0 0 4.4 0" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

function PowerIcon(): React.ReactNode {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 3.5v7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path
        d="M7.4 6.7a6.8 6.8 0 1 0 9.2 0"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  )
}

function CloudUpIcon(): React.ReactNode {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M7 18.5h10.2a3.8 3.8 0 0 0 .3-7.6 5.6 5.6 0 0 0-10.8-1.2A3.9 3.9 0 0 0 7 18.5Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path d="M12 16V9.8m0 0-2.4 2.4M12 9.8l2.4 2.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function ExternalIcon(): React.ReactNode {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M13.5 5.5H18.5V10.5M18 6l-7.5 7.5M17 14v4.5H5.5V7H10"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function InfoIcon(): React.ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="M12 11v5.2M12 8.1v.1" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  )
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
      ? { color: 'var(--wx-label-tertiary)', label: '检查中' }
      : phase === 'available'
        ? { color: 'var(--wx-warn)', label: `有新版本 ${update?.version ?? ''}` }
        : phase === 'downloading'
          ? { color: 'var(--wx-state-business-primary)', label: `下载中 ${Math.round(update?.percent ?? 0)}%` }
          : phase === 'downloaded'
            ? { color: 'var(--wx-success)', label: '已下载' }
            : phase === 'not-available'
              ? { color: 'var(--wx-success)', label: '已是最新' }
              : phase === 'unsupported'
                ? { color: 'var(--wx-label-caption)', label: '开发模式' }
                : phase === 'error'
                  ? { color: 'var(--wx-error)', label: '检查失败' }
                  : { color: 'var(--wx-label-caption)', label: '未检查' }

  const currentVersion = version.length > 0 ? version : update?.currentVersion ?? '—'

  return (
    <div className="wx-sys">
      <style>{SYS_CSS}</style>

      <div className="wx-sys-head">
        <span className="wx-sys-headIcon" aria-hidden="true">
          <InfoIcon />
        </span>
        <div>
          <h2 className="wx-sys-title">系统</h2>
          <p className="wx-sys-subtitle">通知、开机自启与版本更新</p>
        </div>
      </div>

      <section className="wx-sys-card">
        <div className="wx-sys-cardTop">
          <span className="wx-sys-icon" aria-hidden="true"><BellIcon /></span>
          <div className="wx-sys-cardText">
            <h3 className="wx-sys-cardTitle">系统通知</h3>
            <p className="wx-sys-cardDesc">审批待处理、长任务完成时提醒；窗口在前台时不弹。</p>
          </div>
          <StatusChip
            color={enabled ? 'var(--wx-success)' : 'var(--wx-label-caption)'}
            label={enabled ? '已开启' : '已关闭'}
          />
        </div>
        <div className="wx-sys-actions">
          <AgentButton label={enabled ? '关闭通知' : '开启通知'} onClick={toggleNotifications} />
          <AgentButton label="发送测试通知" disabled={!enabled} onClick={() => void testNotification()} />
        </div>
      </section>

      <section className="wx-sys-card">
        <div className="wx-sys-cardTop">
          <span className="wx-sys-icon" data-tone="run" aria-hidden="true"><PowerIcon /></span>
          <div className="wx-sys-cardText">
            <h3 className="wx-sys-cardTitle">开机自启</h3>
            <p className="wx-sys-cardDesc">登录系统后自动启动，最小化到托盘。</p>
          </div>
          <StatusChip
            color={
              loginItem === true
                ? 'var(--wx-success)'
                : loginItem === false
                  ? 'var(--wx-label-caption)'
                  : 'var(--wx-label-tertiary)'
            }
            label={loginItem === undefined ? '未知' : loginItem ? '已开启' : '已关闭'}
          />
        </div>
        <div className="wx-sys-actions">
          <AgentButton label={loginItem === true ? '关闭开机自启' : '开启开机自启'} onClick={() => void toggleLoginItem()} />
        </div>
      </section>

      <section className="wx-sys-card">
        <div className="wx-sys-cardTop">
          <span className="wx-sys-icon" data-tone="update" aria-hidden="true"><CloudUpIcon /></span>
          <div className="wx-sys-cardText">
            <h3 className="wx-sys-cardTitle">版本更新</h3>
            <p className="wx-sys-cardDesc">当前版本 {currentVersion} · 启动后自动检查更新。</p>
            <p className="wx-sys-cardMeta">
              更新源：<a href={LATEST_URL} target="_blank" rel="noopener noreferrer">GitHub Releases（zhanghaonian/wexora）</a>
            </p>
          </div>
          <StatusChip color={chip.color} label={chip.label} />
        </div>

        {phase === 'downloading' ? (
          <div
            className="wx-sys-progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(update?.percent ?? 0)}
          >
            <i style={{ width: `${Math.min(100, Math.max(0, update?.percent ?? 0))}%` }} />
          </div>
        ) : null}

        <div className="wx-sys-actions">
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

        <div className="wx-sys-links">
          <a className="wx-sys-link" href={RELEASES_URL} target="_blank" rel="noopener noreferrer">
            更新日志 {<ExternalIcon />}
          </a>
          <a className="wx-sys-link" href={SITE_URL} target="_blank" rel="noopener noreferrer">
            官方网站 {<ExternalIcon />}
          </a>
          <a className="wx-sys-link" href={ISSUES_URL} target="_blank" rel="noopener noreferrer">
            反馈问题 {<ExternalIcon />}
          </a>
        </div>

        {update?.notes !== undefined && update.notes.length > 0 ? (
          <pre className="wx-sys-notes">{update.notes}</pre>
        ) : null}
        {update?.error !== undefined ? <ErrorText text={update.error} /> : null}
        {phase === 'downloading' && (update?.total ?? 0) > 0 ? (
          <Hint text={`${formatBytes(update?.received)} / ${formatBytes(update?.total)}`} />
        ) : null}
      </section>

      {notice.length > 0 ? <Hint text={notice} /> : null}
      {error.length > 0 ? <ErrorText text={error} /> : null}

      <div className="wx-sys-about">
        <span>Wexora · 本地优先的智能体工作台 · MIT 许可</span>
        <a href={REPO_URL} target="_blank" rel="noopener noreferrer">项目主页 ↗</a>
      </div>
    </div>
  )
}
