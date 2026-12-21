/**
 * Wexora 会话头 / 视图的 cordis 客户端插件。
 *
 * 只补 0.1.1-rc.2 相对 0.2.3 缺的三块（全部是**追加**注册，不改框架的
 * 头部组件）：
 *   1. `conversation.session.header.actions` 的模式 chip 兜底 —— Wexora host
 *      不回报会话的 `agentPreset`，框架自带的 AgentPresetLabel 因此不渲染；
 *      这里在缺失时读名册默认预设，按框架的 chip 形态显示（如「默认助手」）。
 *   2. `conversation.session.header.utilities` 的「右侧面板控制组」—— 对齐
 *      0.2.3 `sidebar-right` 的 ExpandButton（面板收起时只留一个展开钮）
 *      与 PanelChrome（面板展开时的全屏 / 收起 / 关闭），控制 `preview` 的
 *      「开始」面板。
 *   3. `conversation.view` 的 `agent-bridge` —— 让头部出现「对话 / Agent Bridge」
 *      tabs（0.1.1 只在 View 多于一个时渲染 tabs 行）。
 *
 * 标题、面包屑、预设 label 与 View 切换仍由框架自己负责。
 */

import type { Context } from '@deepseek-ai/cordis'
import { AgentBridgeView, HeaderUtilities, ModeChip } from './chrome-components'
import type { AgentPresetApi } from './chrome-components'
import type { ConversationLayoutService } from './header-types'

/** cordis 服务依赖（服务名，不是包名）。 */
export const inject = ['slots', 'layout', 'connection', 'locale'] as const

export function apply(ctx: Context): void {
  const layout = ctx.get('layout') as ConversationLayoutService | undefined
  const connection = ctx.get('connection') as { api?: AgentPresetApi } | undefined
  const t = ctx.locale.bind('settings.agentPreset')

  // blank 态的 40px 头部行由 CSS 兜底（见 wexora-tune.css），里面要放一个
  // 「展开侧栏」corner。SidebarNav 的 DOM 注入通过这个全局句柄拿到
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

  // 右上角「右侧面板（开始）控制组」：收起态一个展开钮，展开态全屏 / 收起 / 关闭。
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

  ctx.slots.inject('conversation.view', () =>
    ctx.slots.register(
      {
        name: 'conversation.view',
        id: 'agent-bridge',
        order: 10,
        label: () => 'Agent Bridge',
      },
      AgentBridgeView as never,
    ),
  )
}