/**
 * bot 域样式注入：`bots.css` 只在这里注入一次。
 *
 * 用 Vite 的 `?inline` 把 CSS 取成字符串，避免每个面板各自 `<style>`：
 * 规则只出现一份，级联顺序固定，暗色 / 响应式只维护一处。
 * 幂等：重复调用（HMR / 多个入口）不会重复插节点。
 */

import botsCss from './bots.css?inline'

const STYLE_ID = 'wexora-bots-style'

export function ensureBotsCss(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.setAttribute('data-wexora-bots', '')
  style.textContent = botsCss
  ;(document.head || document.documentElement).appendChild(style)
}
