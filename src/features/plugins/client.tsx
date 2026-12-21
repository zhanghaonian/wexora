/**
 * Wexora 插件域 client 插件。
 *
 * 只注册文案（locale）。两个页面本身不挂在设置弹框里 —— 按桌面版的形态，
 * 「插件 / 插件市场」是侧栏工作区上方的两个入口，点击后替换右侧对话区
 * （见 `src/features/pages/`）。
 *
 * 服务依赖：`locale`。
 */

import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { en, PLUGINS_NS, zh } from './locales'

export const inject = ['locale'] as const

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(PLUGINS_NS, 'zh', zh), 'wexora-plugins: zh dictionaries')
  ctx.effect(() => ctx.locale.register(PLUGINS_NS, 'en', en), 'wexora-plugins: en dictionaries')
}
