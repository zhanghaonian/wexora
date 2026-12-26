/**
 * 右侧面板（对齐 0.2.3 `sidebar-right` 的「开始」指南 + 标签页）。
 *
 * 结构：
 *   头部（38px）：指南针 + 标签标题 + 控件（全屏 / 收起 / 关闭）；
 *   标签条：guide / files / preview 标签；
 *   正文：开始指南（工作区文件 / 新建终端 / 浏览器 / 更多工具）或文件列表或预览。
 *
 * 文档预览复用 `FilePreview`；文件列表经 `workspaceFiles` RPC 读取会话工作区。
 */

import React, { useEffect, useState, useSyncExternalStore } from 'react'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { callPreviewRpc } from './rpc'
import { openExternally } from './store'
import { FilePreview } from './FilePreview'
import { TerminalTab } from './TerminalTab'
import { BrowserTab } from './BrowserTab'
import { ToolsTab } from './ToolsTab'
import { OutlineTab } from './OutlineTab'
import { ChangesTab } from '@/features/chat/changes-tab'
import { SideChatTab } from './SideChatTab'
import { BotHomePanel } from '@/features/bots/BotHomePanel'
import { BotRoomView } from '@/features/bots/BotRoomView'
import { getBotsRuntime } from '@/features/bots/runtime'
import { ensureProduced, getProducedVersion, producedTurns, subscribeProduced } from './produced'
import { formatSize } from './deliverable-meta'
import { DeliverableFileCard } from './FileCard'
import {
  closeRightPanel,
  closeTab,
  getRightPanel,
  getCurrentSession,
  openBrowserTab,
  openDeliverablesTab,
  openFilesTab,
  openChangesTab,
  openOutlineTab,
  openPreviewTab,
  openTerminalTab,
  openToolsTab,
  moveTab,
  setActiveTab,
  setSecondaryTab,
  splitWithTab,
  subscribeRightPanel,
  toggleFullscreen,
  toggleSplit,
  type RightTab,
} from './right-panel-store'
import './right-panel.css'
import { useT } from '@/features/i18n-bridge'
import { WEXORA_PREVIEW_NS } from './locales'

type PreviewT = ReturnType<typeof useT>

/** U-15：固定 kind 的标签标题按当前语言实时求值（切语言后已打开的标签也会变）。 */
function localizedTabTitle(tab: RightTab, t: PreviewT): string {
  switch (tab.kind) {
    case 'guide':
      return t('tabStart')
    case 'files':
      return t('tabFiles')
    case 'deliverables':
      return t('tabDeliverables')
    case 'terminal':
      return t('tabTerminal')
    case 'browser':
      return t('tabBrowser')
    case 'tools':
      return t('tabTools')
    case 'outline':
      return t('tabOutline')
    case 'changes':
      return t('tabChanges')
    default:
      return tab.title
  }
}

interface FileEntry {
  name: string
  path: string
  isDirectory: boolean
  size: number
}

