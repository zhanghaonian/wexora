/**
 * 设置面板 · 系统（P3-8 / P3-9 / P3-10）。
 *
 *   - 系统通知：长任务完成 / 审批待处理时弹系统通知（仅窗口不在前台时）；
 *   - 开机自启：写入 Windows 登录项（`app.setLoginItemSettings`）；
 *   - 版本更新：electron-updater + GitHub Releases（源在打包期写入
 *     `resources/app-update.yml`）。
 *
 * 布局走原生设置页语言：两行「开关型」设置项 + 一张独立的版本更新卡，
 * 克制留白、统一 `--wx-*` token，明暗自适应。错误文本做友好化兜底，
 * 绝不把 `ENOENT: ...app-update.yml` 这类底层路径裸奔到界面上。
 */
import React from 'react'
import { notificationsEnabled, notify, setNotificationsEnabled } from './notify'

const REPO_URL = 'https://github.com/zhanghaonian/wexora'
const RELEASES_URL = `${REPO_URL}/releases`
const LATEST_URL = `${REPO_URL}/releases/latest`
const SITE_URL = 'https://zhanghaonian.github.io/wexora/'
const ISSUES_URL = `${REPO_URL}/issues`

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

/** 前端兜底：把底层报错转成用户可读的一句话。 */
function friendlyError(raw: string): string {
  if (!raw) return ''
  if (/ENOENT|app-update\.ya?ml|no such file|could not find/i.test(raw)) {
    return '当前为解包或开发环境，不含更新配置；请使用正式安装包以启用自动更新。'
  }
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|getaddrinfo|network|socket/i.test(raw)) {
    return '无法连接更新服务器，请检查网络后重试。'
  }
  if (/404|Not Found/i.test(raw)) {
    return '远端暂未找到发行包，请稍后再试或直接访问 GitHub Releases。'
  }
  return raw.length > 160 ? `${raw.slice(0, 160)}…` : raw
}

