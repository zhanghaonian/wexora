/**
 * 「MCP 与技能」域的注入面与 client 插件。
 *
 * 页面本身不挂在设置弹框里 —— 按桌面版的形态，「MCP 与技能」是侧栏
 * 「插件市场」下方的入口，点击后替换右侧对话区（见 `src/features/pages/`）。
 *
 * 服务依赖：`connection`（RPC 出口）、`locale`（文案）。
 */

import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { MCPSKILLS_NS, en, zh } from './locales'
import { primeMarket } from './marketStore'
import {
  buildMcpSkillsHost,
  mcpSkillsCallFromConnectionOrOrigin,
  type McpSkillsHost,
} from './host'
import type { McpSkillsSectionInjected } from './McpSkillsSection'

const hostCache = new WeakMap<ClientContext, McpSkillsHost>()

function buildHost(ctx: ClientContext): McpSkillsHost {
  const cached = hostCache.get(ctx)
  if (cached !== undefined) return cached
  const connection = ctx.get('connection')
  const host = buildMcpSkillsHost(mcpSkillsCallFromConnectionOrOrigin(connection))
  hostCache.set(ctx, host)
  return host
}

export function mcpSkillsInjected(ctx: ClientContext): McpSkillsSectionInjected {
  return {
    t: ctx.locale.bind(MCPSKILLS_NS),
    getLocale: () => ctx.locale.getSnapshot().active,
    host: buildHost(ctx),
  }
}

export const inject = ['connection', 'locale'] as const

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(MCPSKILLS_NS, 'zh', zh), 'wexora-mcp-skills: zh dictionaries')
  ctx.effect(() => ctx.locale.register(MCPSKILLS_NS, 'en', en), 'wexora-mcp-skills: en dictionaries')
  // 启动预热：等装配完成后再拉首屏，用户点进「MCP 与技能」时直接有数据。
  const host = buildHost(ctx)
  const timer = setTimeout(() => primeMarket(host), 1200)
  ctx.effect(() => () => clearTimeout(timer), 'wexora-mcp-skills: prime market')
}