export function RightPanel(): React.JSX.Element | null {
  const state = useSyncExternalStore(subscribeRightPanel, getRightPanel, getRightPanel)
  const tabStripRef = React.useRef<HTMLDivElement | null>(null)
  // 标签较多超出标签条宽度时，把当前激活标签滚动到可视区内，避免新标签只露出半截。
  React.useEffect(() => {
    const activeEl = tabStripRef.current?.querySelector<HTMLElement>('[data-active="true"]')
    activeEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [state.activeId, state.tabs.length])
  const fullscreen = state.fullscreen
  const t = useT(WEXORA_PREVIEW_NS)

  // 恢复上次拖拽的宽度（只在挂载时读一次）。
  useEffect(() => {
    try {
      const saved = localStorage.getItem(DOCK_STORAGE_KEY)
      if (saved !== null && saved.length > 0) {
        document.documentElement.style.setProperty('--wxrp-dock-width', saved)
      }
    } catch {
      /* 隐私模式下读不了，忽略 */
    }
  }, [])

  if (!state.open) return null

  const active = state.tabs.find((tab) => tab.id === state.activeId) ?? null
  const secondaryTab =
    state.secondaryId !== null ? (state.tabs.find((tab) => tab.id === state.secondaryId) ?? null) : null
  const splitActive = state.split && secondaryTab !== null && active !== null

  const readDraggedTabId = (event: React.DragEvent): string => {
    const fromMime = event.dataTransfer.getData('text/wexora-tab-id')
    if (fromMime.length > 0) return fromMime
    const plain = event.dataTransfer.getData('text/plain')
    return state.tabs.some((tab) => tab.id === plain) ? plain : ''
  }

  return (
    <div className="wxrp-panel" data-wexora-right-panel="" data-fullscreen={fullscreen || undefined}>
      {!fullscreen && <DockResizeHandle />}
      <div className="wxrp-header">
        <div className="wxrp-tabStrip" ref={tabStripRef} role="tablist">
          {state.tabs.map((tab) => (
            <div
              key={tab.id}
              className="wxrp-tab"
              data-active={tab.id === state.activeId || undefined}
              data-secondary={splitActive && tab.id === state.secondaryId ? true : undefined}
              draggable
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('text/wexora-tab-id', tab.id)
                event.dataTransfer.setData('text/plain', tab.id)
              }}
              onDragOver={(event) => {
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
              }}
              onDrop={(event) => {
                event.preventDefault()
                event.stopPropagation()
                const draggedId = readDraggedTabId(event)
                if (draggedId.length > 0) moveTab(draggedId, tab.id)
              }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab.id === state.activeId}
                className="wxrp-tabMain"
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.kind === 'guide' && <CompassIcon />}
                <span className="wxrp-tabLabel">{localizedTabTitle(tab, t)}</span>
              </button>
              {tab.kind !== 'guide' && (
                <button
                  type="button"
                  className="wxrp-tabClose wxrp-tabCloseBtn"
                  aria-label={`${t('close')} ${localizedTabTitle(tab, t)}`}
                  title={t('close')}
                  onClick={(event) => {
                    event.stopPropagation()
                    closeTab(tab.id)
                  }}
                >
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
                    <path d="M2 2l6 6M8 2 2 8" />
                  </svg>
                </button>
              )}
            </div>
          ))}
        </div>
        <div className="wxrp-headerActions">
          <P.Tooltip label={t('tabOutline')} side="bottom" delayMs={500}>
            <button
              type="button"
              className="wxrp-iconButton"
              aria-label={t('tabOutline')}
              onClick={() => openOutlineTab()}
            >
              <OutlineIcon />
            </button>
          </P.Tooltip>
          <P.Tooltip label={state.split ? t('exitSplit') : t('split')} side="bottom" delayMs={500}>
            <button
              type="button"
              className="wxrp-iconButton"
              aria-label={state.split ? t('exitSplit') : t('split')}
              aria-pressed={state.split}
              onClick={toggleSplit}
            >
              <SplitIcon />
            </button>
          </P.Tooltip>
          <P.Tooltip label={fullscreen ? t('exitFullscreen') : t('fullscreen')} side="bottom" delayMs={500}>
            <button
              type="button"
              className="wxrp-iconButton"
              aria-label={fullscreen ? t('exitFullscreen') : t('fullscreen')}
              aria-keyshortcuts="Ctrl+Alt+Enter"
              onClick={toggleFullscreen}
            >
              {fullscreen ? <ExitFullscreenIcon /> : <FullscreenIcon />}
            </button>
          </P.Tooltip>
          <P.Tooltip label={t('collapse')} side="bottom" delayMs={500}>
            <button
              type="button"
              className="wxrp-iconButton"
              aria-label={t('collapse')}
              aria-keyshortcuts="Ctrl+Alt+B"
              onClick={closeRightPanel}
            >
              <PanelIcon />
            </button>
          </P.Tooltip>
          <P.Tooltip label={t('closePanel')} side="bottom" delayMs={500}>
            <button
              type="button"
              className="wxrp-iconButton"
              aria-label={t('closePanel')}
              onClick={closeRightPanel}
            >
              <CloseIcon />
            </button>
          </P.Tooltip>
        </div>
      </div>
      {splitActive && (
        <div className="wxrp-splitBar">
          <label htmlFor="wxrp-secondary-select">{t('splitSecondary')}</label>
          <select
            id="wxrp-secondary-select"
            className="wxrp-splitSelect"
            aria-label={t('splitSecondary')}
            value={state.secondaryId ?? ''}
            onChange={(event) => {
              if (event.target.value.length > 0) setSecondaryTab(event.target.value)
            }}
          >
            {state.tabs
              .filter((tab) => tab.id !== state.activeId)
              .map((tab) => (
                <option key={tab.id} value={tab.id}>
                  {localizedTabTitle(tab, t)}
                </option>
              ))}
          </select>
        </div>
      )}
      <div className="wxrp-body" data-split={splitActive || undefined}>
        {splitActive && secondaryTab !== null ? (
          <>
            <div className="wxrp-splitPane">{renderTabBody(active)}</div>
            <div
              className="wxrp-splitPane"
              onDragOver={(event) => {
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
              }}
              onDrop={(event) => {
                event.preventDefault()
                const draggedId = readDraggedTabId(event)
                if (draggedId.length > 0) splitWithTab(draggedId, active?.id)
              }}
            >
              {renderTabBody(secondaryTab)}
            </div>
          </>
        ) : (
          renderTabBody(active)
        )}
      </div>
    </div>
  )
}

