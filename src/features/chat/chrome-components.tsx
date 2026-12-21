/**
 * 会话头右侧的自绘控件。
 *
 * 0.1.1-rc.2 的 `ConversationSessionHeader` 已经渲染标题（面包屑）、
 * `conversation.session.header.actions`（agent 预设 chip / 后台任务）与
 * `conversation.session.header.utilities`（右对齐的工具组），并在 View 多于
 * 一个时渲染 tabs。这里提供三个自绘组件：
 *
 *   - `AgentBridgeView`：`conversation.view` 的 Agent Bridge 占位视图；
 *   - `ModeChip`：`conversation.session.header.actions` 的预设 chip 兜底；
 *   - `HeaderUtilities`：`conversation.session.header.utilities` 的「右侧面板
 *     控制组」—— 对齐 0.2.3 `sidebar-right` 的 `ExpandButton`（面板收起时
 *     只留一个展开钮）与 `PanelChrome`（面板展开时的全屏 / 收起 / 关闭）。
 *
 * 标题、预设 chip 与 tabs 仍由框架自己的头部渲染，避免重复实现面包屑与预设
 * 选择，也保留后台任务入口。
 */

import React from 'react'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import {
  closeRightPanel,
  closeTab,
  getRightPanel,
  openRightPanel,
  subscribeRightPanel,
  toggleFullscreen,
  toggleRightPanel,
} from '@/features/preview/right-panel-store'

/**
 * Agent Bridge 视图占位。Wexora 没有该 view 的数据源，这里只渲染一个说明卡，
 * 让 tabs 行可切换、可验证；真正的 Bridge 内容由后续接入。
 */
export function AgentBridgeView(): React.JSX.Element {
  return (
    <div className="wx-agent-bridge" data-agent-bridge-view="">
      <div className="wx-agent-bridge__card">
        <div className="wx-agent-bridge__title">Agent Bridge</div>
        <div className="wx-agent-bridge__desc">该视图尚未接入数据源，暂时仅作占位。</div>
      </div>
    </div>
  )
}

/** agent-preset 名册行（与 ui-agent-preset 的 presetOptions 同形）。 */
interface AgentPresetOption {
  id: string
  trust?: string
  name?: string
  description?: string
  isDefault?: boolean
}

/** `connection.api.agentPresets` 的最小读取面。 */
export interface AgentPresetApi {
  agentPresets?: { list(input: Record<string, never>): Promise<unknown> }
}

/** 内置预设的本地化键（与 ui-agent-preset 的 BUILT_IN_PRESET_KEYS 一致）。 */
const BUILT_IN_PRESET_KEYS: Record<string, { name: string; description: string }> = {
  standard: { name: 'presetStandardName', description: 'presetStandardDescription' },
  code: { name: 'presetCodeName', description: 'presetCodeDescription' },
  minimal: { name: 'presetMinimalName', description: 'presetMinimalDescription' },
  cordis: { name: 'presetCordisName', description: 'presetCordisDescription' },
}

function presetDisplayName(option: AgentPresetOption, t: (key: string) => string): string {
  const builtIn = option.trust === 'system' ? BUILT_IN_PRESET_KEYS[option.id] : undefined
  if (builtIn !== undefined) return t(builtIn.name)
  return option.name ?? option.id
}

export interface ModeChipProps {
  sessionId?: string
  api?: AgentPresetApi
  t: (key: string) => string
  useSessions: (selector: (state: {
    byId: Record<string, { agentPreset?: string } | undefined>
  }) => unknown) => unknown
}

/**
 * 会话头模式 chip。
 *
 * 0.1.1 的 `AgentPresetLabel` 只在会话记录了 `agentPreset` 时渲染；Wexora
 * 的 host 目前不回报该字段，于是头部没有 chip。这里在「会话未记录 preset」时
 * 兜底读名册的默认预设（`isDefault` / 第一项），按框架的 chip 形态显示
 * （例如 Wexora 的「默认助手」）；会话已记录 preset 时本组件不渲染，交给
 * 框架自己的 label，避免出现两个 chip。
 */
