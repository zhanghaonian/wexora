/**
 * 页面插件：把 `PageHost` 挂到框架布局的 `shell.overlay` 上。
 *
 * `shell.overlay` 是 `dsh-client-ui-layout` 声明的 list 插槽，渲染在
 * `.overlayLayer`（绝对定位、盖住整个布局区）。必须在该布局之后再应用。
 *
 * 页面内容用 Wexora 自己的 `PluginsSection` / `MarketSection` /
 * `McpSkillsSection`：0.1.1-rc.2 的插件页只是设置弹框里的
 * `settings.section` 分区，其组件依赖插槽渲染器合成的标准件与注入参数，
 * 没法在弹框外独立渲染。
 */

import type { ComponentType } from 'react'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { PageHost } from './PageHost'
import { pluginsInjected, marketInjected } from '@/features/plugins/injected'
import { mcpSkillsInjected } from '@/features/mcp-skills/client'
import { agentInjected } from '@/features/agent/client'
import { botsInjected } from '@/features/bots/client'
import { installWorkspaceHost } from '@/features/sidebar-nav/workspace'

export const inject = ['slots', 'locale', 'connection', 'workspaces', 'sessions'] as const

export function apply(ctx: ClientContext): void {
  // 侧栏「工作区」区头的有状态入口（重命名 / 删除 / 新建）需要框架的
  // WorkspaceRuntime 与 SessionRuntime。这里只把服务面挂到 window 上，
  // 注入的 DOM 在 `sidebar-nav/workspace-header.ts`，两者拆包后仍是同一全局。
  installWorkspaceHost(ctx)

  ctx.slots.register(
    {
      name: 'shell.overlay',
      id: 'wexora-page',
      scope: 'root',
      order: 0,
      label: '页面',
      inject: () => ({
        agent: agentInjected(ctx),
        plugins: pluginsInjected(ctx),
        market: marketInjected(ctx),
        mcpSkills: mcpSkillsInjected(ctx),
        bots: botsInjected(ctx),
      }),
    },
    PageHost as unknown as ComponentType,
  )
}