const SYS_CSS = `
.wx-sys{display:flex;flex-direction:column;gap:18px;color:var(--wx-label-primary);max-width:640px;padding:4px 2px 8px}
.wx-sys-head{display:flex;flex-direction:column;gap:3px}
.wx-sys-title{margin:0;font-size:20px;line-height:28px;font-weight:650;letter-spacing:-.02em}
.wx-sys-subtitle{margin:0;font-size:12.5px;line-height:18px;color:var(--wx-label-tertiary)}
.wx-sys-group{border:1px solid var(--wx-border-l2);border-radius:14px;background:var(--wx-bg-layer-2);overflow:hidden}
.wx-sys-row{display:flex;align-items:center;gap:14px;padding:15px 18px;min-width:0}
.wx-sys-row+.wx-sys-row{border-top:1px solid var(--wx-border-l1)}
.wx-sys-rowIcon{display:inline-flex;flex:none;align-items:center;justify-content:center;width:34px;height:34px;
  border-radius:10px;background:var(--wx-bg-layer-1);color:var(--wx-label-secondary)}
.wx-sys-rowIcon[data-tone="green"]{color:var(--wx-success);background:color-mix(in srgb,var(--wx-success) 10%,transparent)}
.wx-sys-rowIcon[data-tone="blue"]{color:var(--wx-state-business-primary);background:color-mix(in srgb,var(--wx-state-business-primary) 10%,transparent)}
.wx-sys-rowText{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px}
.wx-sys-rowTitle{font-size:13.5px;line-height:20px;font-weight:600}
.wx-sys-rowDesc{font-size:12px;line-height:18px;color:var(--wx-label-tertiary)}
.wx-sys-rowAside{display:inline-flex;align-items:center;gap:10px;flex:none}
.wx-sys-textbtn{border:0;background:transparent;padding:4px 2px;color:var(--wx-state-business-primary);
  font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}
.wx-sys-textbtn:hover:not(:disabled){text-decoration:underline}
.wx-sys-textbtn:disabled{opacity:.4;cursor:default}
.wx-sys-switch{box-sizing:border-box;flex:none;width:40px;height:24px;padding:2px;border:0;border-radius:999px;
  background:var(--wx-border-l3);cursor:pointer;transition:background .18s var(--wx-ease-in-out);
  display:inline-flex;align-items:center}
.wx-sys-switch[data-on="true"]{background:var(--wx-success)}
.wx-sys-switch:disabled{opacity:.45;cursor:default}
.wx-sys-switchDot{width:20px;height:20px;border-radius:999px;background:var(--wx-bg-base,#fff);
  box-shadow:0 1px 2px rgba(0,0,0,.2);transition:transform .18s var(--wx-ease-in-out)}
.wx-sys-switch[data-on="true"] .wx-sys-switchDot{transform:translateX(16px)}
.wx-sys-update{display:flex;flex-direction:column;gap:16px;padding:18px}
.wx-sys-updateTop{display:flex;align-items:flex-start;gap:14px;min-width:0}
.wx-sys-badge{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 9px;border-radius:999px;
  background:var(--wx-bg-layer-1);border:1px solid var(--wx-border-l2);color:var(--wx-label-secondary);
  font-size:11.5px;line-height:20px;white-space:nowrap}
.wx-sys-dot{width:6px;height:6px;border-radius:50%;flex:none}
.wx-sys-version{font-size:12px;line-height:18px;color:var(--wx-label-tertiary);margin:4px 0 0}
.wx-sys-version a{color:var(--wx-state-business-primary);text-decoration:none}
.wx-sys-version a:hover{text-decoration:underline}
.wx-sys-state{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 10px;border-radius:999px;
  background:var(--wx-bg-layer-1);color:var(--wx-label-secondary);font-size:11.5px;white-space:nowrap;flex:none}
.wx-sys-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.wx-sys-btn{box-sizing:border-box;height:32px;padding:0 15px;border:1px solid var(--wx-border-l2);border-radius:9px;
  background:0 0;color:var(--wx-label-primary);font:inherit;font-size:12.5px;line-height:20px;cursor:pointer;
  display:inline-flex;align-items:center;gap:7px;transition:background .15s,border-color .15s,transform .15s}
.wx-sys-btn:hover:not(:disabled){background:var(--wx-interactive-bg-hover);border-color:var(--wx-border-l3)}
.wx-sys-btn:disabled{opacity:.45;cursor:default}
.wx-sys-btn[data-primary="true"]{border-color:var(--wx-button-primary-fill);background:var(--wx-button-primary-fill);
  color:var(--wx-label-primary-foreground);font-weight:550}
.wx-sys-btn[data-primary="true"]:hover:not(:disabled){filter:brightness(1.06)}
.wx-sys-btn svg{flex:none}
.wx-sys-progress{height:5px;border-radius:999px;background:var(--wx-bg-layer-1);overflow:hidden}
.wx-sys-progress>i{display:block;height:100%;background:var(--wx-state-business-primary);transition:width .2s ease}
.wx-sys-notes{margin:0;padding:11px 13px;border-radius:10px;background:var(--wx-bg-layer-1);
  color:var(--wx-label-secondary);font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere;
  max-height:150px;overflow:auto}
.wx-sys-error{margin:0;padding:9px 12px;border-radius:9px;background:color-mix(in srgb,var(--wx-error) 8%,transparent);
  border:1px solid color-mix(in srgb,var(--wx-error) 22%,transparent);color:var(--wx-error);
  font-size:12px;line-height:18px;overflow-wrap:anywhere}
.wx-sys-hint{margin:0;color:var(--wx-label-tertiary);font-size:12px;line-height:18px}
.wx-sys-links{display:flex;align-items:center;gap:16px;flex-wrap:wrap;padding-top:13px;border-top:1px solid var(--wx-border-l1)}
.wx-sys-links a{display:inline-flex;align-items:center;gap:4px;color:var(--wx-label-tertiary);font-size:12px;
  text-decoration:none;transition:color .15s}
.wx-sys-links a:hover{color:var(--wx-state-business-primary)}
.wx-sys-links svg{flex:none}
.wx-sys-about{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
  font-size:11.5px;line-height:17px;color:var(--wx-label-caption)}
.wx-sys-about a{color:var(--wx-label-tertiary);text-decoration:none}
.wx-sys-about a:hover{color:var(--wx-state-business-primary)}
`

function BellIcon(): React.ReactNode {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 8.5a6 6 0 1 0-12 0c0 4.2-1.4 5.6-1.8 6.1-.2.3 0 .7.4.7h14.8c.4 0 .6-.4.4-.7-.4-.5-1.8-1.9-1.8-6.1Z" />
      <path d="M9.8 18.2a2.4 2.4 0 0 0 4.4 0" strokeLinecap="round" />
    </svg>
  )
}