export function ModeChip({ sessionId, api, t, useSessions }: ModeChipProps): React.JSX.Element | null {
  const recorded = useSessions((state) => sessionId === undefined ? undefined : state.byId[sessionId]?.agentPreset)
  const [fallback, setFallback] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (recorded !== undefined) return
    const agentPresets = api?.agentPresets
    if (agentPresets === undefined) return
    let alive = true
    void Promise.resolve()
      .then(() => agentPresets.list({}))
      .then((response) => {
        if (!alive) return
        const value = (response as { result?: { ok?: boolean; value?: { presets?: AgentPresetOption[] } } })?.result
        if (value?.ok !== true) return
        const presets = value.value?.presets ?? []
        const preferred = presets.find((option) => option.isDefault) ?? presets[0]
        if (preferred !== undefined) setFallback(presetDisplayName(preferred, t))
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [api, recorded, t])

  if (recorded !== undefined || fallback === null) return null
  return (
    <span className="wx-mode-chip" data-conversation-mode-chip title={fallback}>
      <P.IconAgentPresetOutline16 size={14} />
      <span>{fallback}</span>
    </span>
  )
}

/* ------------------------------------------------------------------ *
 * 会话头右上角：右侧面板（「开始」）控制组
 *
 * 对齐 0.2.3 `sidebar-right`：
 *   - 面板收起时只留一个「展开」钮（ExpandButton，左栏面板图标的镜像）；
 *   - 面板展开时给出「全屏 / 收起 / 关闭」三钮（PanelChrome + 关闭）。
 * 面板本体（`preview/RightPanel.tsx`）头部也有同样三钮，两处共用
 * `right-panel-store` 的同一份状态。
 *
 * 交互对齐框架：悬停出 Tooltip（bottom / 500ms），并支持
 * `Ctrl+Alt+B`（开关面板）与 `Ctrl+Alt+Enter`（全屏）两个快捷键。
 * ------------------------------------------------------------------ */

/** 面板开关快捷键（对齐框架 `sidebar.right.toggle` 的 Windows 桌面默认）。 */
const TOGGLE_KEYS = 'Ctrl+Alt+B'
/** 全屏切换快捷键（对齐框架 `pane.fullscreen.toggle` 的 Windows 桌面默认）。 */
const FULLSCREEN_KEYS = 'Ctrl+Alt+Enter'

function useRightPanel(): ReturnType<typeof getRightPanel> {
  return React.useSyncExternalStore(subscribeRightPanel, getRightPanel, getRightPanel)
}

/** 全局快捷键：Ctrl+Alt+B 开关面板、Ctrl+Alt+Enter 切全屏（对齐框架）。 */
function usePanelShortcuts(): void {
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.ctrlKey || !event.altKey || event.metaKey) return
      if (event.code === 'KeyB') {
        event.preventDefault()
        toggleRightPanel()
      } else if (event.code === 'Enter') {
        event.preventDefault()
        toggleFullscreen()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [])
}

export function HeaderUtilities(): React.JSX.Element {
  const state = useRightPanel()
  usePanelShortcuts()

  // 收起态：只留一个展开钮（框架 ExpandButton 的形态）。
  if (!state.open) {
    return (
      <P.Tooltip label="展开右侧面板" side="bottom" delayMs={500}>
        <button
          type="button"
          className="wx-hdr-panel"
          data-wexora-panel-expand=""
          aria-label="展开右侧面板"
          aria-keyshortcuts={TOGGLE_KEYS}
          onClick={openRightPanel}
        >
          <PanelGlyph />
        </button>
      </P.Tooltip>
    )
  }

  const active = state.tabs.find((tab) => tab.id === state.activeId) ?? null
  const modeLabel = state.fullscreen ? '退出全屏' : '全屏'
  const closable = active !== null && active.kind !== 'guide'

  return (
    <div className="wx-hdr-panel-group" data-wexora-panel-controls="">
      <P.Tooltip label={modeLabel} side="bottom" delayMs={500}>
        <button
          type="button"
          className="wx-hdr-panel__btn"
          aria-label={modeLabel}
          aria-keyshortcuts={FULLSCREEN_KEYS}
          onClick={toggleFullscreen}
        >
          {state.fullscreen ? <ExitFullscreenGlyph /> : <FullscreenGlyph />}
        </button>
      </P.Tooltip>
      <P.Tooltip label="收起" side="bottom" delayMs={500}>
        <button
          type="button"
          className="wx-hdr-panel__btn"
          aria-label="收起"
          aria-keyshortcuts={TOGGLE_KEYS}
          onClick={closeRightPanel}
        >
          <PanelGlyph />
        </button>
      </P.Tooltip>
      <P.Tooltip label={closable ? '关闭' : '关闭面板'} side="bottom" delayMs={500}>
        <button
          type="button"
          className="wx-hdr-panel__btn"
          aria-label={closable ? '关闭' : '关闭面板'}
          onClick={() => {
            if (closable) closeTab(active.id)
            else closeRightPanel()
          }}
        >
          <CloseGlyph />
        </button>
      </P.Tooltip>
    </div>
  )
}

/** 面板图标（左栏面板图标的镜像：分隔线在右侧，对齐框架 ExpandButton）。 */
function PanelGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" stroke="currentColor" />
      <path d="M10 2.5v11" stroke="currentColor" />
    </svg>
  )
}

function FullscreenGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M2.33 10.41V13.17C2.33 13.44 2.56 13.67 2.83 13.67H5.5V14.67H2.83C2 14.67 1.33 14 1.33 13.17V10.41H2.33ZM14.67 13.17C14.67 14 14 14.67 13.17 14.67H10.5V13.67H13.17C13.44 13.67 13.67 13.44 13.67 13.17V10.41H14.67V13.17ZM13.17 1.33C14 1.33 14.67 2 14.67 2.83V5.41H13.67V2.83C13.67 2.56 13.44 2.33 13.17 2.33H10.5V1.33H13.17ZM5.5 2.33H2.83C2.56 2.33 2.33 2.56 2.33 2.83V5.41H1.33V2.83C1.33 2 2 1.33 2.83 1.33H5.5V2.33Z" fill="currentColor" />
    </svg>
  )
}

function ExitFullscreenGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M9 2.5V6C9 6.27 9.11 6.52 9.29 6.71C9.48 6.89 9.73 7 10 7H13.5" stroke="currentColor" />
      <path d="M7 13.5V10C7 9.73 6.89 9.48 6.71 9.29C6.52 9.11 6.27 9 6 9H2.5" stroke="currentColor" />
    </svg>
  )
}

function CloseGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <path d="M3 3l10 10M13 3 3 13" />
    </svg>
  )
}