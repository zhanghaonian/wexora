/**
 * 设置面板 · 系统。
 *
 *   - 系统通知：主进程持久化总开关 + 分类 / 声音 / 前台提醒 / 免打扰时段 + 一键跳转系统通知权限；
 *   - 开机自启：写入登录项（openAsHidden）；
 *   - 版本更新：electron-updater + GitHub Releases，自动检查 / 自动下载 / 退出时安装 /
 *     静默安装 / 正式或预览通道可配，下载进度含速度与取消，错误按类别本地化。
 */
import { translate, useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import {
  getNotificationSettingsSnapshot,
  notify,
  subscribeNotificationSettings,
  updateNotificationSettings,
  type NotificationCategory,
  type NotificationSettings,
  type NotificationSettingsPatch,
} from './notify'
import {
  DEFAULT_UPDATE_SETTINGS,
  classifyUpdateError,
  type UpdateErrorKind,
  type UpdateSettings,
  type UpdateSettingsPatch,
} from '../../../shell/src/update-policy'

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
    | 'installing'
    | 'error'
  currentVersion: string
  version?: string
  notes?: string
  releaseDate?: string
  percent?: number
  received?: number
  total?: number
  bytesPerSecond?: number
  error?: string
  backgroundError?: string
  lastCheckedAt?: number
  settings?: UpdateSettings
  rollbackNotice?: { rapidExits: number; previousVersion?: string; releasesUrl: string }
}

interface UpdateBridge {
  appVersion?: () => Promise<string>
  getUpdateState?: () => Promise<UpdateState>
  checkUpdate?: () => Promise<UpdateState>
  downloadUpdate?: () => Promise<UpdateState>
  cancelUpdateDownload?: () => Promise<UpdateState>
  setUpdateSettings?: (patch: UpdateSettingsPatch) => Promise<UpdateState>
  installUpdate?: () => Promise<UpdateState>
  onUpdateState?: (callback: (state: UpdateState) => void) => () => void
  getNotificationStatus?: () => Promise<{
    supported: boolean
    canOpenSystemSettings: boolean
    settings: NotificationSettings
  }>
  openSystemNotificationSettings?: () => Promise<boolean>
}

function shellBridge(): (UpdateBridge & { setLoginItem?: (v: boolean) => Promise<boolean>; getLoginItem?: () => Promise<boolean>; notify?: unknown }) | undefined {
  return typeof window === 'undefined' ? undefined : (window as unknown as { wexora?: UpdateBridge & { setLoginItem?: (v: boolean) => Promise<boolean>; getLoginItem?: () => Promise<boolean>; notify?: unknown } }).wexora
}

function updateBridge(): UpdateBridge {
  return shellBridge() ?? {}
}

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return ''
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

function formatTime(timestamp: number | undefined): string {
  if (timestamp === undefined || !Number.isFinite(timestamp)) return ''
  try {
    return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return ''
  }
}

function formatReleaseDate(value: string | undefined): string {
  if (value === undefined || value.trim() === '') return ''
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value.slice(0, 10) : parsed.toLocaleDateString()
}

