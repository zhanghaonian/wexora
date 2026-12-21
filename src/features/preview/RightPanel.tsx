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
import { FilePreview } from './FilePreview'
import {
  closeRightPanel,
  closeTab,
  getRightPanel,
  openFilesTab,
  openPreviewTab,
  setActiveTab,
  subscribeRightPanel,
  toggleFullscreen,
  type RightTab,
} from './right-panel-store'
import './right-panel.css'

interface FileEntry {
  name: string
  path: string
  isDirectory: boolean
  size: number
}

export function RightPanel(): React.JSX.Element | null {
  const state = useSyncExternalStore(subscribeRightPanel, getRightPanel, getRightPanel)
  const fullscreen = state.fullscreen
  if (!state.open) return null

  const active = state.tabs.find((tab) => tab.id === state.activeId) ?? null
  const closable = active !== null && active.kind !== 'guide'

  return (
    <div className="wxrp-panel" data-wexora-right-panel="" data-fullscreen={fullscreen || undefined}>
      <div className="wxrp-header">
        <div className="wxrp-tabStrip" role="tablist">
          {state.tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={tab.id === state.activeId}
              className="wxrp-tab"
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.kind === 'guide' && <CompassIcon />}
              <span className="wxrp-tabLabel">{tab.title}</span>
              {tab.kind !== 'guide' && (
                <span
                  className="wxrp-tabClose"
                  role="button"
                  aria-label="关闭"
                  onClick={(event) => {
                    event.stopPropagation()
                    closeTab(tab.id)
                  }}
                >
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
                    <path d="M2 2l6 6M8 2 2 8" />
                  </svg>
                </span>
              )}
            </button>
          ))}
        </div>
        <div className="wxrp-headerActions">
          <P.Tooltip label={fullscreen ? '退出全屏' : '全屏'} side="bottom" delayMs={500}>
            <button
              type="button"
              className="wxrp-iconButton"
              aria-label={fullscreen ? '退出全屏' : '全屏'}
              aria-keyshortcuts="Ctrl+Alt+Enter"
              onClick={toggleFullscreen}
            >
              {fullscreen ? <ExitFullscreenIcon /> : <FullscreenIcon />}
            </button>
          </P.Tooltip>
          <P.Tooltip label="收起" side="bottom" delayMs={500}>
            <button
              type="button"
              className="wxrp-iconButton"
              aria-label="收起"
              aria-keyshortcuts="Ctrl+Alt+B"
              onClick={closeRightPanel}
            >
              <PanelIcon />
            </button>
          </P.Tooltip>
          <P.Tooltip label={closable ? '关闭' : '关闭面板'} side="bottom" delayMs={500}>
            <button
              type="button"
              className="wxrp-iconButton"
              aria-label={closable ? '关闭' : '关闭面板'}
              onClick={closable ? () => closeTab(active.id) : closeRightPanel}
            >
              <CloseIcon />
            </button>
          </P.Tooltip>
        </div>
      </div>
      <div className="wxrp-body">
        {active === null && <GuideTab />}
        {active?.kind === 'guide' && <GuideTab />}
        {active?.kind === 'files' && <FilesTab sessionId={active.sessionId} />}
        {active?.kind === 'preview' && (
          <FilePreview path={active.path ?? ''} sessionId={active.sessionId} />
        )}
      </div>
    </div>
  )
}

/** 开始指南：指南针 + 入口胶囊（对齐框架 `GuideBody`）。 */
function GuideTab(): React.JSX.Element {
  return (
    <div className="wxrp-guide" data-wexora-guide>
      <span className="wxrp-guideHero" aria-hidden="true">
        <CompassIcon size={56} />
      </span>
      <GuideEntry
        icon={<FolderIcon />}
        title="工作区文件"
        description="浏览会话工作区的文件"
        shortcut="Ctrl + P"
        onClick={() => openFilesTab()}
      />
      <GuideEntry
        icon={<TerminalIcon />}
        title="新建终端"
        description="在会话工作区运行命令"
        shortcut="Ctrl + `"
        chevron
        onClick={() => undefined}
      />
      <GuideEntry
        icon={<GlobeIcon />}
        title="浏览器"
        description="浏览网页"
        shortcut="Ctrl + T"
        onClick={() => undefined}
      />
      <GuideEntry icon={<GridIcon />} title="更多工具" onClick={() => undefined} />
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

/** 工作区文件列表（会话工作区根）。 */
function FilesTab({ sessionId }: { sessionId?: string }): React.JSX.Element {
  const [entries, setEntries] = useState<FileEntry[] | null>(null)

  useEffect(() => {
    let alive = true
    setEntries(null)
    void callPreviewRpc<{ entries?: FileEntry[] }>('workspaceFiles.list', { sessionId, path: '.' })
      .then((value) => {
        if (alive) setEntries(value.entries ?? [])
      })
      .catch(() => {
        if (alive) setEntries([])
      })
    return () => {
      alive = false
    }
  }, [sessionId])

  if (entries === null) {
    return <div className="wxrp-filesEmpty">正在读取工作区…</div>
  }
  if (entries.length === 0) {
    return <div className="wxrp-filesEmpty">工作区还没有文件</div>
  }
  return (
    <div className="wxrp-files">
      {entries.map((entry) => (
        <button
          key={entry.path}
          type="button"
          className="wxrp-fileRow"
          title={entry.path}
          onClick={() => {
            if (!entry.isDirectory) openPreviewTab(entry.path, sessionId)
          }}
        >
          <span className="wxrp-fileIcon">
            {entry.isDirectory ? <FolderIcon /> : <FileIcon />}
          </span>
          <span className="wxrp-fileName">{entry.name}</span>
        </button>
      ))}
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
