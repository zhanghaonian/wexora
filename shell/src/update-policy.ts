/**
 * 版本更新纯策略：设置归一化、错误分类、发行说明清洗。
 *
 * 与 `updater.ts`（Electron 状态机）分离，方便前端设置页复用同一套错误映射并做单测。
 */

export type UpdateChannel = 'stable' | 'beta'

export interface UpdateSettings {
  /** 启动 60s 后 + 每 4h + 系统唤醒后静默自动检查。 */
  autoCheck: boolean
  /** 自动检查发现新版本后自动下载（默认 false，仍由用户确认安装）。 */
  autoDownload: boolean
  /** 已下载的更新在应用正常退出时自动安装（默认 false）。 */
  autoInstallOnQuit: boolean
  /** 点击「安装并重启」时使用静默安装（NSIS 后台安装，完成后自动启动）。 */
  silentInstall: boolean
  /** stable 只收正式版；beta 允许 GitHub prerelease。 */
  channel: UpdateChannel
  /** 自动检查发现新版本 / 自动下载完成时发系统通知。 */
  notify: boolean
}

export const DEFAULT_UPDATE_SETTINGS: UpdateSettings = {
  autoCheck: true,
  autoDownload: false,
  autoInstallOnQuit: false,
  silentInstall: true,
  channel: 'stable',
  notify: true,
}

export type UpdateSettingsPatch = Partial<UpdateSettings>

export function normalizeUpdateSettings(raw: unknown): UpdateSettings {
  const record = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const bool = (value: unknown, fallback: boolean): boolean => (typeof value === 'boolean' ? value : fallback)
  return {
    autoCheck: bool(record.autoCheck, DEFAULT_UPDATE_SETTINGS.autoCheck),
    autoDownload: bool(record.autoDownload, DEFAULT_UPDATE_SETTINGS.autoDownload),
    autoInstallOnQuit: bool(record.autoInstallOnQuit, DEFAULT_UPDATE_SETTINGS.autoInstallOnQuit),
    silentInstall: bool(record.silentInstall, DEFAULT_UPDATE_SETTINGS.silentInstall),
    channel: record.channel === 'beta' ? 'beta' : 'stable',
    notify: bool(record.notify, DEFAULT_UPDATE_SETTINGS.notify),
  }
}

export function mergeUpdateSettings(current: UpdateSettings, patch: unknown): UpdateSettings {
  const record = patch !== null && typeof patch === 'object' ? (patch as Record<string, unknown>) : {}
  return normalizeUpdateSettings({ ...current, ...record })
}

export type UpdateErrorKind =
  | 'unsupported'
  | 'network'
  | 'not-found'
  | 'signature'
  | 'checksum'
  | 'disk'
  | 'busy'
  | 'generic'

export function messageOfUpdateError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error ?? '')
}

export function classifyUpdateError(error: unknown): { kind: UpdateErrorKind; raw: string } {
  const raw = messageOfUpdateError(error)
  if (/ENOENT|app-update\.ya?ml|Could not find|no such file|not packed|unpacked/i.test(raw)) {
    return { kind: 'unsupported', raw }
  }
  if (/sha512|checksum|hash mismatch|integrity/i.test(raw)) return { kind: 'checksum', raw }
  if (/signature|signed|certificate|authenticode|verifyUpdateCodeSignature/i.test(raw)) {
    return { kind: 'signature', raw }
  }
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ERR_INTERNET_DISCONNECTED|ERR_NETWORK|getaddrinfo|network|socket|offline|timeout/i.test(raw)) {
    return { kind: 'network', raw }
  }
  if (/404|Not Found|no published versions|latest\.yml.*not/i.test(raw)) return { kind: 'not-found', raw }
  if (/ENOSPC|disk full|no space left/i.test(raw)) return { kind: 'disk', raw }
  if (/EBUSY|ENOENT.*\.exe|cannot be used|still running/i.test(raw)) return { kind: 'busy', raw }
  return { kind: 'generic', raw }
}

