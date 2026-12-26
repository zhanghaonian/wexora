/** 清洗市场描述里混入的 YAML frontmatter（如 `--- license: mit`），避免卡片直接显示裸元数据。 */
export function cleanMarketDescription(raw: string): string {
  const text = raw.replace(/\r\n/g, '\n').trim()
  const body = text.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, '').trim()
  const cleaned = body
    .replace(/^---+\s*/g, '')
    .replace(/^license:\s*[^\n]+$/gim, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned
}

/** 大数字紧凑显示（344856727 → 344.9M），避免卡片底部挤出一串难读的长整数。 */
export function formatMarketCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (value >= 10_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`
  return String(Math.round(value))
}