function PowerIcon(): React.ReactNode {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <path d="M12 3.5v7" />
      <path d="M7.4 6.7a6.8 6.8 0 1 0 9.2 0" />
    </svg>
  )
}

function CloudUpIcon(): React.ReactNode {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 18.5h10.2a3.8 3.8 0 0 0 .3-7.6 5.6 5.6 0 0 0-10.8-1.2A3.9 3.9 0 0 0 7 18.5Z" />
      <path d="M12 16V9.8m0 0-2.4 2.4M12 9.8l2.4 2.4" strokeLinecap="round" />
    </svg>
  )
}

function ExternalIcon(): React.ReactNode {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.5 5.5H18.5V10.5M18 6l-7.5 7.5M17 14v4.5H5.5V7H10" />
    </svg>
  )
}

function RefreshIcon(): React.ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 11a8 8 0 1 0-2 5.3M20 5v6h-6" />
    </svg>
  )
}

function Toggle(props: { on: boolean; disabled?: boolean; onClick: () => void; label: string }): React.ReactNode {
  return (
    <button
      type="button"
      className="wx-sys-switch"
      data-on={props.on ? 'true' : 'false'}
      disabled={props.disabled}
      onClick={props.onClick}
      role="switch"
      aria-checked={props.on}
      aria-label={props.label}
    >
      <span className="wx-sys-switchDot" />
    </button>
  )
}