/** 主进程兜底中文文案（前端设置页会优先按 kind 走 i18n 字典）。 */
export function friendlyUpdateError(error: unknown): string {
  const { kind, raw } = classifyUpdateError(error)
  switch (kind) {
    case 'unsupported':
      return '当前为解包或开发环境，不含更新配置；请使用正式安装包以启用自动更新。'
    case 'network':
      return '无法连接更新服务器，请检查网络连接或代理设置后重试。'
    case 'not-found':
      return '远端暂未找到发行包，请稍后再试或直接访问 GitHub Releases。'
    case 'signature':
      return '安装包签名校验未通过（证书不受信任或文件被替换），已中止安装；请前往 Releases 核对官方包。'
    case 'checksum':
      return '更新包完整性校验（SHA-512）未通过，文件可能已损坏；请重新下载或手动下载安装包。'
    case 'disk':
      return '磁盘可用空间不足，无法下载或解压更新；请清理空间后重试。'
    case 'busy':
      return '安装程序或目标文件正被占用；请关闭占用程序后重试，或选择退出时安装。'
    default:
      return raw.length > 180 ? `${raw.slice(0, 180)}…` : raw || '更新失败，请稍后重试。'
  }
}

function decodeEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
}

/**
 * 把 GitHub Release body（HTML / Markdown 混排）整理成适合设置卡片阅读的纯文本。
 * 去掉 HTML 注释、标签、图片徽章与行内样式噪音，同时保留标题、列表与链接地址。
 */
export function cleanReleaseNotes(notes: unknown, maxChars = 6_000): string | undefined {
  if (typeof notes !== 'string' || notes.trim().length === 0) return undefined
  let text = notes.slice(0, 50_000).replace(/\r\n?/g, '\n')
  text = text.replace(/<!--[\s\S]*?-->/g, '')
  text = text.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p\s*>/gi, '\n').replace(/<li[^>]*>/gi, '\n- ')
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label: string, url: string) => `${label} (${url})`)
  text = decodeEntities(text.replace(/<[^>]+>/g, ''))
  text = text.replace(/^#{1,6}\s*/gm, '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1')
  const lines = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, '').trimEnd())
    .filter((line, index, all) => !(line.trim() === '' && (index === 0 || all[index - 1]?.trim() === '')))
  const cleaned = lines.join('\n').trim()
  if (!cleaned) return undefined
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxChars - 20))}\n\n…（已截断，完整日志请查看 Releases）`
}

/** 解析 semver 主/次/补丁/预发布优先级，返回负数 / 0 / 正数；非法段按 0 兜底。 */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string): { core: number[]; pre: string[] | null } => {
    const cleaned = value.trim().replace(/^v/i, '').split('+')[0]
    const dash = cleaned.indexOf('-')
    const coreText = dash >= 0 ? cleaned.slice(0, dash) : cleaned
    const preText = dash >= 0 ? cleaned.slice(dash + 1) : ''
    const core = coreText.split('.').slice(0, 3).map((part) => Number.parseInt(part, 10) || 0)
    while (core.length < 3) core.push(0)
    return { core, pre: dash >= 0 && preText.length > 0 ? preText.split('.') : null }
  }
  const left = parse(a)
  const right = parse(b)
  for (let i = 0; i < 3; i += 1) {
    if (left.core[i] !== right.core[i]) return left.core[i] - right.core[i]
  }
  if (left.pre === null && right.pre === null) return 0
  if (left.pre === null) return 1
  if (right.pre === null) return -1
  const len = Math.max(left.pre.length, right.pre.length)
  for (let i = 0; i < len; i += 1) {
    const l = left.pre[i]
    const r = right.pre[i]
    if (l === undefined) return -1
    if (r === undefined) return 1
    if (l === r) continue
    const ln = /^\d+$/.test(l)
    const rn = /^\d+$/.test(r)
    if (ln && rn) return Number.parseInt(l, 10) - Number.parseInt(r, 10)
    if (ln) return -1
    if (rn) return 1
    return l.localeCompare(r)
  }
  return 0
}
