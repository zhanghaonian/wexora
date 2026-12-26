/**
 * Wexora 会话头 / 视图的 cordis 客户端插件。
 *
 * 只补 0.1.1-rc.2 相对 0.2.3 缺的三块（全部是**追加**注册，不改框架的
 * 头部组件）：
 *   1. `conversation.session.header.actions` 的模式 chip 兜底 —— Wexora host
 *      不回报会话的 `agentPreset`，框架自带的 AgentPresetLabel 因此不渲染；
 *      这里在缺失时读名册默认预设，按框架的 chip 形态显示（如「默认助手」）。
 *   2. `conversation.session.header.utilities` 的「布局控制组」—— 支线聊天 /
 *      专注模式（全屏）/ 右侧面板开关。
 *
 * 不再注册额外的 `conversation.view`（只保留框架默认对话视图，头部不渲染
 * 「对话 / Agent Bridge」切换行）；标题、面包屑、预设 label 仍由框架负责。
 */

import type { Context } from '@deepseek-ai/cordis'
import { HeaderUtilities, ModeChip , AgentPresetApi } from './chrome-components'
import type { ConversationLayoutService } from './header-types'
import { setLocaleBridge, setOpenSessionBridge, setResyncSessionBridge, setRpcBridge, setThemeBridge } from './rpc-bridge'
import { SystemSection } from './system-section'
import { translate } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import { AppearanceSection } from './appearance-section'

/** cordis 服务依赖（服务名，不是包名）。 */
export const inject = ['slots', 'layout', 'connection', 'locale', 'sessions'] as const

export function apply(ctx: Context): void {
  const layout = ctx.get('layout') as ConversationLayoutService | undefined
  const connection = ctx.get('connection') as { api?: AgentPresetApi } | undefined
  const t = ctx.locale.bind('settings.agentPreset')

  // P3-2 / P3-3 / P3-6 / P3-14：把 RPC 出口交给命令面板等「不在 slot 树里」
  // 的组件。渲染进程不能直接 fetch 后端（不同端口 + 无 CORS）。
  const rpc = (connection as { rpc?: { call: (channel: string, endpoint: string, payload: unknown) => Promise<unknown> } } | undefined)?.rpc
  if (rpc !== undefined) {
    setRpcBridge((endpoint, payload) => rpc.call('/api', endpoint, payload))
  }
  const sessions = ctx.get('sessions') as
    | {
        open?: (id: string) => void
        binding?: (id: string) => { session?: { resync?: () => Promise<void> } } | undefined
      }
    | undefined
  if (sessions?.open !== undefined) setOpenSessionBridge((id) => sessions.open?.(id))
  setResyncSessionBridge(async (id) => {
    await sessions?.binding?.(id)?.session?.resync?.()
  })
  // 明 / 暗 / 跟随系统交给官方 theme 运行时（懒取，避免强制 cordis 依赖顺序）。
  setThemeBridge((mode) => {
    const theme = ctx.get('theme') as { setTheme?: (id: string) => void } | undefined
    theme?.setTheme?.(mode)
  })
  // P5-6：语言运行时切换（框架的 locale 服务支持，不必整页刷新）。
  const locale = ctx.locale as unknown as { setLocale?: (id: string) => void } | undefined
  if (locale?.setLocale !== undefined) {
    setLocaleBridge((id) => {
      locale.setLocale?.(id)
      document.documentElement.lang = id
    })
  }

  // blank 态的 40px 头部行由 CSS 兜底（见 wexora-tune.css），里面要放一组
  // 「布局控制」corner。SidebarNav 的 DOM 注入通过这个全局句柄拿到
  // `layout.toggleSidebar`，避免把框架服务面硬塞进 DOM 层。
  if (layout !== undefined) window.__wexoraLayout = layout

  ctx.slots.inject('conversation.session.header.actions', () =>
    ctx.slots.register(
      {
        name: 'conversation.session.header.actions',
        id: 'wexora-mode-chip',
        order: -20,
        inject: () => ({ api: connection?.api, t }),
      },
      ModeChip as never,
    ),
  )

  // 右上角「布局控制组」：左栏开关 / 专注模式 / 右侧面板开关（始终三钮成组）。
  ctx.slots.inject('conversation.session.header.utilities', () =>
    ctx.slots.register(
      {
        name: 'conversation.session.header.utilities',
        id: 'wexora-panel-controls',
        order: 10,
      },
      HeaderUtilities as never,
    ),
  )

  // 密度 / 字号 / 代码字体并入官方「通用设置」的 settings.general.item（排在官方外观行 order 10 之后）。
  ctx.slots.inject('settings.general.item', () =>
    ctx.slots.register(
      {
        name: 'settings.general.item',
        id: 'wexora-appearance',
        order: 15,
      },
      AppearanceSection as never,
    ),
  )

  // P3-8 / P3-10：设置面板「系统」分区（通知 + 开机自启 + 版本更新）。
  // 外观分区已并入框架「通用设置」，不再单独占一个 tab。
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'system',
        order: 6,
        label: () => translate(WEXORA_CHAT_NS, 'system'),
      },
      SystemSection as never,
    ),
  )
}