/** 单个标签的正文（分屏时两栏共用）。 */
function renderTabBody(active: RightTab | null): React.ReactNode {
  if (active === null || active.kind === 'guide') return <GuideTab />
  if (active.kind === 'files') return <FilesTab sessionId={active.sessionId} />
  if (active.kind === 'deliverables') return <DeliverablesTab sessionId={active.sessionId} />
  if (active.kind === 'terminal') return <TerminalTab sessionId={active.sessionId} />
  if (active.kind === 'browser') return <BrowserTab url={active.url} />
  if (active.kind === 'tools') return <ToolsTab sessionId={active.sessionId} />
  if (active.kind === 'outline') return <OutlineTab sessionId={active.sessionId} />
  if (active.kind === 'changes') return <ChangesTab sessionId={active.sessionId} turn={active.turn} />
  if (active.kind === 'chat') return <SideChatTab sessionId={active.sessionId} title={active.title} />
  if (active.kind === 'bot') {
    const runtime = getBotsRuntime()
    if (runtime === undefined || active.botId === undefined) return null
    return <BotHomePanel botId={active.botId} botName={active.title} host={runtime.host} t={runtime.t} />
  }
  if (active.kind === 'room') {
    const runtime = getBotsRuntime()
    if (runtime === undefined || active.roomId === undefined) return null
    return <BotRoomView roomId={active.roomId} host={runtime.host} t={runtime.t} />
  }
  if (active.kind === 'preview') {
    if (active.inlineHtml !== undefined) return <InlineHtmlPreview html={active.inlineHtml} />
    return <FilePreview path={active.path ?? ''} sessionId={active.sessionId} />
  }
  return null
}

/**
 * 停靠宽度拖拽把手。
 *
 * 面板停在 frame 之上、对话列用 `margin-right: var(--wxrp-dock-width)` 让位，
 * 所以宽度只由这一个 CSS 变量决定 —— 拖拽时改它，面板与对话列同步伸缩。
 * 宽度持久化到 localStorage，下次打开沿用。
 */
const DOCK_MIN = 300
const DOCK_MAX_RATIO = 0.6
const DOCK_STORAGE_KEY = 'wexora.rightPanel.dockWidth'

