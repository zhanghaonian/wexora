/**
 * 会话头右侧的自绘控件。
 *
 * 0.1.1-rc.2 的 `ConversationSessionHeader` 已经渲染标题（面包屑）、
 * `conversation.session.header.actions`（agent 预设 chip / 后台任务）与
 * `conversation.session.header.utilities`（右对齐的工具组）。这里提供两个自绘组件：
 *
 *   - `ModeChip`：`conversation.session.header.actions` 的预设 chip 兜底；
 *   - `HeaderUtilities`：`conversation.session.header.utilities` 的工具组 ——
 *     开侧边支线聊天 / 专注模式（全屏）/ 右侧面板开关。
 *
 * 标题与预设 chip 仍由框架自己的头部渲染，避免重复实现面包屑与预设选择。
 */

import { translate , useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { getFocusMode, subscribeFocusMode } from '@/features/layout/focus-mode'
import { toggleFocusMode, toggleRightSidebar } from '@/features/layout/layout-controls'
import {
  getRightPanel,
  getCurrentSession,
  openBrowserTab,
  openRightPanel,
  openTerminalTab,
  subscribeRightPanel,
  toggleFullscreen,
} from '@/features/preview/right-panel-store'
import { forkIntoSideChat } from '@/features/preview/side-chat-actions'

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
 * 会话头右上角：支线聊天 / 专注模式 / 右栏开关
 *
 *   ① 开侧边支线聊天：从当前会话分叉侧边会话；
 *   ② 专注模式（四角括号）→ 隐藏左右栏、对话列占满窗口（`layout/focus-mode`）；
 *   ③ 右栏开关 → `preview` 的「开始」面板。
 *
 * 激活态用 `data-active` 表示：专注模式 / 面板展开。
 *
 * 交互对齐框架：悬停出 Tooltip（bottom / 500ms），并支持
 * `Ctrl+Alt+B`（开关右栏）、`Ctrl+Alt+F`（专注模式）、
 * `Ctrl+Alt+Enter`（右栏全屏）与 `Esc`（退出专注模式）。
 * ------------------------------------------------------------------ */

/** 右栏开关快捷键（对齐框架 `sidebar.right.toggle` 的 Windows 桌面默认）。 */
const TOGGLE_PANEL_KEYS = 'Ctrl+Alt+B'
/** 专注模式快捷键。 */
const TOGGLE_FOCUS_KEYS = 'Ctrl+Alt+F'
/** 右栏全屏快捷键（对齐框架 `pane.fullscreen.toggle` 的 Windows 桌面默认）。 */
const FULLSCREEN_KEYS = 'Ctrl+Alt+Enter'

function useRightPanel(): ReturnType<typeof getRightPanel> {
  return React.useSyncExternalStore(subscribeRightPanel, getRightPanel, getRightPanel)
}

function useFocusMode(): ReturnType<typeof getFocusMode> {
  return React.useSyncExternalStore(subscribeFocusMode, getFocusMode, getFocusMode)
}

/** 全局快捷键：右栏开关 / 专注模式 / 右栏全屏 / 浏览器 / 终端 / Esc 退出专注模式。 */
export function useLayoutShortcuts(): void {
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (getFocusMode().focus) {
          event.preventDefault()
          toggleFocusMode()
        }
        return
      }
      // 指南页 advertised 的 Ctrl+T（浏览器）/ Ctrl+`（终端）：不带 Alt，
      // 所以要在上面的 Ctrl+Alt 分支之前单独判断。
      if (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
        if (event.code === 'KeyT') {
          event.preventDefault()
          openRightPanel()
          openBrowserTab()
          return
        }
        if (event.code === 'Backquote') {
          event.preventDefault()
          openRightPanel()
          openTerminalTab(getCurrentSession())
          return
        }
      }
      if (!event.ctrlKey || !event.altKey || event.metaKey) return
      if (event.code === 'KeyB') {
        event.preventDefault()
        toggleRightSidebar()
      } else if (event.code === 'KeyF') {
        event.preventDefault()
        toggleFocusMode()
      } else if (event.code === 'Enter') {
        if (!getRightPanel().open) return
        event.preventDefault()
        toggleFullscreen()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [])
}

