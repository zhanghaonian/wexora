/**
 * Wexora bot 域 client 插件（`@wexora/client-bots`）。
 *
 * 职责：
 *   1. 注册文案；
 *   2. 把 `connection.rpc` 包成 `bot.*` 的宿主面（host.ts）；
 *   3. 把侧栏 Bots 区挂到框架侧栏（`regionArea` 前一个兄弟），
 *      与 `SidebarNav.tsx` 同一手法：MutationObserver + 1.5s 兜底。
 *
 * 服务依赖：`connection`（RPC）、`locale`（文案）、`sessions`（打开会话）、
 * `workspaces`（把 Home Chat 从工作区分组隐藏）。
 */

import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { BOTS_NS, en, zh, type Translate } from './locales'
import {
  botsCallFromConnectionOrOrigin,
  buildBotsHost,
  type BotsHost,
} from './host'
import { BotsSidebarSection } from './BotsSidebarSection'
import { setBotsRuntime } from './runtime'
import { ensureBotsCss } from './styles'

export interface BotsSectionInjected {
  t: Translate
  getLocale: () => string
  host: BotsHost
  /** 打开一个会话（框架 SessionRuntime）。 */
  openSession: (sessionId: string) => void
  /** 从工作区分组隐藏（Home Chat 不进正常工作区列表）。 */
  archiveSession: (sessionId: string) => Promise<void>
}

export const inject = ['connection', 'locale', 'sessions', 'workspaces'] as const

const hostCache = new WeakMap<ClientContext, BotsHost>()

function buildHost(ctx: ClientContext): BotsHost {
  const cached = hostCache.get(ctx)
  if (cached !== undefined) return cached
  const host = buildBotsHost(botsCallFromConnectionOrOrigin(ctx.get('connection')))
  hostCache.set(ctx, host)
  return host
}

export function botsInjected(ctx: ClientContext): BotsSectionInjected {
  const sessions = ctx.get('sessions') as { open?: (id: string) => void } | undefined
  const workspaces = ctx.get('workspaces') as
    | { archiveSession?: (id: string) => Promise<void> }
    | undefined
  return {
    t: ctx.locale.bind(BOTS_NS),
    getLocale: () => ctx.locale.getSnapshot().active,
    host: buildHost(ctx),
    openSession: (sessionId) => sessions?.open?.(sessionId),
    archiveSession: async (sessionId) => {
      try {
        await workspaces?.archiveSession?.(sessionId)
      } catch {
        /* 归档失败不阻断打开会话 */
      }
    },
  }
}

const SIDEBAR_CLASS = 'wexora-bots-sidebar'

/**
 * 侧栏 Bots 区：插在 `regionArea`（工作区列表）之前，与导航同一位置。
 * 框架重渲染可能丢掉外来节点，MutationObserver + 1.5s 轮询兜底重插。
 */
function mountSidebar(injected: BotsSectionInjected): () => void {
  if (typeof document === 'undefined') return () => undefined
  // 域样式只注入一次（侧栏 / 页面 / 右栏共用同一份 bots.css）。
  ensureBotsCss()

  let container: HTMLDivElement | null = null
  let root: Root | null = null
  let disposed = false
  let rafId: number | null = null
  const ensure = (): void => {
    if (disposed) return
    const region = document.querySelector('[class*="regionArea"]')
    const parent = region?.parentElement
    if (region === null || !parent) return
    if (container === null || !container.isConnected) {
      if (root !== null) {
        try {
          root.unmount()
        } catch {
          /* 已卸载 */
        }
        root = null
      }
      container?.remove()
      container = document.createElement('div')
      container.className = SIDEBAR_CLASS
      container.setAttribute('data-wexora', '')
      parent.insertBefore(container, region)
      root = createRoot(container)
      root.render(
        React.createElement(BotsSidebarSection, {
          t: injected.t,
          getLocale: injected.getLocale,
          host: injected.host,
          openSession: injected.openSession,
          archiveSession: injected.archiveSession,
        }),
      )
    }
    const rootEl = document.querySelector(`[class*="sidebar"]:not(.${SIDEBAR_CLASS}):not(.wexora-sidebar-nav)`)
    const collapsed =
      document.querySelector('[data-sidebar-collapsed]') !== null ||
      Boolean(rootEl?.querySelector('[class*="collapsed"]') ?? rootEl?.className.toString().includes('collapsed'))
    container.setAttribute('data-collapsed', collapsed ? '1' : '0')
    for (const extra of Array.from(document.querySelectorAll(`.${SIDEBAR_CLASS}`))) {
      if (extra !== container) extra.remove()
    }
  }
  ensure()
  const observer = new MutationObserver(() => {
    if (disposed || rafId !== null) return
    rafId = requestAnimationFrame(() => {
      rafId = null
      if (disposed) return
      ensure()
    })
  })
  observer.observe(document.body, { childList: true, subtree: true })
  return () => {
    disposed = true
    if (rafId !== null) cancelAnimationFrame(rafId)
    rafId = null
    observer.disconnect()
    root?.unmount()
    root = null
    container?.remove()
    container = null
  }
}

export function apply(ctx: ClientContext): void {
  const injected = botsInjected(ctx)
  setBotsRuntime(injected)
  // 页面 / 右栏可能在侧栏挂载前先渲染，这里先保证样式就位。
  ensureBotsCss()
  ctx.effect(() => ctx.locale.register(BOTS_NS, 'zh', zh), 'wexora-bots: zh dictionary')
  ctx.effect(() => ctx.locale.register(BOTS_NS, 'en', en), 'wexora-bots: en dictionary')
  ctx.effect(() => mountSidebar(injected), 'wexora-bots: sidebar')
  // 调试 / 顶部菜单用。
  ;(window as unknown as { __wexoraBots?: unknown }).__wexoraBots = {
    host: buildHost(ctx),
    injected,
  }
}