function clampDockWidth(px: number): number {
  const max = Math.max(DOCK_MIN, Math.round(window.innerWidth * DOCK_MAX_RATIO))
  return Math.min(max, Math.max(DOCK_MIN, Math.round(px)))
}

function applyDockWidth(px: number): void {
  document.documentElement.style.setProperty('--wxrp-dock-width', `${clampDockWidth(px)}px`)
}

function DockResizeHandle(): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()

    const startX = event.clientX
    const startWidth = document.documentElement.getBoundingClientRect().right - event.clientX
    const target = event.currentTarget
    target.setPointerCapture(event.pointerId)
    document.body.dataset.wexoraResizing = 'right-panel'

    const onMove = (moveEvent: PointerEvent): void => {
      applyDockWidth(startWidth - (moveEvent.clientX - startX))
    }
    const onUp = (): void => {
      target.removeEventListener('pointermove', onMove)
      target.removeEventListener('pointerup', onUp)
      target.removeEventListener('pointercancel', onUp)
      delete document.body.dataset.wexoraResizing
      const width = getComputedStyle(document.documentElement).getPropertyValue('--wxrp-dock-width')
      try {
        localStorage.setItem(DOCK_STORAGE_KEY, width.trim())
      } catch {
        /* 隐私模式下写不了，忽略 */
      }
    }

    target.addEventListener('pointermove', onMove)
    target.addEventListener('pointerup', onUp)
    target.addEventListener('pointercancel', onUp)
  }

  const onDoubleClick = (): void => {
    document.documentElement.style.removeProperty('--wxrp-dock-width')
    try {
      localStorage.removeItem(DOCK_STORAGE_KEY)
    } catch {
      /* 忽略 */
    }
  }

  return (
    <div
      className="wxrp-dockHandle"
      role="separator"
      aria-orientation="vertical"
      aria-label={tUi('resizePanelWidth')}
      title={tUi('dragToResizeWidthDouble')}
      onPointerDown={onPointerDown}
      onDoubleClick={onDoubleClick}
    />
  )
}

/** 开始指南：指南针 + 入口胶囊（对齐框架 `GuideBody`）。 */
function GuideTab(): React.JSX.Element {
  const t = useT(WEXORA_PREVIEW_NS)
  return (
    <div className="wxrp-guide" data-wexora-guide>
      <span className="wxrp-guideHero" aria-hidden="true">
        <CompassIcon size={56} />
      </span>
      <GuideEntry
        icon={<FolderIcon />}
        title={t('tabFiles')}
        description={t('guideFilesDesc')}
        shortcut="Ctrl + P"
        onClick={() => openFilesTab(getCurrentSession())}
      />
      <GuideEntry
        icon={<DeliverableIcon />}
        title={t('tabDeliverables')}
        description={t('guideDeliverablesDesc')}
        onClick={() => openDeliverablesTab(getCurrentSession())}
      />
      <GuideEntry
        icon={<OutlineIcon size={20} />}
        title={t('tabOutline')}
        description={t('guideOutlineDesc')}
        onClick={() => openOutlineTab(getCurrentSession())}
      />
      <GuideEntry
        icon={<OutlineIcon size={20} />}
        title={t('tabChanges')}
        description={t('guideChangesDesc')}
        onClick={() => openChangesTab(getCurrentSession())}
      />
      <GuideEntry
        icon={<TerminalIcon />}
        title={t('guideTerminal')}
        description={t('guideTerminalDesc')}
        shortcut="Ctrl + `"
        chevron
        onClick={() => openTerminalTab(getCurrentSession())}
      />
      <GuideEntry
        icon={<GlobeIcon />}
        title={t('tabBrowser')}
        description={t('guideBrowserDesc')}
        shortcut="Ctrl + T"
        onClick={() => openBrowserTab()}
      />
      <GuideEntry icon={<GridIcon />} title={t('tabTools')} onClick={() => openToolsTab()} />
    </div>
  )
}