const SYS_CSS = `
.wx-sys{box-sizing:border-box;display:flex;flex-direction:column;gap:16px;color:var(--dsw-alias-label-primary,var(--wx-label-primary));width:100%;max-width:none;margin:0;padding:0}
.wx-sys-head{display:flex;flex-direction:column;gap:4px;padding:0;margin:0}
.wx-sys-title{margin:0;font-size:16px;line-height:24px;font-weight:500;letter-spacing:0}
.wx-sys-subtitle{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,var(--wx-label-tertiary))}
.wx-sys-group{box-sizing:border-box;width:100%;border:1px solid var(--dsw-alias-border-l1,var(--wx-border-l1));border-radius:12px;background:var(--dsw-alias-bg-layer-1,transparent);overflow:hidden}
.wx-sys-row{display:flex;align-items:center;gap:14px;padding:14px 16px;min-width:0}
.wx-sys-row+.wx-sys-row,.wx-sys-details+.wx-sys-row{border-top:1px solid var(--wx-border-l1)}
.wx-sys-rowIcon{display:inline-flex;flex:none;align-items:center;justify-content:center;width:34px;height:34px;
  border-radius:10px;background:var(--wx-bg-layer-1);color:var(--wx-label-secondary)}
.wx-sys-rowIcon[data-tone="green"]{color:var(--wx-success);background:color-mix(in srgb,var(--wx-success) 10%,transparent)}
.wx-sys-rowIcon[data-tone="blue"]{color:var(--wx-state-business-primary);background:color-mix(in srgb,var(--wx-state-business-primary) 10%,transparent)}
.wx-sys-rowText{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px}
.wx-sys-rowTitle{font-size:13.5px;line-height:20px;font-weight:600}
.wx-sys-rowDesc{font-size:12px;line-height:18px;color:var(--wx-label-tertiary)}
.wx-sys-rowAside{display:inline-flex;align-items:center;gap:10px;flex:none;flex-wrap:wrap;justify-content:flex-end}
.wx-sys-textbtn{border:0;background:transparent;padding:4px 2px;color:var(--wx-state-business-primary);
  font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}
.wx-sys-textbtn:hover:not(:disabled){text-decoration:underline}
.wx-sys-textbtn:disabled{opacity:.4;cursor:default}
.wx-sys-switch{box-sizing:border-box;flex:none;width:40px;height:24px;padding:2px;border:0;border-radius:999px;
  background:var(--wx-border-l3);cursor:pointer;transition:background .18s var(--wx-ease-in-out);
  display:inline-flex;align-items:center}
.wx-sys-switch[data-on="true"]{background:var(--wx-success)}
.wx-sys-switch:disabled{opacity:.45;cursor:default}
.wx-sys-switchDot{width:20px;height:20px;border-radius:999px;background:#fff;
  box-shadow:0 1px 2px rgba(0,0,0,.2);transition:transform .18s var(--wx-ease-in-out)}
.wx-sys-switch[data-on="true"] .wx-sys-switchDot{transform:translateX(16px)}
.wx-sys-details{border-top:1px solid var(--wx-border-l1)}
.wx-sys-details>summary{list-style:none;cursor:pointer;padding:10px 16px;font-size:12px;font-weight:550;color:var(--wx-label-secondary);display:flex;align-items:center;justify-content:space-between;user-select:none}
.wx-sys-details>summary::-webkit-details-marker{display:none}
.wx-sys-details>summary::after{content:'›';font-size:15px;color:var(--wx-label-caption);transform:rotate(90deg);transition:transform .15s}
.wx-sys-details:not([open])>summary::after{transform:rotate(0)}
.wx-sys-prefbody{padding:0 16px 14px;display:flex;flex-direction:column;gap:10px}
.wx-sys-catgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}
.wx-sys-catitem{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:9px;background:var(--wx-bg-layer-1);font-size:12px;color:var(--wx-label-primary)}
.wx-sys-compactrow{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12px;color:var(--wx-label-primary)}
.wx-sys-compactrow small{display:block;color:var(--wx-label-tertiary);font-size:11px;line-height:16px;margin-top:2px}
.wx-sys-timeinput{box-sizing:border-box;height:28px;padding:0 8px;border:1px solid var(--wx-border-l2);border-radius:7px;background:var(--wx-bg-base);color:var(--wx-label-primary);font:inherit;font-size:12px}
.wx-sys-select{height:30px;padding:0 9px;border:1px solid var(--wx-border-l2);border-radius:8px;background:var(--wx-bg-base);color:var(--wx-label-primary);font:inherit;font-size:12px;cursor:pointer}
.wx-sys-prefgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:10px;padding-top:4px}
.wx-sys-prefcell{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:10px 12px;border-radius:10px;background:var(--wx-bg-layer-1);border:1px solid color-mix(in srgb,var(--wx-border-l1) 70%,transparent)}
.wx-sys-update{display:flex;flex-direction:column;gap:14px;padding:14px 16px}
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
.wx-sys-btn{box-sizing:border-box;height:32px;padding:0 15px;border:1px solid var(--wx-border-l2);border-radius:8px;
  background:0 0;color:var(--wx-label-primary);font:inherit;font-size:12.5px;line-height:20px;cursor:pointer;text-decoration:none;
  display:inline-flex;align-items:center;gap:7px;transition:background .15s,border-color .15s}
.wx-sys-btn:hover:not(:disabled){background:var(--wx-interactive-bg-hover);border-color:var(--wx-border-l3)}
.wx-sys-btn:disabled{opacity:.45;cursor:default}
.wx-sys-btn[data-primary="true"]{border-color:var(--wx-button-primary-fill);background:var(--wx-button-primary-fill);
  color:var(--wx-label-primary-foreground);font-weight:550}
.wx-sys-btn[data-primary="true"]:hover:not(:disabled){filter:brightness(1.06);text-decoration:none}
.wx-sys-btn svg{flex:none}
.wx-sys-progress{height:5px;border-radius:999px;background:var(--wx-bg-layer-1);overflow:hidden}
.wx-sys-progress>i{display:block;height:100%;background:var(--wx-state-business-primary);transition:width .2s ease}
.wx-sys-notesLabel{font-size:12px;color:var(--wx-label-tertiary);margin:-4px 0 -8px}
.wx-sys-notes{margin:0;padding:11px 13px;border-radius:10px;background:var(--wx-bg-layer-1);
  color:var(--wx-label-secondary);font-size:12px;line-height:19px;white-space:pre-wrap;overflow-wrap:anywhere;
  max-height:210px;overflow:auto;font-family:var(--wx-font-sans)}
.wx-sys-error{margin:0;padding:9px 12px;border-radius:9px;background:color-mix(in srgb,var(--wx-error) 8%,transparent);
  border:1px solid color-mix(in srgb,var(--wx-error) 22%,transparent);color:var(--wx-error);
  font-size:12px;line-height:18px;overflow-wrap:anywhere}
.wx-sys-warn{margin:0;padding:10px 12px;border-radius:9px;background:color-mix(in srgb,var(--wx-warn) 10%,transparent);
  border:1px solid color-mix(in srgb,var(--wx-warn) 28%,transparent);color:var(--wx-label-primary);
  font-size:12px;line-height:18px;display:flex;flex-direction:column;gap:8px}
.wx-sys-hint{margin:0;color:var(--wx-label-tertiary);font-size:12px;line-height:18px}
.wx-sys-links{display:flex;align-items:center;gap:16px;flex-wrap:wrap;padding-top:12px;border-top:1px solid var(--wx-border-l1)}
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

const CATEGORY_LABEL_KEYS: Record<NotificationCategory, string> = {
  approval: 'notifyCategoryApproval',
  question: 'notifyCategoryQuestion',
  turnComplete: 'notifyCategoryTurnComplete',
  bot: 'notifyCategoryBot',
  update: 'notifyCategoryUpdate',
}

export function SystemSection(): React.ReactNode {
  const tUi = useT(WEXORA_CHAT_NS)
  const notifSettings = React.useSyncExternalStore(
    subscribeNotificationSettings,
    getNotificationSettingsSnapshot,
    getNotificationSettingsSnapshot,
  )
  const [notifSupported, setNotifSupported] = React.useState(true)
  const [canOpenSystemSettings, setCanOpenSystemSettings] = React.useState(false)
  const [loginItem, setLoginItem] = React.useState<boolean>(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')

  const [version, setVersion] = React.useState('')
  const [update, setUpdate] = React.useState<UpdateState | null>(null)

  React.useEffect(() => {
    const bridge = shellBridge()
    if (bridge?.getNotificationStatus !== undefined) {
      void bridge.getNotificationStatus().then(
        (status) => {
          setNotifSupported(status.supported)
          setCanOpenSystemSettings(status.canOpenSystemSettings)
        },
        () => undefined,
      )
    } else if (bridge?.notify === undefined) {
      setNotifSupported(false)
    }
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

  const updateErrorText = (raw: string): { message: string; detail: string } => {
    if (!raw) return { message: '', detail: '' }
    const classified = classifyUpdateError(raw)
    const kind: UpdateErrorKind = classified.kind
    const map: Record<UpdateErrorKind, string> = {
      unsupported: translate(WEXORA_CHAT_NS, 'unpackedOrDevelopmentBuildWithout'),
      network: translate(WEXORA_CHAT_NS, 'cannotReachUpdateServerCheck'),
      'not-found': translate(WEXORA_CHAT_NS, 'noReleasePackageFoundRemotely'),
      signature: tUi('updateSignatureError'),
      checksum: tUi('updateChecksumError'),
      disk: tUi('updateDiskError'),
      busy: tUi('updateBusyError'),
      generic: tUi('updateGenericError'),
    }
    return { message: map[kind], detail: classified.raw }
  }

  const saveNotificationPatch = (patch: NotificationSettingsPatch): void => {
    setNotice('')
    void updateNotificationSettings(patch)
  }

  const testNotification = async (): Promise<void> => {
    setError('')
    setNotice('')
    try {
      // force=true：跳过前台抑制 / 免打扰时段，让用户点「测试」一定能看到效果。
      const sent = await notify({
        title: 'Wexora',
        body: translate(WEXORA_CHAT_NS, 'thisIsATestNotification'),
        category: 'update',
        force: true,
      })
      if (sent) setNotice(tUi('testNotificationSent'))
      else setError(tUi('testNotificationBlocked'))
    } catch (cause) {
      setError(friendlyInlineError(cause))
    }
  }

  const toggleLoginItem = async (): Promise<void> => {
    setError('')
    setNotice('')
    const bridge = shellBridge()
    if (bridge?.setLoginItem === undefined) {
      setError(translate(WEXORA_CHAT_NS, 'launchAtLoginIsNot'))
      return
    }
    try {
      const next = await bridge.setLoginItem(!loginItem)
      setLoginItem(next)
    } catch (cause) {
      setError(friendlyInlineError(cause))
    }
  }

  const checkUpdate = async (): Promise<void> => {
    setError('')
    setNotice('')
    const bridge = updateBridge()
    if (bridge.checkUpdate === undefined) {
      setError(translate(WEXORA_CHAT_NS, 'updateCheckIsNotSupported'))
      return
    }
    try {
      setUpdate(await bridge.checkUpdate())
    } catch (cause) {
      setError(friendlyInlineError(cause))
    }
  }

  const downloadUpdate = async (): Promise<void> => {
    setError('')
    const bridge = updateBridge()
    if (bridge.downloadUpdate === undefined) {
      setError(translate(WEXORA_CHAT_NS, 'updateDownloadIsNotSupported'))
      return
    }
    try {
      setUpdate(await bridge.downloadUpdate())
    } catch (cause) {
      setError(friendlyInlineError(cause))
    }
  }

  const cancelDownload = async (): Promise<void> => {
    const bridge = updateBridge()
    if (bridge.cancelUpdateDownload === undefined) return
    try {
      setUpdate(await bridge.cancelUpdateDownload())
    } catch (cause) {
      setError(friendlyInlineError(cause))
    }
  }

  const installUpdate = async (): Promise<void> => {
    setError('')
    const bridge = updateBridge()
    if (bridge.installUpdate === undefined) {
      setError(translate(WEXORA_CHAT_NS, 'installingUpdatesIsNotSupported'))
      return
    }
    try {
      setUpdate(await bridge.installUpdate())
    } catch (cause) {
      setError(friendlyInlineError(cause))
    }
  }

  const saveUpdateSettings = (patch: UpdateSettingsPatch): void => {
    setError('')
    const bridge = updateBridge()
    if (bridge.setUpdateSettings === undefined) {
      setError(translate(WEXORA_CHAT_NS, 'updateCheckIsNotSupported'))
      return
    }
    void bridge.setUpdateSettings(patch).then(setUpdate, (cause: unknown) => setError(friendlyInlineError(cause)))
  }

  const phase = update?.phase ?? 'idle'
  const busy = phase === 'checking' || phase === 'downloading' || phase === 'installing'
  const stateBadge =
    phase === 'checking'
      ? { color: 'var(--wx-label-tertiary)', label: tUi('checking') }
      : phase === 'available'
        ? { color: 'var(--wx-warn)', label: `${tUi('newVersionBadge')} ${update?.version ?? ''}`.trim() }
        : phase === 'downloading'
          ? { color: 'var(--wx-state-business-primary)', label: `↓ ${Math.round(update?.percent ?? 0)}%` }
          : phase === 'downloaded'
            ? { color: 'var(--wx-success)', label: tUi('versionReadyBadge') }
            : phase === 'installing'
              ? { color: 'var(--wx-state-business-primary)', label: tUi('installingLabel') }
              : phase === 'not-available'
                ? { color: 'var(--wx-success)', label: tUi('upToDate') }
                : phase === 'unsupported'
                  ? { color: 'var(--wx-label-caption)', label: tUi('notEnabled') }
                  : phase === 'error'
                    ? { color: 'var(--wx-error)', label: tUi('checkFailed') }
                    : { color: 'var(--wx-label-caption)', label: '' }

  const currentVersion = version.length > 0 ? version : update?.currentVersion ?? '—'
  const updateSettings = update?.settings ?? DEFAULT_UPDATE_SETTINGS
  const mainErrorInfo = updateErrorText(update?.error ?? '')
  const backgroundErrorInfo = updateErrorText(update?.backgroundError ?? '')
  const percent = Math.min(100, Math.max(0, update?.percent ?? 0))
  const lastChecked = formatTime(update?.lastCheckedAt)
  const releaseDate = formatReleaseDate(update?.releaseDate)

  return (
    <div className="wx-sys">
      <style>{SYS_CSS}</style>

      <div className="wx-sys-head">
        <h2 className="wx-sys-title">{tUi('system')}</h2>
        <p className="wx-sys-subtitle">{tUi('notificationsLaunchAtLoginAnd')}</p>
      </div>

      <div className="wx-sys-group">
        <div className="wx-sys-row">
          <span className="wx-sys-rowIcon" data-tone="blue" aria-hidden="true"><BellIcon /></span>
          <div className="wx-sys-rowText">
            <span className="wx-sys-rowTitle">{tUi('systemNotifications')}</span>
            <span className="wx-sys-rowDesc">{tUi('notifyOnPendingApprovalsOr')}</span>
          </div>
          <div className="wx-sys-rowAside">
            {notifSettings.enabled && notifSupported ? (
              <button type="button" className="wx-sys-textbtn" onClick={() => void testNotification()}>{tUi('test')}</button>
            ) : null}
            {canOpenSystemSettings ? (
              <button
                type="button"
                className="wx-sys-textbtn"
                onClick={() => void shellBridge()?.openSystemNotificationSettings?.().catch(() => undefined)}
              >
                {tUi('openSystemNotificationSettings')}
              </button>
            ) : null}
            <Toggle
              on={notifSettings.enabled}
              onClick={() => saveNotificationPatch({ enabled: !notifSettings.enabled })}
              label={tUi('toggleSystemNotifications')}
            />
          </div>
        </div>

        {!notifSupported ? (
          <div style={{ padding: '0 16px 12px' }}><p className="wx-sys-error">{tUi('notificationUnsupportedHint')}</p></div>
        ) : null}

        <details className="wx-sys-details">
          <summary>{tUi('notificationPreferences')}</summary>
          <div className="wx-sys-prefbody">
            <div className="wx-sys-catgrid">
              {(Object.keys(CATEGORY_LABEL_KEYS) as NotificationCategory[]).map((category) => (
                <div className="wx-sys-catitem" key={category}>
                  <span>{tUi(CATEGORY_LABEL_KEYS[category])}</span>
                  <Toggle
                    on={notifSettings.categories[category]}
                    disabled={!notifSettings.enabled}
                    onClick={() => saveNotificationPatch({ categories: { [category]: !notifSettings.categories[category] } })}
                    label={tUi(CATEGORY_LABEL_KEYS[category])}
                  />
                </div>
              ))}
            </div>

            <div className="wx-sys-compactrow">
              <div>
                <div>{tUi('notificationSound')}</div>
                <small>{tUi('notificationSoundDesc')}</small>
              </div>
              <Toggle
                on={notifSettings.sound}
                disabled={!notifSettings.enabled}
                onClick={() => saveNotificationPatch({ sound: !notifSettings.sound })}
                label={tUi('notificationSound')}
              />
            </div>

            <div className="wx-sys-compactrow">
              <div>
                <div>{tUi('notifyWhenFocusedLabel')}</div>
                <small>{tUi('notifyWhenFocusedDesc')}</small>
              </div>
              <Toggle
                on={notifSettings.notifyWhenFocused}
                disabled={!notifSettings.enabled}
                onClick={() => saveNotificationPatch({ notifyWhenFocused: !notifSettings.notifyWhenFocused })}
                label={tUi('notifyWhenFocusedLabel')}
              />
            </div>

            <div className="wx-sys-compactrow">
              <div>
                <div>{tUi('quietHoursLabel')}</div>
                <small>{tUi('quietHoursDesc')}</small>
              </div>
              <div className="wx-sys-rowAside">
                {notifSettings.quietHoursEnabled ? (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <input
                      type="time"
                      className="wx-sys-timeinput"
                      aria-label={`${tUi('quietHoursLabel')} start`}
                      value={notifSettings.quietHoursStart}
                      onChange={(e) => saveNotificationPatch({ quietHoursStart: e.target.value })}
                    />
                    <span>–</span>
                    <input
                      type="time"
                      className="wx-sys-timeinput"
                      aria-label={`${tUi('quietHoursLabel')} end`}
                      value={notifSettings.quietHoursEnd}
                      onChange={(e) => saveNotificationPatch({ quietHoursEnd: e.target.value })}
                    />
                  </span>
                ) : null}
                <Toggle
                  on={notifSettings.quietHoursEnabled}
                  disabled={!notifSettings.enabled}
                  onClick={() => saveNotificationPatch({ quietHoursEnabled: !notifSettings.quietHoursEnabled })}
                  label={tUi('quietHoursLabel')}
                />
              </div>
            </div>
            <p className="wx-sys-hint">{tUi('systemNotificationsBlockedHint')}</p>
          </div>
        </details>

        <div className="wx-sys-row">
          <span className="wx-sys-rowIcon" data-tone="green" aria-hidden="true"><PowerIcon /></span>
          <div className="wx-sys-rowText">
            <span className="wx-sys-rowTitle">{tUi('launchAtLogin')}</span>
            <span className="wx-sys-rowDesc">{tUi('startAutomaticallyAfterLoginMinimized')}</span>
          </div>
          <div className="wx-sys-rowAside">
            <Toggle on={loginItem} onClick={() => void toggleLoginItem()} label={tUi('toggleLaunchAtLogin')} />
          </div>
        </div>
      </div>

      <section className="wx-sys-group wx-sys-update">
        <div className="wx-sys-updateTop">
          <span className="wx-sys-rowIcon" data-tone="blue" aria-hidden="true"><CloudUpIcon /></span>
          <div className="wx-sys-rowText">
            <span className="wx-sys-rowTitle">{tUi('appUpdates')}</span>
            <p className="wx-sys-version">
              {tUi('currentVersion')}{' '}<span className="wx-sys-badge">{currentVersion}</span>
              {' · '}{tUi('updateFeed')}{' '}<a href={LATEST_URL} target="_blank" rel="noopener noreferrer">GitHub Releases</a>
            </p>
          </div>
          {stateBadge.label.length > 0 ? (
            <span className="wx-sys-state">
              <span className="wx-sys-dot" style={{ background: stateBadge.color }} />
              {stateBadge.label}
            </span>
          ) : null}
        </div>

        {update?.rollbackNotice !== undefined ? (
          <div className="wx-sys-warn" role="alert">
            <strong>{tUi('rollbackBannerTitle')}</strong>
            <span>{tUi('rollbackBannerBody', { count: update.rollbackNotice.rapidExits })}</span>
            {update.rollbackNotice.previousVersion !== undefined ? (
              <span>{tUi('rollbackPreviousVersion', { version: update.rollbackNotice.previousVersion })}</span>
            ) : null}
            <div>
              <a className="wx-sys-btn" href={update.rollbackNotice.releasesUrl} target="_blank" rel="noopener noreferrer">
                {tUi('openHistoryReleases')} <ExternalIcon />
              </a>
            </div>
          </div>
        ) : null}

        {phase === 'downloading' ? (
          <div>
            <div
              className="wx-sys-progress"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(percent)}
            >
              <i style={{ width: `${percent}%` }} />
            </div>
            <p className="wx-sys-hint" style={{ marginTop: 6 }}>
              {formatBytes(update?.received) || '0 B'}
              {(update?.total ?? 0) > 0 ? ` / ${formatBytes(update?.total)}` : ''}
              {(update?.bytesPerSecond ?? 0) > 0 ? ` · ${formatBytes(update?.bytesPerSecond)}/s` : ''}
            </p>
          </div>
        ) : null}

        <div className="wx-sys-actions">
          <button type="button" className="wx-sys-btn" disabled={busy} onClick={() => void checkUpdate()}>
            <RefreshIcon /> {phase === 'checking' ? tUi('checking') : phase === 'error' ? tUi('retryCheck') : tUi('checkForUpdates')}
          </button>
          {phase === 'available' ? (
            <button type="button" className="wx-sys-btn" data-primary="true" onClick={() => void downloadUpdate()}>
              {tUi('downloadUpdate')}{update?.version !== undefined ? ` ${update.version}` : ''}
            </button>
          ) : null}
          {phase === 'downloading' ? (
            <button type="button" className="wx-sys-btn" onClick={() => void cancelDownload()}>
              {tUi('cancelDownload')}
            </button>
          ) : null}
          {phase === 'downloaded' ? (
            <button type="button" className="wx-sys-btn" data-primary="true" onClick={() => void installUpdate()}>
              {tUi('installAndRestart')}
            </button>
          ) : null}
          {phase === 'installing' ? (
            <button type="button" className="wx-sys-btn" data-primary="true" disabled>{tUi('installingLabel')}</button>
          ) : null}
          {phase === 'unsupported' ? (
            <a className="wx-sys-btn" href={RELEASES_URL} target="_blank" rel="noopener noreferrer">{tUi('downloadLatestVersion')}</a>
          ) : null}
        </div>

        {(lastChecked.length > 0 || releaseDate.length > 0) && phase !== 'downloading' ? (
          <p className="wx-sys-hint">
            {lastChecked.length > 0 ? `${tUi('lastCheckedAtLabel')}：${lastChecked}` : ''}
            {lastChecked.length > 0 && releaseDate.length > 0 ? ' · ' : ''}
            {releaseDate.length > 0 ? `${tUi('releaseDateLabel')}：${releaseDate}` : ''}
          </p>
        ) : null}

        {update?.notes !== undefined && update.notes.length > 0 ? (
          <>
            <div className="wx-sys-notesLabel">{tUi('changelog')}</div>
            <pre className="wx-sys-notes">{update.notes}</pre>
          </>
        ) : null}

        {mainErrorInfo.message.length > 0 ? <p className="wx-sys-error" title={mainErrorInfo.detail}>{mainErrorInfo.message}</p> : null}
        {backgroundErrorInfo.message.length > 0 && backgroundErrorInfo.detail !== mainErrorInfo.detail ? (
          <p className="wx-sys-error" style={{ opacity: 0.85 }} title={backgroundErrorInfo.detail}>{backgroundErrorInfo.message}</p>
        ) : null}

        <div className="wx-sys-prefgrid">
          <PrefCell title={tUi('autoCheckUpdates')} desc={tUi('autoCheckUpdatesDesc')}>
            <Toggle
              on={updateSettings.autoCheck}
              onClick={() => saveUpdateSettings({ autoCheck: !updateSettings.autoCheck })}
              label={tUi('autoCheckUpdates')}
            />
          </PrefCell>
          <PrefCell title={tUi('autoDownloadUpdates')} desc={tUi('autoDownloadUpdatesDesc')}>
            <Toggle
              on={updateSettings.autoDownload}
              disabled={!updateSettings.autoCheck}
              onClick={() => saveUpdateSettings({ autoDownload: !updateSettings.autoDownload })}
              label={tUi('autoDownloadUpdates')}
            />
          </PrefCell>
          <PrefCell title={tUi('autoInstallOnQuit')} desc={tUi('autoInstallOnQuitDesc')}>
            <Toggle
              on={updateSettings.autoInstallOnQuit}
              onClick={() => saveUpdateSettings({ autoInstallOnQuit: !updateSettings.autoInstallOnQuit })}
              label={tUi('autoInstallOnQuit')}
            />
          </PrefCell>
          <PrefCell title={tUi('silentInstallLabel')} desc={tUi('silentInstallDesc')}>
            <Toggle
              on={updateSettings.silentInstall}
              onClick={() => saveUpdateSettings({ silentInstall: !updateSettings.silentInstall })}
              label={tUi('silentInstallLabel')}
            />
          </PrefCell>
          <PrefCell title={tUi('updateNotifyToggle')} desc={tUi('updateNotifyToggleDesc')}>
            <Toggle
              on={updateSettings.notify}
              onClick={() => saveUpdateSettings({ notify: !updateSettings.notify })}
              label={tUi('updateNotifyToggle')}
            />
          </PrefCell>
          <div className="wx-sys-prefcell">
            <div className="wx-sys-rowText">
              <span className="wx-sys-rowTitle" style={{ fontSize: 12.5 }}>{tUi('updateChannelLabel')}</span>
              {updateSettings.channel === 'beta' ? <small className="wx-sys-hint" style={{ fontSize: 11 }}>{tUi('channelBetaHint')}</small> : null}
            </div>
            <select
              className="wx-sys-select"
              aria-label={tUi('updateChannelLabel')}
              value={updateSettings.channel}
              onChange={(e) => saveUpdateSettings({ channel: e.target.value === 'beta' ? 'beta' : 'stable' })}
            >
              <option value="stable">{tUi('channelStable')}</option>
              <option value="beta">{tUi('channelBeta')}</option>
            </select>
          </div>
        </div>

        {notice.length > 0 ? <p className="wx-sys-hint">{notice}</p> : null}
        {error.length > 0 ? <p className="wx-sys-error">{error}</p> : null}

        <div className="wx-sys-links">
          <a href={RELEASES_URL} target="_blank" rel="noopener noreferrer">{tUi('changelog')}{' '}<ExternalIcon /></a>
          <a href={SITE_URL} target="_blank" rel="noopener noreferrer">{tUi('officialWebsite')}{' '}<ExternalIcon /></a>
          <a href={ISSUES_URL} target="_blank" rel="noopener noreferrer">{tUi('reportAnIssue')}{' '}<ExternalIcon /></a>
        </div>
      </section>

      <div className="wx-sys-about">
        <span>{tUi('wexoraLocalFirstAgentWorkspace')}</span>
        <a href={REPO_URL} target="_blank" rel="noopener noreferrer">{tUi('projectHomepage')}</a>
      </div>
    </div>
  )
}

function PrefCell(props: { title: string; desc: string; children: React.ReactNode }): React.ReactNode {
  return (
    <div className="wx-sys-prefcell">
      <div className="wx-sys-rowText">
        <span className="wx-sys-rowTitle" style={{ fontSize: 12.5 }}>{props.title}</span>
        <small className="wx-sys-rowDesc" style={{ fontSize: 11 }}>{props.desc}</small>
      </div>
      {props.children}
    </div>
  )
}

function friendlyInlineError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
