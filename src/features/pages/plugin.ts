/**
 * 页面插件：把 `PageHost` 挂到框架布局的 `shell.overlay` 上。
 *
 * `shell.overlay` 是 `dsh-client-ui-layout` 声明的 list 插槽，渲染在
 * `.overlayLayer`（绝对定位、盖住整个布局区）。必须在该布局之后再应用。
 *
 * 页面内容用 Wexora 自己的 `AgentSection` / `McpSkillsSection` / `BotsPage`：
 * 0.1.1-rc.2 的设置页只是设置弹框里的 `settings.section` 分区，其组件依赖
 * 插槽渲染器合成的标准件与注入参数，没法在弹框外独立渲染。
 */

import type { SlotComponent } from '@deepseek-ai/dsh-client-ui-slots'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { PageHost, type PageHostProps } from './PageHost'
import { mcpSkillsInjected } from '@/features/mcp-skills/client'
import { agentInjected } from '@/features/agent/client'
import { botsInjected } from '@/features/bots/client'
import { installWorkspaceHost } from '@/features/sidebar-nav/workspace'

export const inject = ['slots', 'locale', 'connection', 'workspaces', 'sessions', 'layout'] as const

/**
 * `shell.overlay` 的 SlotMap 条目由 ui-layout 声明为 `{ kind:'list', scope:'root' }`，
 * **没有声明 inject 面**，所以框架的 register 签名不允许传 `inject`；但渲染器
 * （`ui-renderer` 的 `runInject`）对任何条目都执行 `entry.inject?.()`，Wexora 的
 * 页面宿主正是靠它拿 agent / mcpSkills / bots。这里把注册签名窄转成"我们确实
 * 要传的那几项"，其余选项（name 之外的一切）仍由调用处逐项写明 —— 比整包
 * `as never` 收窄得多。
 */
type OverlayRegistrar = (
  options: {
    name: 'shell.overlay'
    id: string
    order?: number
    label?: string
    inject: () => Record<string, unknown>
  },
  component: SlotComponent<PageHostProps>,
) => () => void

export function apply(ctx: ClientContext): void {
  // 侧栏「工作区」区头的有状态入口（重命名 / 删除 / 新建）需要框架的
  // WorkspaceRuntime 与 SessionRuntime。这里只把服务面挂到 window 上，
  // 注入的 DOM 在 `sidebar-nav/workspace-header.ts`，两者拆包后仍是同一全局。
  installWorkspaceHost(ctx)

  // 注意：register 内部读取 this.ctx，绝不能从 ctx.slots 上拆下来裸调用（会丢 this）。
  const registerOverlay = ctx.slots.register.bind(ctx.slots) as unknown as OverlayRegistrar
  // 同时通过 slots.inject 等待 ui-layout 声明 shell.overlay 后再注册，
  // 避免与布局插件并发 apply 时命中「slot 未声明」。
  ctx.slots.inject('shell.overlay', () =>
    registerOverlay(
      {
        name: 'shell.overlay',
        // `scope` 不是 register 选项：它由 SlotMap 条目声明，运行时读 spec.scope。
        id: 'wexora-page',
        order: 0,
        label: '页面',
        inject: () => ({
          agent: agentInjected(ctx),
          mcpSkills: mcpSkillsInjected(ctx),
          bots: botsInjected(ctx),
        }),
      },
      PageHost,
    ),
  )
}