function GuideEntry(props: {
  icon: React.JSX.Element
  title: string
  description?: string
  shortcut?: string
  chevron?: boolean
  onClick: () => void
}): React.JSX.Element {
  return (
    <button type="button" className="wxrp-guideEntry" onClick={props.onClick}>
      <span className="wxrp-guideEntryIcon">{props.icon}</span>
      <span className="wxrp-guideEntryText">
        <span className="wxrp-guideEntryTitle">
          {props.title}
          {props.chevron && (
            <svg className="wxrp-guideEntryChevron" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ marginLeft: 6, verticalAlign: '-1px' }}>
              <path d="M4 3l3 3-3 3" />
            </svg>
          )}
        </span>
        {props.description !== undefined && (
          <span className="wxrp-guideEntryDescription">{props.description}</span>
        )}
      </span>
      {props.shortcut !== undefined && <span className="wxrp-guideEntryShortcut">{props.shortcut}</span>}
    </button>
  )
}

/** 工作区文件浏览器：可进子目录、有面包屑、显示大小。 */
function FilesTab({ sessionId }: { sessionId?: string }): React.JSX.Element {
  const t = useT(WEXORA_PREVIEW_NS)
  const [cwd, setCwd] = useState('.')
  const [entries, setEntries] = useState<FileEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    setEntries(null)
    setError(null)
    void callPreviewRpc<{ entries?: FileEntry[] }>('workspaceFiles.list', { sessionId, path: cwd })
      .then((value) => {
        if (alive) setEntries(value.entries ?? [])
      })
      .catch((err: unknown) => {
        if (alive) {
          setError(err instanceof Error ? err.message : String(err))
          setEntries([])
        }
      })
    return () => {
      alive = false
    }
  }, [sessionId, cwd])

  // 会话切换时回到工作区根。
  useEffect(() => {
    setCwd('.')
  }, [sessionId])

  if (entries === null) {
    return <div className="wxrp-filesEmpty">{t('readingWorkspace')}</div>
  }

  const crumbs = cwd === '.' ? [] : cwd.split('/').filter((part) => part.length > 0)

  return (
    <div className="wxrp-filesWrap">
      <div className="wxrp-crumbs">
        <button type="button" className="wxrp-crumb" onClick={() => setCwd('.')}>
          {t('workspaceRoot')}
        </button>
        {crumbs.map((part, index) => {
          const target = crumbs.slice(0, index + 1).join('/')
          return (
            <React.Fragment key={target}>
              <span className="wxrp-crumbSep">/</span>
              <button type="button" className="wxrp-crumb" onClick={() => setCwd(target)}>
                {part}
              </button>
            </React.Fragment>
          )
        })}
      </div>
      <div className="wxrp-files">
        {cwd !== '.' && (
          <button type="button" className="wxrp-fileRow" title={t('backUp')} onClick={() => setCwd(parentOf(cwd))}>
            <span className="wxrp-fileIcon">
              <UpIcon />
            </span>
            <span className="wxrp-fileName">..</span>
          </button>
        )}
        {error !== null && <div className="wxrp-filesEmpty">{t('readFailed')}{error}</div>}
        {error === null && entries.length === 0 && (
          <div className="wxrp-filesEmpty">{cwd === '.' ? t('workspaceEmpty') : t('folderEmpty')}</div>
        )}
        {entries.map((entry) => (
          <button
            key={entry.path}
            type="button"
            className="wxrp-fileRow"
            title={entry.path}
            onClick={() => {
              if (entry.isDirectory) setCwd(entry.path)
              else openPreviewTab(entry.path, sessionId)
            }}
          >
            <span className="wxrp-fileIcon">
              {entry.isDirectory ? <FolderIcon /> : <FileIcon />}
            </span>
            <span className="wxrp-fileName">{entry.name}</span>
            {!entry.isDirectory && entry.size > 0 && (
              <span className="wxrp-fileMeta">{formatSize(entry.size)}</span>
            )}
          </button>
        ))}
      </div>
    </div>
  )
}

