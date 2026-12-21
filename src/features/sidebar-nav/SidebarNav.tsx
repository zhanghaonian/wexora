/**
 * 侧栏「插件 / 插件市场 / MCP 与技能」入口。
 *
 * 0.2.3 的侧栏有 `sidebar.panellist` 插槽来放这组导航；本机锁定的
 * 0.1.1-rc.2 侧栏只有 brand / newSession / regionArea(工作区) / footArea，
 * 没有 nav 位。这里按框架的形态，把三个入口作为真实的 flex 子节点插到
 * `regionArea`（工作区）之前 —— 因为是流内节点，会自动把工作区往下挤，
 * 不需要额外改框架的布局。
 *
 * 视觉对齐框架侧栏导航：行高 34、圆角 12、图标 16、14/22；未选中
 * label-secondary，选中走 `--wx-sidebar-nav-item-active`。
 *
 * 框架的 React 重渲染可能丢掉外来节点，所以用 MutationObserver 兜底重插，
 * 与 `shell/src/brand.ts` 的品牌注入同一手法。侧栏折叠时整组隐藏。
 *
 * 工作区标题行的目录浏览对话框在 `workspace-header.ts`（由工作区插件经
 * directoryFlow slot 调用，不再由本文件注入区头按钮）。
 */

import React, { useEffect } from 'react'
import { getPage, openPage, closePage, type PageId } from '@/features/pages/store'
import { disposeWorkspaceHeader } from './workspace-header'

const NAV_CLASS = 'wexora-sidebar-nav'

const ICON_PANEL =
  '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M5.5 2.5v11"/></svg>'

const ICONS: Record<'agent' | 'plugin' | 'market' | 'mcp', string> = {
  // 智能体：星形 + 底边（与页面标题图标同一图形）。
  agent:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.8 9.3 5l3.2.8-2.3 2.2.5 3.2L8 9.6 5.3 11.2l.5-3.2L3.5 5.8 6.7 5 8 1.8Z"/><path d="M3.5 13.5h9"/></svg>',
  plugin:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="1.5" width="5" height="5" rx="1.5"/><rect x="9.5" y="1.5" width="5" height="5" rx="1.5"/><rect x="1.5" y="9.5" width="5" height="5" rx="1.5"/><rect x="9.5" y="9.5" width="5" height="5" rx="1.5"/></svg>',
  market:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 5.5h12l-1 8.5H3L2 5.5Z"/><path d="M5.5 5.5a2.5 2.5 0 0 1 5 0"/></svg>',
  // 与 Agent Desktop 的 MCP 与技能入口同一图形（烧瓶）。
  mcp:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2v2.5M10 2v2.5M4.5 4.5h7v2.7a3.5 3.5 0 0 1-7 0V4.5Z"/><path d="M8 10.7V14"/></svg>',
}

const ITEMS: Array<{ label: string; icon: 'agent' | 'plugin' | 'market' | 'mcp'; page: PageId }> = [
  { label: '智能体', icon: 'agent', page: 'agent' },
  { label: '插件', icon: 'plugin', page: 'plugins' },
  { label: '插件市场', icon: 'market', page: 'plugins-market' },
  { label: 'MCP 与技能', icon: 'mcp', page: 'mcp-skills' },
]