export function SystemSection(): React.ReactNode {
  const [enabled, setEnabled] = React.useState<boolean>(() => notificationsEnabled())
  const [loginItem, setLoginItem] = React.useState<boolean>(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')

  const [version, setVersion] = React.useState('')
  const [update, setUpdate] = React.useState<UpdateState | null>(null)

  React.useEffect(() => {
    const bridge = (window as unknown as { wexora?: { getLoginItem?: () => Promise<boolean> } }).wexora
    if (bridge?.getLoginItem === undefined) return
    void bridge.getLoginItem().then(setLoginItem, () => undefined)
  }, [])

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
    setNotice('')
  }

  const testNotification = async (): Promise<void> => {
    setError('')
    setNotice('')
    try {
      const sent = await notify({ title: 'Wexora', body: '这是一条测试通知。' })
      setNotice(sent ? '已发送测试通知' : '通知未发出（可能已关闭或被系统拦截）')
    } catch (cause) {
      setError(friendlyError(cause instanceof Error ? cause.message : String(cause)))
    }
  }

  const toggleLoginItem = async (): Promise<void> => {
    setError('')
    setNotice('')
    const bridge = (window as unknown as { wexora?: { setLoginItem?: (v: boolean) => Promise<boolean> } }).wexora
    if (bridge?.setLoginItem === undefined) {
      setError('当前环境不支持开机自启（浏览器 dev 模式）')
      return
    }
    try {
      const next = await bridge.setLoginItem(!loginItem)
      setLoginItem(next)
    } catch (cause) {
      setError(friendlyError(cause instanceof Error ? cause.message : String(cause)))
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
      setError(friendlyError(cause instanceof Error ? cause.message : String(cause)))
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
      setError(friendlyError(cause instanceof Error ? cause.message : String(cause)))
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
  const state =
    phase === 'checking'
      ? { color: 'var(--wx-label-tertiary)', label: '检查中…' }
      : phase === 'available'
        ? { color: 'var(--wx-warn)', label: `有新版本 ${update?.version ?? ''}` }
        : phase === 'downloading'
          ? { color: 'var(--wx-state-business-primary)', label: `下载中 ${Math.round(update?.percent ?? 0)}%` }
          : phase === 'downloaded'
            ? { color: 'var(--wx-success)', label: '已下载' }
            : phase === 'not-available'
              ? { color: 'var(--wx-success)', label: '已是最新' }
              : phase === 'unsupported'
                ? { color: 'var(--wx-label-caption)', label: '未启用' }
                : phase === 'error'
                  ? { color: 'var(--wx-error)', label: '检查失败' }
                  : { color: 'var(--wx-label-caption)', label: '' }

  const currentVersion = version.length > 0 ? version : update?.currentVersion ?? '—'
  const updateError = friendlyError(update?.error ?? '')

  return (
    <div className="wx-sys">
      <style>{SYS_CSS}</style>

      <div className="wx-sys-head">
        <h2 className="wx-sys-title">系统</h2>
        <p className="wx-sys-subtitle">通知、开机自启与版本更新</p>
      </div>

      <div className="wx-sys-group">
        <div className="wx-sys-row">
          <span className="wx-sys-rowIcon" data-tone="blue" aria-hidden="true"><BellIcon /></span>
          <div className="wx-sys-rowText">
            <span className="wx-sys-rowTitle">系统通知</span>
            <span className="wx-sys-rowDesc">审批待处理、长任务完成时提醒；窗口在前台时不弹</span>
          </div>
          <div className="wx-sys-rowAside">
            {enabled ? (
              <button type="button" className="wx-sys-textbtn" onClick={() => void testNotification()}>测试</button>
            ) : null}
            <Toggle on={enabled} onClick={toggleNotifications} label="切换系统通知" />
          </div>
        </div>

        <div className="wx-sys-row">
          <span className="wx-sys-rowIcon" data-tone="green" aria-hidden="true"><PowerIcon /></span>
          <div className="wx-sys-rowText">
            <span className="wx-sys-rowTitle">开机自启</span>
            <span className="wx-sys-rowDesc">登录系统后自动启动，最小化到托盘</span>
          </div>
          <div className="wx-sys-rowAside">
            <Toggle on={loginItem} onClick={() => void toggleLoginItem()} label="切换开机自启" />
          </div>
        </div>
      </div>

      <section className="wx-sys-group wx-sys-update">
        <div className="wx-sys-updateTop">
          <span className="wx-sys-rowIcon" data-tone="blue" aria-hidden="true"><CloudUpIcon /></span>
          <div className="wx-sys-rowText">
            <span className="wx-sys-rowTitle">版本更新</span>
            <p className="wx-sys-version">
              当前版本 <span className="wx-sys-badge">{currentVersion}</span>
              {' · '}更新源 <a href={LATEST_URL} target="_blank" rel="noopener noreferrer">GitHub Releases</a>
            </p>
          </div>
          {state.label.length > 0 ? (
            <span className="wx-sys-state">
              <span className="wx-sys-dot" style={{ background: state.color }} />
              {state.label}
            </span>
          ) : null}
        </div>

        {phase === 'downloading' ? (
          <div className="wx-sys-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(update?.percent ?? 0)}>
            <i style={{ width: `${Math.min(100, Math.max(0, update?.percent ?? 0))}%` }} />
          </div>
        ) : null}

        <div className="wx-sys-actions">
          <button type="button" className="wx-sys-btn" disabled={busy} onClick={() => void checkUpdate()}>
            <RefreshIcon /> {phase === 'checking' ? '检查中…' : phase === 'error' ? '重试检查' : '检查更新'}
          </button>
          {phase === 'available' ? (
            <button type="button" className="wx-sys-btn" data-primary="true" disabled={busy} onClick={() => void downloadUpdate()}>
              下载更新
            </button>
          ) : null}
          {phase === 'downloaded' ? (
            <button type="button" className="wx-sys-btn" data-primary="true" onClick={installUpdate}>
              安装并重启
            </button>
          ) : null}
          {phase === 'unsupported' ? (
            <a className="wx-sys-btn" href={RELEASES_URL} target="_blank" rel="noopener noreferrer">前往下载最新版</a>
          ) : null}
        </div>

        {update?.notes !== undefined && update.notes.length > 0 ? (
          <pre className="wx-sys-notes">{update.notes}</pre>
        ) : null}
        {updateError.length > 0 ? <p className="wx-sys-error">{updateError}</p> : null}
        {phase === 'downloading' && (update?.total ?? 0) > 0 ? (
          <p className="wx-sys-hint">已下载 {formatBytes(update?.received)} / {formatBytes(update?.total)}</p>
        ) : null}
        {notice.length > 0 ? <p className="wx-sys-hint">{notice}</p> : null}
        {error.length > 0 ? <p className="wx-sys-error">{error}</p> : null}

        <div className="wx-sys-links">
          <a href={RELEASES_URL} target="_blank" rel="noopener noreferrer">更新日志 <ExternalIcon /></a>
          <a href={SITE_URL} target="_blank" rel="noopener noreferrer">官方网站 <ExternalIcon /></a>
          <a href={ISSUES_URL} target="_blank" rel="noopener noreferrer">反馈问题 <ExternalIcon /></a>
        </div>
      </section>

      <div className="wx-sys-about">
        <span>Wexora · 本地优先的智能体工作台 · MIT 许可</span>
        <a href={REPO_URL} target="_blank" rel="noopener noreferrer">项目主页 ↗</a>
      </div>
    </div>
  )
}