/** 取父目录路径（`.` 的父仍是 `.`）。 */
function parentOf(dir: string): string {
  const parts = dir.split('/').filter((part) => part.length > 0)
  parts.pop()
  return parts.length === 0 ? '.' : parts.join('/')
}

/** 内存 HTML 沙箱预览（代码块 HTML 片段在右栏预览打开，禁同源存储与顶层跳转）。 */
function InlineHtmlPreview({ html }: { html: string }): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: 0 }}>
      <div
        style={{
          flex: 'none',
          padding: '6px 10px',
          fontSize: 12,
          color: 'var(--dsw-alias-label-caption)',
          borderBottom: '1px solid var(--dsw-alias-border-l1)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <span>{tUi('sandboxedPreviewNoSameOrigin')}</span>
        <button
          type="button"
          className="wx-dtable-btn"
          onClick={() => {
            const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = 'preview.html'
            a.click()
            window.setTimeout(() => URL.revokeObjectURL(url), 1000)
          }}
        >
          {tUi('downloadHtml')}</button>
      </div>
      <iframe
        title={tUi('inlineHtmlPreview')}
        sandbox="allow-scripts"
        srcDoc={html}
        referrerPolicy="no-referrer"
        style={{ flex: 1, width: '100%', border: 0, background: '#fff' }}
      />
    </div>
  )
}

/** 交付物页：本会话产出的文件汇总（按轮次分组）。 */
function DeliverablesTab({ sessionId }: { sessionId?: string }): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const t = useT(WEXORA_PREVIEW_NS)
  const [groups, setGroups] = useState<Array<{ turn: number; paths: string[] }> | null>(null)
  const producedVersion = useSyncExternalStore(subscribeProduced, getProducedVersion)

  useEffect(() => {
    let alive = true
    if (sessionId === undefined) {
      setGroups([])
      return () => {
        alive = false
      }
    }
    // 订阅缓存版本：回合结束精准失效或重扫完成时自动刷新，不闪空 loading。
    void ensureProduced(sessionId).then(() => {
      if (!alive) return
      setGroups(producedTurns(sessionId))
    })
    return () => {
      alive = false
    }
  }, [sessionId, producedVersion])

  if (groups === null) {
    return <div className="wxrp-filesEmpty">{t('readingDeliverables')}</div>
  }
  if (groups.length === 0) {
    return <div className="wxrp-filesEmpty">{t('noDeliverables')}</div>
  }
  const total = groups.reduce((sum, group) => sum + group.paths.length, 0)
  return (
    <div className="wxrp-filesWrap">
      <div className="wxrp-deliverableSummary">
        <span className="wxrp-deliverableSummaryText">
          {t('deliverablesSummary', { total, turns: groups.length })}
        </span>
      </div>
      <div className="wxrp-files">
        {groups.map((group) => (
          <div key={group.turn} className="wxrp-deliverableGroup">
            <div className="wxrp-filesGroup">
              {tUi('line')}{' '}{group.turn} {tUi('turns')}<span className="wxrp-filesGroupCount">{group.paths.length}</span>
            </div>
            {group.paths.map((path) => (
              <DeliverableFileCard
                key={path}
                path={path}
                sessionId={sessionId}
                onClick={() => openPreviewTab(path, sessionId)}
                onOpenExternal={() => void openExternally(path)}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * 图标（对齐框架的 guide 图标：指南针 / 文件夹 / 终端 / 地球 / 宫格）
 * ------------------------------------------------------------------ */

function CompassIcon({ size = 16 }: { size?: number }): React.JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.2" />
      <path d="M10.6 5.4 8.9 8.9 5.4 10.6l1.7-3.5 3.5-1.7Z" fill="currentColor" />
    </svg>
  )
}

function FolderIcon(): React.JSX.Element {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M2.5 5.5a1.5 1.5 0 0 1 1.5-1.5h3l1.5 2h6.5a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5v-8Z" fill="var(--dsw-static-amber-400, #f7ad31)" />
    </svg>
  )
}

function TerminalIcon(): React.JSX.Element {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="var(--dsw-static-deepseek-500, #4176e6)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="3.5" width="16" height="13" rx="2" />
      <path d="M5.5 8l2.5 2-2.5 2" />
      <path d="M10.5 12h4" />
    </svg>
  )
}

function GlobeIcon(): React.JSX.Element {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="var(--dsw-static-deepseek-500, #4176e6)" strokeWidth="1.5" aria-hidden="true">
      <circle cx="10" cy="10" r="7.5" />
      <path d="M2.5 10h15" />
      <path d="M10 2.5c2 2.2 3 4.7 3 7.5s-1 5.3-3 7.5c-2-2.2-3-4.7-3-7.5s1-5.3 3-7.5Z" />
    </svg>
  )
}

function GridIcon(): React.JSX.Element {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <rect x="3" y="3" width="6" height="6" rx="1.5" />
      <rect x="11" y="3" width="6" height="6" rx="1.5" />
      <rect x="3" y="11" width="6" height="6" rx="1.5" />
      <path d="M14 11v6M11 14h6" />
    </svg>
  )
}

function FileIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 2h5l3 3v9H4V2Z" />
      <path d="M9 2v3h3" />
    </svg>
  )
}

function UpIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 13V3" />
      <path d="M4 7l4-4 4 4" />
    </svg>
  )
}

function DeliverableIcon(): React.JSX.Element {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="var(--dsw-static-deepseek-500, #4176e6)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 2.5h6l4 4v11H5V2.5Z" />
      <path d="M11 2.5v4h4" />
      <path d="M7.5 11.5l1.5 1.5 3-3" />
    </svg>
  )
}

function OutlineIcon({ size }: { size?: number }): React.JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
      <circle cx="3" cy="4" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="3" cy="8" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="3" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <path d="M6 4h7M6 8h7M6 12h5" />
    </svg>
  )
}

/** P3-5：分屏图标（左右两栏）。 */
function SplitIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.6" stroke="currentColor" strokeWidth="1.2" />
      <path d="M8 2.5v11" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  )
}

function FullscreenIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M2.33 10.41V13.17C2.33 13.44 2.56 13.67 2.83 13.67H5.5V14.67H2.83C2 14.67 1.33 14 1.33 13.17V10.41H2.33ZM14.67 13.17C14.67 14 14 14.67 13.17 14.67H10.5V13.67H13.17C13.44 13.67 13.67 13.44 13.67 13.17V10.41H14.67V13.17ZM13.17 1.33C14 1.33 14.67 2 14.67 2.83V5.41H13.67V2.83C13.67 2.56 13.44 2.33 13.17 2.33H10.5V1.33H13.17ZM5.5 2.33H2.83C2.56 2.33 2.33 2.56 2.33 2.83V5.41H1.33V2.83C1.33 2 2 1.33 2.83 1.33H5.5V2.33Z" fill="currentColor" />
    </svg>
  )
}

function ExitFullscreenIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M9 2.5V6C9 6.27 9.11 6.52 9.29 6.71C9.48 6.89 9.73 7 10 7H13.5" stroke="currentColor" />
      <path d="M7 13.5V10C7 9.73 6.89 9.48 6.71 9.29C6.52 9.11 6.27 9 6 9H2.5" stroke="currentColor" />
    </svg>
  )
}

function PanelIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" stroke="currentColor" />
      <path d="M10 2.5v11" stroke="currentColor" />
    </svg>
  )
}

function CloseIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <path d="M3 3l10 10M13 3 3 13" />
    </svg>
  )
}