export function SidebarNav(): React.JSX.Element | null {
  useEffect(() => {
    const cssId = 'wexora-sidebar-nav-style'
    if (document.getElementById(cssId) === null) {
      const style = document.createElement('style')
      style.id = cssId
      style.textContent = `
.${NAV_CLASS}{box-sizing:border-box;flex:none;display:flex;flex-direction:column;gap:2px;
  padding:0 8px 6px;margin:0 0 6px;}
.${NAV_CLASS}[data-collapsed="1"]{display:none;}
.${NAV_CLASS} button{box-sizing:border-box;display:flex;align-items:center;gap:8px;
  width:100%;height:34px;padding:0 10px;border:none;border-radius:12px;background:transparent;
  color:var(--wx-label-secondary);font:14px/22px -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  text-align:left;cursor:default;}
.${NAV_CLASS} button:hover{background:var(--wx-sidebar-nav-item-hover,var(--wx-interactive-bg-hover));
  color:var(--wx-label-primary);}
.${NAV_CLASS} button[data-active="1"]{background:var(--wx-sidebar-nav-item-active,var(--wx-interactive-bg-hover));
  color:var(--wx-label-primary);}
.${NAV_CLASS} button svg{flex:none;}
.wexora-blank-corner{position:absolute;right:16px;top:50%;transform:translateY(-50%);
  width:28px;height:28px;padding:0;border:none;border-radius:50%;background:transparent;
  color:var(--wx-label-secondary);display:inline-flex;align-items:center;justify-content:center;
  cursor:default;flex:none;}
.wexora-blank-corner:hover{background:var(--wx-interactive-bg-hover);color:var(--wx-label-primary);}
`
      ;(document.head || document.documentElement).appendChild(style)
    }

    const build = (): HTMLDivElement => {
      const nav = document.createElement('div')
      nav.className = NAV_CLASS
      nav.setAttribute('data-wexora', '')
      const current = getPage()
      for (const item of ITEMS) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.setAttribute('aria-label', item.label)
        btn.setAttribute('data-page', item.page)
        btn.innerHTML = `${ICONS[item.icon]}<span>${item.label}</span>`
        if (current === item.page) btn.setAttribute('data-active', '1')
        // 再点一次当前入口 = 回到对话（框架的导航形态，没有单独的返回按钮）。
        btn.addEventListener('click', () => {
          if (getPage() === item.page) closePage()
          else openPage(item.page)
        })
        nav.appendChild(btn)
      }
      return nav
    }

    let nav: HTMLDivElement | null = null
    const BLANK_CORNER_CLASS = 'wexora-blank-corner'
    /**
     * blank 态的 40px 头部行（见 wexora-tune.css 的 headerHidden 兜底）右侧补一个
     * 「展开侧栏」corner，对齐 0.2.3 的 headerCorner。框架的 React 重渲染
     * 可能丢掉外来节点，所以每次都 ensure。
     */
    const ensureBlankCorner = (): void => {
      const header = document.querySelector('[class*="headerHidden"]')
      if (!(header instanceof HTMLElement)) return
      if (header.querySelector(`.${BLANK_CORNER_CLASS}`) !== null) return
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = BLANK_CORNER_CLASS
      btn.setAttribute('data-wexora', '')
      btn.setAttribute('aria-label', '展开侧栏')
      btn.title = '展开侧栏'
      btn.innerHTML = ICON_PANEL
      btn.addEventListener('click', () => window.__wexoraLayout?.toggleSidebar())
      header.appendChild(btn)
    }
    const ensure = (): void => {
      ensureBlankCorner()
      const region = document.querySelector('[class*="regionArea"]')
      const parent = region?.parentElement
      if (region === null || !parent) return
      if (nav === null || !nav.isConnected) {
        nav = build()
        parent.insertBefore(nav, region)
      } else {
        // 已插入的导航同步当前页高亮（页面可能由顶部菜单 / 命令切换）。
        const current = getPage()
        for (const btn of Array.from(nav.querySelectorAll('button'))) {
          if (btn.getAttribute('data-page') === current) btn.setAttribute('data-active', '1')
          else btn.removeAttribute('data-active')
        }
      }
      // 侧栏折叠（rail）时隐藏。优先用框架布局写在 frame 上的语义属性
      // （`data-sidebar-collapsed`）；旧版 / 缺失时再退回 class 启发式，
      // 且排除本注入节点自身（`wexora-sidebar-nav` 也含 "sidebar" 子串，
      // 否则会命中自己而永远判成未折叠）。
      const root = document.querySelector(`[class*="sidebar"]:not(.${NAV_CLASS})`)
      const collapsed =
        document.querySelector('[data-sidebar-collapsed]') !== null ||
        Boolean(root?.querySelector('[class*="collapsed"]') ?? root?.className.toString().includes('collapsed'))
      nav.setAttribute('data-collapsed', collapsed ? '1' : '0')

    }

    ensure()
    let queued = false
    const observer = new MutationObserver(() => {
      if (queued) return
      queued = true
      requestAnimationFrame(() => {
        queued = false
        ensure()
      })
    })
    observer.observe(document.body, { childList: true, subtree: true })
    const timer = window.setInterval(ensure, 1500)
    // 点「新建会话」回到对话（插件页不挡着新会话）。捕获阶段先于框架自己的处理没有关系，
    // 这里只是把页面状态关掉，不影响框架建会话。
    const onCaptureClick = (event: MouseEvent): void => {
      const target = event.target as HTMLElement | null
      const btn = target?.closest?.('button')
      if (btn === null || btn === undefined) return
      const label = btn.getAttribute('aria-label') ?? ''
      if (label === '新建会话' || (btn.textContent ?? '').trim() === '新建会话') closePage()
    }
    document.addEventListener('click', onCaptureClick, true)
    return () => {
      document.removeEventListener('click', onCaptureClick, true)
      observer.disconnect()
      window.clearInterval(timer)
      nav?.remove()
      for (const node of Array.from(document.querySelectorAll(`.${BLANK_CORNER_CLASS}`))) node.remove()
      disposeWorkspaceHeader()
    }
  }, [])

  return null
}
