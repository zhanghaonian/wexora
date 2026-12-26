/**
 * 输入框上方下拉菜单的方向修正。
 *
 * 框架的 Workspace / 模型 / 访问模式菜单默认向下展开；这些触发器都在
 * composer 卡片附近，向下展开会盖住输入框。这里监听 `[role="menu"]` 的出现，
 * 对位于 composer 区域的触发器把菜单翻到触发器上方。
 *
 * 只处理 `aria-haspopup="menu"` 且 `aria-expanded="true"` 的按钮，避免把
 * 模板库 header 之类的普通展开按钮也算进去。
 */

import type { Context } from '@deepseek-ai/cordis'

function flipMenu(menu: Element): void {
  // 自研模型菜单走 Portal + fixed 定位，已自行按视口计算展开方向，
  // 绝不能强写 inline top（否则与其 bottom 同时生效，高度被压成 0）。
  if (menu.classList.contains('wx-modelsel-menu') || menu.closest('.wx-modelsel') !== null) return
  if (menu.hasAttribute('data-wx-up')) return
  const card = document.querySelector('[data-composer-card]')
  if (card === null) return
  const cardRect = card.getBoundingClientRect()
  const triggers = [...document.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"][aria-expanded="true"]')]
  // 触发器在 composer 卡片内，或紧贴卡片上方（hero 态的工作区选择器）。
  const trigger = triggers.find((button) => {
    const rect = button.getBoundingClientRect()
    return rect.bottom >= cardRect.top - 48
  })
  if (trigger === undefined) return
  const menuRect = menu.getBoundingClientRect()
  const triggerRect = trigger.getBoundingClientRect()
  const top = triggerRect.top - menuRect.height - 4
  if (top < 8) return
  const style = menu.getAttribute('style') ?? ''
  menu.setAttribute('style', `${style};top:${Math.round(top)}px;`)
  menu.setAttribute('data-wx-up', 'true')
}

export function apply(_ctx: Context): void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
  const observer = new MutationObserver(() => {
    // 菜单的 inline top/left 是 Menu 组件在挂载后测量的，等一帧再翻。
    requestAnimationFrame(() => {
      for (const menu of document.querySelectorAll('[role="menu"]')) flipMenu(menu)
    })
  })
  observer.observe(document.body, { childList: true, subtree: true })
}
