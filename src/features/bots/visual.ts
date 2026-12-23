/**
 * bot 域共享的视觉小工具：头像底色 / 首字母 / 时间格式。
 *
 * 头像的 `color` 是用户选的名字（sky / green / …），直接当 CSS 颜色用是
 * 无效值（`background: sky`），所以这里统一映射到 `--wx-*` token；
 * 导入的 bot 可能带 hex / rgb，原样透传。
 */

import type { BotRecord } from './host'

const TINTS: Record<string, string> = {
  sky: 'color-mix(in srgb, var(--wx-state-business-primary) 16%, transparent)',
  green: 'color-mix(in srgb, var(--wx-success) 18%, transparent)',
  orange: 'color-mix(in srgb, var(--wx-warn) 20%, transparent)',
  rose: 'color-mix(in srgb, var(--wx-error-secondary) 16%, transparent)',
  slate: 'color-mix(in srgb, var(--wx-label-primary) 8%, transparent)',
  purple: 'color-mix(in srgb, var(--wx-brand-primary-new) 16%, transparent)',
}

/** 头像可选底色（与 TINTS 同序）。 */
export const AVATAR_COLORS = ['sky', 'green', 'orange', 'rose', 'slate'] as const

export type AvatarColor = (typeof AVATAR_COLORS)[number]

export function avatarTint(color: string | undefined): string | undefined {
  if (color === undefined || color.length === 0) return undefined
  if (/^(#|rgb|hsl|var\()/i.test(color)) return color
  return TINTS[color] ?? TINTS.slate
}

/** 头像上的字形：emoji 优先，其次首字母。 */
export function avatarGlyph(bot: Pick<BotRecord, 'name' | 'avatar'>): string {
  if (bot.avatar?.kind === 'emoji' && (bot.avatar.text ?? '').length > 0) {
    return bot.avatar.text as string
  }
  const text = bot.avatar?.text
  if (typeof text === 'string' && text.length > 0) return text
  return Array.from(bot.name.trim())[0]?.toUpperCase() ?? 'B'
}

export function formatDateTime(value: number | undefined): string {
  if (value === undefined || Number.isFinite(value) !== true) return '—'
  return new Date(value).toLocaleString()
}

export function formatNumber(value: number): string {
  return value.toLocaleString('en-US')
}
