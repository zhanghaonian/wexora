/**
 * 侧栏「智能体 / 机器人 / MCP 与技能」入口。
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
import { toggleFocusMode, toggleLeftSidebar, toggleRightSidebar } from '@/features/layout/layout-controls'
import { disposeWorkspaceHeader } from './workspace-header'
import { useI18nRevision, translate } from '@/features/i18n-bridge'
import { WEXORA_SIDEBAR_NS, sidebarT } from './locales'

const NAV_CLASS = 'wexora-sidebar-nav'

// 布局控制组三钮图标（对齐 dsh 0.2.3「开始」页右上角）：左栏开关 / 专注模式 / 右栏开关。
// 左 / 右栏图标直接复用框架 `IconPanelLeftOutline16` 的 path（右栏为水平镜像），
// 保证与会话头右上角那组逐像素一致；专注模式沿用框架的四角括号。
const PANEL_GLYPH_PATH =
  'M9.67272 0.522841C10.8339 0.522841 11.76 0.522714 12.4963 0.602493C13.2453 0.683657 13.8789 0.854248 14.4264 1.25197C14.7504 1.48739 15.0355 1.77247 15.2709 2.0965C15.6686 2.64394 15.8392 3.27758 15.9204 4.02655C16.0002 4.7629 16 5.68895 16 6.85014V9.14986C16 10.3111 16.0002 11.2371 15.9204 11.9735C15.8392 12.7224 15.6686 13.3561 15.2709 13.9035C15.0355 14.2275 14.7504 14.5126 14.4264 14.748C13.8789 15.1458 13.2453 15.3163 12.4963 15.3975C11.76 15.4773 10.8339 15.4772 9.67272 15.4772H6.3273C5.16611 15.4772 4.24006 15.4773 3.50371 15.3975C2.75474 15.3163 2.1211 15.1458 1.57366 14.748C1.24963 14.5126 0.964549 14.2275 0.729131 13.9035C0.331407 13.3561 0.160817 12.7224 0.0796529 11.9735C-0.000126137 11.2371 1.25338e-09 10.3111 1.25338e-09 9.14986V6.85014C1.25329e-09 5.68895 -0.000126137 4.7629 0.0796529 4.02655C0.160817 3.27758 0.331407 2.64394 0.729131 2.0965C0.964549 1.77247 1.24963 1.48739 1.57366 1.25197C2.1211 0.854248 2.75474 0.683657 3.50371 0.602493C4.24006 0.522714 5.16611 0.522841 6.3273 0.522841H9.67272ZM5.54303 1.88715V14.1118C5.78636 14.1128 6.04709 14.1169 6.3273 14.1169H9.67272C10.8639 14.1169 11.7032 14.1164 12.3493 14.0465C12.9824 13.9779 13.3497 13.8494 13.6268 13.6482C13.8354 13.4966 14.0195 13.3125 14.1711 13.1039C14.3723 12.8268 14.5007 12.4595 14.5693 11.8264C14.6393 11.1803 14.6398 10.341 14.6398 9.14986V6.85014C14.6398 5.65896 14.6393 4.81967 14.5693 4.1736C14.5007 3.54048 14.3723 3.17318 14.1711 2.89609C14.0195 2.68747 13.8354 2.50337 13.6268 2.35179C13.3497 2.1506 12.9824 2.02212 12.3493 1.95353C11.7032 1.88358 10.8639 1.88307 9.67272 1.88307H6.3273C6.04709 1.88307 5.78636 1.8862 5.54303 1.88715ZM4.1828 1.91166C3.99125 1.9216 3.8148 1.93577 3.65076 1.95353C3.01764 2.02212 2.65034 2.1506 2.37325 2.35179C2.16463 2.50337 1.98052 2.68747 1.82895 2.89609C1.62776 3.17318 1.49928 3.54048 1.43069 4.1736C1.36074 4.81967 1.36023 5.65896 1.36023 6.85014V9.14986C1.36023 10.341 1.36074 11.1803 1.43069 11.8264C1.49928 12.4595 1.62776 12.8268 1.82895 13.1039C1.98052 13.3125 2.16463 13.4966 2.37325 13.6482C2.65034 13.8494 3.01764 13.9779 3.65076 14.0465C3.81478 14.0642 3.99127 14.0774 4.1828 14.0873V1.91166Z'
const ICON_PANEL_LEFT =
  `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true"><path fill-rule="evenodd" clip-rule="evenodd" d="${PANEL_GLYPH_PATH}" fill="currentColor"/></svg>`
const ICON_PANEL_RIGHT =
  `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true"><g transform="translate(16 0) scale(-1 1)"><path fill-rule="evenodd" clip-rule="evenodd" d="${PANEL_GLYPH_PATH}" fill="currentColor"/></g></svg>`
const ICON_FOCUS =
  '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true"><path d="M2.33 10.41V13.17C2.33 13.44 2.56 13.67 2.83 13.67H5.5V14.67H2.83C2 14.67 1.33 14 1.33 13.17V10.41H2.33ZM14.67 13.17C14.67 14 14 14.67 13.17 14.67H10.5V13.67H13.17C13.44 13.67 13.67 13.44 13.67 13.17V10.41H14.67V13.17ZM13.17 1.33C14 1.33 14.67 2 14.67 2.83V5.41H13.67V2.83C13.67 2.56 13.44 2.33 13.17 2.33H10.5V1.33H13.17ZM5.5 2.33H2.83C2.56 2.33 2.33 2.56 2.33 2.83V5.41H1.33V2.83C1.33 2 2 1.33 2.83 1.33H5.5V2.33Z" fill="currentColor"/></svg>'

const ICONS: Record<'agent' | 'mcp' | 'bot', string> = {
  // 智能体：星形 + 底边（与页面标题图标同一图形）。
  agent:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.8 9.3 5l3.2.8-2.3 2.2.5 3.2L8 9.6 5.3 11.2l.5-3.2L3.5 5.8 6.7 5 8 1.8Z"/><path d="M3.5 13.5h9"/></svg>',
  // 与 Agent Desktop 的 MCP 与技能入口同一图形（烧瓶）。
  mcp:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2v2.5M10 2v2.5M4.5 4.5h7v2.7a3.5 3.5 0 0 1-7 0V4.5Z"/><path d="M8 10.7V14"/></svg>',
  // 机器人：方头 + 天线 + 双眼。
  bot:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="4.5" width="11" height="8.5" rx="2"/><path d="M8 2v2.5M5.5 8.5h.01M10.5 8.5h.01M6 11h4"/></svg>',
}

const ITEMS: Array<{ key: 'navAgent' | 'navBots' | 'navMcp'; icon: 'agent' | 'mcp' | 'bot'; page: PageId }> = [
  { key: 'navAgent', icon: 'agent', page: 'agent' },
  { key: 'navBots', icon: 'bot', page: 'bots' },
  { key: 'navMcp', icon: 'mcp', page: 'mcp-skills' },
]

export function SidebarNav(): React.JSX.Element | null {
  // 语言切换时重建 DOM 节点文案（无需任何定时器）。
  const localeRevision = useI18nRevision()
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
  text-align:left;cursor:pointer;}
.${NAV_CLASS} button:hover{background:var(--wx-sidebar-nav-item-hover,var(--wx-interactive-bg-hover));
  color:var(--wx-label-primary);}
.${NAV_CLASS} button[data-active="1"]{background:var(--wx-sidebar-nav-item-active,var(--wx-interactive-bg-hover));
  color:var(--wx-label-primary);}
.${NAV_CLASS} button svg{flex:none;}
.wexora-blank-layout{position:absolute;right:16px;top:0;height:40px;
  display:inline-flex;align-items:center;gap:2px;}
.wexora-blank-layout button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;
  width:28px;height:28px;padding:0;border:none;border-radius:var(--wx-radius-small,8px);background:transparent;
  color:var(--wx-label-secondary);cursor:pointer;flex:none;}
.wexora-blank-layout button:hover{background:var(--wx-interactive-bg-hover);color:var(--wx-label-primary);}
.wexora-blank-layout button[data-active="true"]{background:var(--dsw-alias-fill-tsp-secondary);color:var(--wx-label-primary);}
.wexora-blank-layout svg{width:15px;height:15px;}
`
      ;(document.head || document.documentElement).appendChild(style)
    }

    const build = (): HTMLDivElement => {
      const nav = document.createElement('div')
      nav.className = NAV_CLASS
      nav.setAttribute('data-wexora', '')
      const current = getPage()
      for (const item of ITEMS) {
        const label = sidebarT(item.key)
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.setAttribute('aria-label', label)
        btn.setAttribute('data-page', item.page)
        btn.innerHTML = `${ICONS[item.icon]}<span>${label}</span>`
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
    const BLANK_LAYOUT_CLASS = 'wexora-blank-layout'
    /** 右侧面板（「开始」）是否展开：读 window 上的面板 store，避免引依赖。 */
    const rightPanelOpen = (): boolean => {
      const api = window.__wexoraRightPanel as
        | { getSnapshot?: () => { open?: boolean } }
        | undefined
      return api?.getSnapshot?.().open === true
    }
    /** 同步单个钮的激活态与文案（label 同时写到 aria-label 与 title）。 */
    const syncLayoutButton = (group: HTMLElement, kind: string, active: boolean, label: string): void => {
      const btn = group.querySelector<HTMLButtonElement>(`[data-wexora-layout="${kind}"]`)
      if (btn === null) return
      btn.setAttribute('data-active', active ? 'true' : 'false')
      btn.setAttribute('aria-label', label)
      btn.title = label
    }
    /**
     * blank 态（新会话「开始」页）40px 头部行（见 wexora-tune.css）右上角补一组
     * 「布局控制」三钮 —— 对齐 dsh 0.2.3「开始」页右上角：左栏开关 / 专注模式
     * （全屏）/ 右侧面板开关。框架的 React 重渲染可能丢掉外来节点，所以每次
     * ensure 都重建；激活态（左栏展开 / 专注模式 / 面板展开）每次同步。
     */
    const ensureBlankLayoutGroup = (): void => {
      const header = document.querySelector('[class*="headerHidden"]')
      if (!(header instanceof HTMLElement)) {
        for (const node of Array.from(document.querySelectorAll(`.${BLANK_LAYOUT_CLASS}`))) node.remove()
        return
      }
      let group = header.querySelector<HTMLElement>(`.${BLANK_LAYOUT_CLASS}`)
      if (group === null) {
        group = document.createElement('div')
        group.className = BLANK_LAYOUT_CLASS
        group.setAttribute('data-wexora', '')
        group.innerHTML =
          `<button type="button" data-wexora-layout="sidebar">${ICON_PANEL_LEFT}</button>` +
          `<button type="button" data-wexora-layout="focus">${ICON_FOCUS}</button>` +
          `<button type="button" data-wexora-layout="panel">${ICON_PANEL_RIGHT}</button>`
        group.addEventListener('click', (event) => {
          const btn = (event.target as HTMLElement | null)?.closest?.('button')
          const kind = btn?.getAttribute('data-wexora-layout')
          if (kind === 'sidebar') toggleLeftSidebar()
          else if (kind === 'panel') toggleRightSidebar()
          else if (kind === 'focus') toggleFocusMode()
        })
        header.appendChild(group)
      }
      const sidebarCollapsed = document.querySelector('[data-sidebar-collapsed]') !== null
      const focus = document.body.hasAttribute('data-wexora-focus')
      const panelOpen = rightPanelOpen()
      syncLayoutButton(group, 'sidebar', !sidebarCollapsed, sidebarCollapsed ? translate(WEXORA_SIDEBAR_NS, 'expandLeft') : translate(WEXORA_SIDEBAR_NS, 'collapseLeft'))
      syncLayoutButton(group, 'focus', focus, focus ? translate(WEXORA_SIDEBAR_NS, 'exitFocus') : translate(WEXORA_SIDEBAR_NS, 'focusMode'))
      syncLayoutButton(group, 'panel', panelOpen, panelOpen ? translate(WEXORA_SIDEBAR_NS, 'collapseRightPanel') : translate(WEXORA_SIDEBAR_NS, 'expandRightPanel'))
    }

    let disposed = false
    let rafId: number | null = null
    const ensure = (): void => {
      if (disposed) return
      ensureBlankLayoutGroup()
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

      // 清理历史 effect 遗留的重复导航节点，保证全局至多一个实例。
      for (const extra of Array.from(document.querySelectorAll(`.${NAV_CLASS}`))) {
        if (extra !== nav) extra.remove()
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
    // 点「新建会话」回到对话（插件页不挡着新会话）。
    // U-14 / U-15：判据改为框架 CSS module 的稳定语义类片段 newSession（语言无关），
    // 不再用中文文案匹配（切英文后原逻辑永不触发）。
    const onCaptureClick = (event: MouseEvent): void => {
      const target = event.target as HTMLElement | null
      const btn = target?.closest?.('button')
      if (btn === null || btn === undefined) return
      if (btn.matches('button[class*="newSession"]')) closePage()
    }
    document.addEventListener('click', onCaptureClick, true)
    return () => {
      disposed = true
      if (rafId !== null) cancelAnimationFrame(rafId)
      rafId = null
      document.removeEventListener('click', onCaptureClick, true)
      observer.disconnect()
      nav?.remove()
      for (const node of Array.from(document.querySelectorAll(`.${NAV_CLASS}`))) node.remove()
      for (const node of Array.from(document.querySelectorAll(`.${BLANK_LAYOUT_CLASS}`))) node.remove()
      disposeWorkspaceHeader()
    }
  }, [localeRevision])

  return null
}