export function HeaderUtilities(): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const state = useRightPanel()
  const focus = useFocusMode()
  const [sideBusy, setSideBusy] = React.useState(false)
  // 快捷键在 `App` 里统一挂（见 App.tsx）：这里只在有会话时渲染，挂在这里
  // 会让空白态下的 Ctrl+T / Ctrl+` 失效。

  const focusLabel = focus.focus ? translate(WEXORA_CHAT_NS, 'exitFocusMode') : translate(WEXORA_CHAT_NS, 'focusModeHideSidebars')
  const panelLabel = state.open ? translate(WEXORA_CHAT_NS, 'collapseRightPanel') : translate(WEXORA_CHAT_NS, 'expandRightPanelStart')

  return (
    <div className="wx-hdr-layout" data-wexora-layout-controls="">
      <P.Tooltip label={tUi('branchASideChatFrom')} side="bottom" delayMs={500}>
        <button
          type="button"
          className="wx-hdr-layout__btn"
          data-wexora-layout="side-chat"
          aria-label={tUi('openSideChat')}
          disabled={sideBusy}
          onClick={() => {
            const sid = getCurrentSession()
            if (sid === undefined || sideBusy) return
            setSideBusy(true)
            forkIntoSideChat(sid).catch(() => {}).finally(() => setSideBusy(false))
          }}
        >
          <P.IconNewChatOutline16 size={15} />
        </button>
      </P.Tooltip>
      <P.Tooltip label={focusLabel} side="bottom" delayMs={500}>
        <button
          type="button"
          className="wx-hdr-layout__btn"
          data-wexora-layout="focus"
          data-active={focus.focus ? 'true' : 'false'}
          aria-label={focusLabel}
          aria-pressed={focus.focus}
          aria-keyshortcuts={TOGGLE_FOCUS_KEYS}
          onClick={toggleFocusMode}
        >
          <FullscreenGlyph />
        </button>
      </P.Tooltip>
      <P.Tooltip label={panelLabel} side="bottom" delayMs={500}>
        <button
          type="button"
          className="wx-hdr-layout__btn"
          data-wexora-layout="panel"
          data-active={state.open ? 'true' : 'false'}
          aria-label={panelLabel}
          aria-pressed={state.open}
          aria-keyshortcuts={TOGGLE_PANEL_KEYS}
          onClick={toggleRightSidebar}
        >
          <PanelRightGlyph />
        </button>
      </P.Tooltip>
    </div>
  )
}

/** 右栏开关图标：左栏图标的水平镜像（分隔线落在右侧 1/3）。 */
function PanelRightGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <g transform="translate(16 0) scale(-1 1)">
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M9.67272 0.522841C10.8339 0.522841 11.76 0.522714 12.4963 0.602493C13.2453 0.683657 13.8789 0.854248 14.4264 1.25197C14.7504 1.48739 15.0355 1.77247 15.2709 2.0965C15.6686 2.64394 15.8392 3.27758 15.9204 4.02655C16.0002 4.7629 16 5.68895 16 6.85014V9.14986C16 10.3111 16.0002 11.2371 15.9204 11.9735C15.8392 12.7224 15.6686 13.3561 15.2709 13.9035C15.0355 14.2275 14.7504 14.5126 14.4264 14.748C13.8789 15.1458 13.2453 15.3163 12.4963 15.3975C11.76 15.4773 10.8339 15.4772 9.67272 15.4772H6.3273C5.16611 15.4772 4.24006 15.4773 3.50371 15.3975C2.75474 15.3163 2.1211 15.1458 1.57366 14.748C1.24963 14.5126 0.964549 14.2275 0.729131 13.9035C0.331407 13.3561 0.160817 12.7224 0.0796529 11.9735C-0.000126137 11.2371 1.25338e-09 10.3111 1.25338e-09 9.14986V6.85014C1.25329e-09 5.68895 -0.000126137 4.7629 0.0796529 4.02655C0.160817 3.27758 0.331407 2.64394 0.729131 2.0965C0.964549 1.77247 1.24963 1.48739 1.57366 1.25197C2.1211 0.854248 2.75474 0.683657 3.50371 0.602493C4.24006 0.522714 5.16611 0.522841 6.3273 0.522841H9.67272ZM5.54303 1.88715V14.1118C5.78636 14.1128 6.04709 14.1169 6.3273 14.1169H9.67272C10.8639 14.1169 11.7032 14.1164 12.3493 14.0465C12.9824 13.9779 13.3497 13.8494 13.6268 13.6482C13.8354 13.4966 14.0195 13.3125 14.1711 13.1039C14.3723 12.8268 14.5007 12.4595 14.5693 11.8264C14.6393 11.1803 14.6398 10.341 14.6398 9.14986V6.85014C14.6398 5.65896 14.6393 4.81967 14.5693 4.1736C14.5007 3.54048 14.3723 3.17318 14.1711 2.89609C14.0195 2.68747 13.8354 2.50337 13.6268 2.35179C13.3497 2.1506 12.9824 2.02212 12.3493 1.95353C11.7032 1.88358 10.8639 1.88307 9.67272 1.88307H6.3273C6.04709 1.88307 5.78636 1.8862 5.54303 1.88715ZM4.1828 1.91166C3.99125 1.9216 3.8148 1.93577 3.65076 1.95353C3.01764 2.02212 2.65034 2.1506 2.37325 2.35179C2.16463 2.50337 1.98052 2.68747 1.82895 2.89609C1.62776 3.17318 1.49928 3.54048 1.43069 4.1736C1.36074 4.81967 1.36023 5.65896 1.36023 6.85014V9.14986C1.36023 10.341 1.36074 11.1803 1.43069 11.8264C1.49928 12.4595 1.62776 12.8268 1.82895 13.1039C1.98052 13.3125 2.16463 13.4966 2.37325 13.6482C2.65034 13.8494 3.01764 13.9779 3.65076 14.0465C3.81478 14.0642 3.99127 14.0774 4.1828 14.0873V1.91166Z"
          fill="currentColor"
        />
      </g>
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