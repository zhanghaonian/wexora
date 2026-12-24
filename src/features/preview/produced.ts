/**
 * 会话「产出文件」扫描（客户端侧）。
 *
 * 官方 `ui-deliverables` 依赖宿主在 Turn data 里发布 `deliverables`，
 * Wexora 自研后端没有这个字段，所以这里直接从 `session.history` 里扫
 * 成功的写文件类工具调用，按轮次汇总路径，供对话尾的交付物卡片 /
 * 右侧「交付物」页使用。产出文件点击后经 `openFile` → 预览器打开。
 *
 * 为什么不再从结论正文里正则抠路径：结论经常提到「之前工作区里那份
 * xxx.pptx 跟本次无关，我没有动它」，按正文抠会把没生成的文件也算成
 * 交付物，和工具实际写出的文件对不上。这里以工具结果为准。
 *
 * 覆盖的写文件工具：write_file / edit_file（含框架别名 write / edit）、
 * office_write（docx/xlsx/pptx/csv）、chart / svg / image、calendar / mail、
 * browser_screenshot；notebook_exec / run_command 的结果里若出现
 * 「已生成 / 已写入 / 已保存」标记，也按结果文本里的绝对路径收集。
 *
 * 增量：每个会话记住已扫到的最远 seq，再次扫描只拉 `sinceSeq` 之后的事件
 * （后端 `session.history` 支持），避免长会话每次全量重扫。
 */

import { callPreviewRpc } from './rpc'

interface ToolCallEvent {
  turn?: number
  callId?: string
  name?: string
  /** 工具参数：wire 上是 JSON 字符串，也可能是已解析对象。 */
  arguments?: unknown
}

/** 明确会写文件的工具（按工具名收集参数里的 path）。 */
const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write',
  'edit',
  'office_write',
  'chart',
  'calendar',
  'mail',
  'svg',
  'image',
  'browser_screenshot',
])

/** 结果文本里出现这些标记时，说明工具确实落盘了文件。 */
const GENERATED_MARKER_RE = /(?:已生成|已写入|已保存|已导出|已创建|已输出|saved(?:\s+to)?|saved:)/i

const FILE_EXTENSIONS =
  'pptx|ppt|docx|doc|xlsx|xls|csv|tsv|pdf|png|jpe?g|gif|webp|bmp|svg|ico|avif|md|markdown|mdx|txt|json|ya?ml|toml|xml|html?|css|scss|less|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|c|h|cpp|hpp|cs|php|sql|sh|bat|ps1|ics|eml|zip|rar|7z|tar|gz|mp3|mp4|wav|webm|mov|avi|mkv|m4a|ogg|flac'

/** 结果文本里的 Windows 绝对路径（遇到空白 / 中英文标点就停）。 */
const ABS_PATH_RE = new RegExp(
  `[A-Za-z]:[\\\\/][^\\s"'<>|（）()【】，。；:]+?\\.(?:${FILE_EXTENSIONS})`,
  'gi',
)

function parseArgs(args: unknown): Record<string, unknown> | undefined {
  if (typeof args === 'string') {
    if (args.trim().length === 0) return undefined
    try {
      const parsed = JSON.parse(args) as unknown
      return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined
    } catch {
      return undefined
    }
  }
  return typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : undefined
}

/** 工具参数里的输出路径（不同工具字段名不完全一致）。 */
function pathOf(args: unknown): string | undefined {
  const parsed = parseArgs(args)
  if (parsed === undefined) return undefined
  for (const key of ['path', 'file', 'output', 'target', 'save_path', 'savePath', 'filename']) {
    const value = parsed[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

interface ToolResultEvent {
  message?: {
    source?: { callId?: string }
    content?: Array<{
      toolCallId?: string
      isError?: boolean
      content?: Array<{ type?: string; text?: string }>
    }>
  }
  error?: unknown
}

interface SessionEventLike {
  type?: string
  seq?: number
  data?: ToolCallEvent & ToolResultEvent
}

interface HistoryResponse {
  events?: Array<{ event?: SessionEventLike }>
  hasMore?: boolean
}

/** 每个会话的按轮次产出文件。 */
const cache = new Map<string, Map<number, string[]>>()
/** 每个会话已扫到的最远 seq（增量拉取的游标）。 */
const cursor = new Map<string, number>()
/** 进行中的扫描（并发调用共用同一次拉取）。 */
const pending = new Map<string, Promise<void>>()

/** 最终交付物分类：办公文档 / 压缩包与可执行文件 / 媒体 / 源码配置。 */
const DOCUMENT_EXTENSIONS = new Set([
  'doc', 'docx', 'rtf', 'odt', 'pdf', 'ppt', 'pptx', 'odp', 'xls', 'xlsx', 'ods', 'epub',
])
const BUNDLE_EXTENSIONS = new Set([
  'zip', 'rar', '7z', 'tar', 'gz', 'exe', 'msi', 'dmg', 'apk', 'deb', 'rpm', 'appimage',
])
const MEDIA_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif',
  'mp4', 'webm', 'mov', 'avi', 'mkv', 'm4v',
  'mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a',
])

/** 编译缓存 / 日志 / 临时文件：永远不算交付物。 */
const SCRATCH_EXTENSION_RE =
  /\.(?:pyc|pyo|log|tmp|temp|bak|orig|swp|swo|map|tsbuildinfo|ds_store|class|o|obj|cache)$/i
const SCRATCH_DIR_RE =
  /(?:^|[/\\])(?:__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.cache|node_modules|\.git|\.venv|venv|\.tox|\.idea|\.next|\.turbo|\.parcel-cache)(?:[/\\]|$)/i

/** 锁文件是包管理器自动生成的，不进交付物卡片。 */
const LOCKFILE_RE =
  /(?:^|[/\\])(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|cargo\.lock|poetry\.lock|composer\.lock|gemfile\.lock)$/i

/**
 * 生成器 / 打包 / 下载 / 校验 / 导出脚本：属于过程工具，不是最终交付物。
 * 只匹配「动词 + 可选后缀」的脚本名；content_b.py / pages.py 这类业务模块
 * 不算 helper，避免把真正的源码藏掉。
 */
const HELPER_SCRIPT_RE =
  /^(?:make|gen|generate|generator|build|compile|download|fetch|extract|install|setup|check|verify|export|page_dump|dump|convert|render|prepare|scaffold|bootstrap)(?:[-_].*)?\.(?:py|js|mjs|cjs|mts|cts|ts|tsx|jsx|sh|bat|ps1)$/i

/**
 * 工程脚手架 / 构建配置：属于「怎么打包」而不是「交付什么」。
 * 代码任务里隐藏它们，只留源码；若整个任务只产出了这些文件，则回退显示。
 */
const SCAFFOLD_RE =
  /^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|tsconfig(?:\..*)?\.json|jsconfig\.json|electron-builder\.(?:ya?ml|json|js|cjs|mjs|ts)|\.gitignore|\.gitattributes|\.npmrc|\.nvmrc|\.editorconfig|dockerfile|docker-compose(?:\..*)?\.ya?ml|compose\.ya?ml|vite\.config\..*|webpack\.config\..*|rollup\.config\..*|esbuild\.config\..*|eslint\.config\..*|\.eslintrc(?:\..*)?|prettier\.config\..*|\.prettierrc(?:\..*)?|tailwind\.config\..*|postcss\.config\..*|babel\.config\..*|\.babelrc(?:\..*)?|turbo\.json|nx\.json|lerna\.json|\.env(?:\..*)?|requirements\.txt|Pipfile|pyproject\.toml|poetry\.lock|setup\.py|setup\.cfg|Makefile|CMakeLists\.txt)$/i

function extOf(path: string): string {
  const match = /\.([^./\\]+)$/.exec(path)
  return match === null ? '' : match[1].toLowerCase()
}

function baseOf(path: string): string {
  const parts = path.split(/[/\\]/)
  return parts[parts.length - 1] || path
}

type ProduceMode = 'document' | 'media' | 'code'

/**
 * 会话级判定：只要产出过办公文档 / 压缩包 / 可执行文件，就按「最终交付物」
 * 模式展示（只留文档与打包产物，脚本、图片、配置等过程文件全部隐藏）；
 * 否则若只产出了图片 / 音视频，则只展示媒体；都没有才按代码任务展示源码。
 */
function modeOf(bySession: Map<number, string[]>): ProduceMode {
  let document = false
  let bundle = false
  let media = false
  for (const paths of bySession.values()) {
    for (const path of paths) {
      const ext = extOf(path)
      if (DOCUMENT_EXTENSIONS.has(ext)) document = true
      else if (BUNDLE_EXTENSIONS.has(ext)) bundle = true
      else if (MEDIA_EXTENSIONS.has(ext)) media = true
    }
  }
  if (document || bundle) return 'document'
  if (media) return 'media'
  return 'code'
}

function isScratch(path: string): boolean {
  return SCRATCH_DIR_RE.test(path) || SCRATCH_EXTENSION_RE.test(path)
}

/** 按会话模式过滤出最终交付物；代码任务里额外隐藏生成器脚本。 */
function filterFinal(paths: string[], mode: ProduceMode): string[] {
  const cleaned = paths.filter((path) => !isScratch(path) && !LOCKFILE_RE.test(path))
  if (cleaned.length === 0) return []

  if (mode === 'document') {
    return cleaned.filter((path) => {
      const ext = extOf(path)
      return DOCUMENT_EXTENSIONS.has(ext) || BUNDLE_EXTENSIONS.has(ext)
    })
  }
  if (mode === 'media') {
    return cleaned.filter((path) => MEDIA_EXTENSIONS.has(extOf(path)))
  }

  // 代码任务：只保留源码，隐藏生成器脚本与构建脚手架。
  // 两者都属于「怎么构建」而不是「交付什么」；若整个任务只产出了这些文件，
  // 则回退显示，避免交付物卡片整轮为空。
  const source = cleaned.filter(
    (path) => !HELPER_SCRIPT_RE.test(baseOf(path)) && !SCAFFOLD_RE.test(baseOf(path)),
  )
  if (source.length > 0) return source
  return cleaned
}

/** 同一个文件在多轮里被反复改写时，只算最后一轮，避免重复出现在多张卡片里。 */
function latestTurns(bySession: Map<number, string[]>): Map<string, number> {
  const latest = new Map<string, number>()
  for (const [turn, paths] of bySession.entries()) {
    for (const path of paths) {
      const key = normalizePath(path)
      const prev = latest.get(key)
      if (prev === undefined || turn >= prev) latest.set(key, turn)
    }
  }
  return latest
}

function viewForTurn(bySession: Map<number, string[]>, turn: number): string[] {
  const latest = latestTurns(bySession)
  return filterFinal(bySession.get(turn) ?? [], modeOf(bySession)).filter(
    (path) => (latest.get(normalizePath(path)) ?? turn) === turn,
  )
}

export function producedForTurn(sessionId: string, turn: number): string[] | null {
  const bySession = cache.get(sessionId)
  if (bySession === undefined) return null
  return viewForTurn(bySession, turn)
}

/** 本会话所有有最终交付物的轮次（升序），供交付物页汇总。 */
export function producedTurns(sessionId: string): Array<{ turn: number; paths: string[] }> {
  const bySession = cache.get(sessionId)
  if (bySession === undefined) return []
  const mode = modeOf(bySession)
  const latest = latestTurns(bySession)
  return [...bySession.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([turn, paths]) => ({
      turn,
      paths: filterFinal(paths, mode).filter((path) => (latest.get(normalizePath(path)) ?? turn) === turn),
    }))
    .filter((group) => group.paths.length > 0)
}

/** 从工具结果文本里取所有绝对路径（服务端回显的解析后路径）。 */
function pathsFromResultText(text: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(ABS_PATH_RE)) {
    const value = match[0]
    if (value.length === 0 || seen.has(value)) continue
    seen.add(value)
    found.push(value)
  }
  return found
}

/**
 * 路径归一化：Windows 上反斜杠 / 正斜杠、大小写都可能不同，但指的是同一个文件。
 * 去重前统一成「正斜杠 + 小写」。
 */
function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').toLowerCase()
}

/**
 * 去掉「相对路径 + 同一文件的绝对路径」重复。
 *
 * 工具参数里常是相对路径（`phm_doc/content_b.py`），结果文本里回显的是绝对路径
 * （`D:\test\phm_doc\content_b.py`）。两者是同一个文件，只留绝对路径。
 */
function dedupePaths(paths: string[]): string[] {
  const seen = new Set<string>()
  const absolute: string[] = []
  const relative: string[] = []
  for (const path of paths) {
    const key = normalizePath(path)
    if (seen.has(key)) continue
    seen.add(key)
    if (/^[A-Za-z]:[\\/]/u.test(path)) absolute.push(path)
    else relative.push(path)
  }
  const absoluteKeys = absolute.map(normalizePath)
  return [
    ...absolute,
    ...relative.filter((path) => {
      const key = normalizePath(path)
      return !absoluteKeys.some((item) => item.endsWith(key))
    }),
  ]
}

/** 取 tool/result 的正文文本（wire 形状：message.content[0].content[0].text）。 */
function resultTextOf(message: ToolResultEvent['message']): string {
  const parts = message?.content ?? []
  const first = parts[0]
  if (first === undefined) return ''
  const nested = first.content ?? []
  return nested.map((item) => (typeof item.text === 'string' ? item.text : '')).join('')
}

/** 拉取会话历史并汇总每轮产出文件（幂等；并发调用共用同一次拉取）。 */
export async function ensureProduced(sessionId: string): Promise<void> {
  const existing = pending.get(sessionId)
  if (existing !== undefined) return existing
  const task = scanProduced(sessionId).finally(() => {
    pending.delete(sessionId)
  })
  pending.set(sessionId, task)
  return task
}

async function scanProduced(sessionId: string): Promise<void> {
  try {
    const since = cursor.get(sessionId)
    const res = await callPreviewRpc<HistoryResponse>('session.history', {
      sessionId,
      ...(since === undefined ? {} : { sinceSeq: since }),
    })
    const events = res?.events ?? []
    if (events.length === 0) return

    const bySession = cache.get(sessionId) ?? new Map<number, string[]>()
    /** callId → { turn, name, argPath } */
    const calls = new Map<string, { turn: number; name: string; argPath?: string }>()
    const okCallIds = new Set<string>()
    // 游标只推进到已结束的回合：运行中的回合可能还没发 tool/result，提前推进
    // 会把它漏掉（下次增量扫描不会再拉这段）。
    let endedSeq = since ?? 0

    for (const entry of events) {
      const event = entry?.event
      if (event === undefined) continue
      if (event.type === 'turn/end' && typeof event.seq === 'number' && event.seq > endedSeq) {
        endedSeq = event.seq
      }
      if (event.type === 'tool/call') {
        const data = event.data as ToolCallEvent
        const name = typeof data?.name === 'string' ? data.name : ''
        if (typeof data?.callId !== 'string') continue
        const turn = typeof data.turn === 'number' ? data.turn : 0
        const argPath = pathOf(data.arguments)
        calls.set(data.callId, { turn, name, ...(argPath === undefined ? {} : { argPath }) })
      }
    }

    const addPath = (turn: number, path: string): void => {
      const trimmed = path.trim()
      if (trimmed.length === 0) return
      const list = bySession.get(turn) ?? []
      const key = normalizePath(trimmed)
      if (!list.some((item) => normalizePath(item) === key)) list.push(trimmed)
      bySession.set(turn, list)
    }

    for (const entry of events) {
      const event = entry?.event
      if (event?.type !== 'tool/result') continue
      const data = event.data as ToolResultEvent
      const message = data?.message
      const callId = message?.source?.callId ?? message?.content?.[0]?.toolCallId
      if (typeof callId !== 'string') continue
      const failed = data?.error !== undefined || message?.content?.[0]?.isError === true
      if (failed) continue
      okCallIds.add(callId)
      const call = calls.get(callId)
      if (call === undefined) continue
      const text = resultTextOf(message)
      const writeLike = WRITE_TOOLS.has(call.name)
      const generated = GENERATED_MARKER_RE.test(text)
      // 明确写文件的工具：参数里的 path + 结果里回显的绝对路径都要。
      // 其他工具（notebook_exec / run_command）：只有结果文本带「已生成」
      // 之类标记时才收，避免把 read_file / list_dir 的路径误算成产出。
      if (writeLike) {
        if (call.argPath !== undefined) addPath(call.turn, call.argPath)
        for (const path of pathsFromResultText(text)) addPath(call.turn, path)
      } else if (generated) {
        for (const path of pathsFromResultText(text)) addPath(call.turn, path)
      }
    }

    // 只保留成功调用对应的产出（失败的工具结果已经跳过，这里再兜底一次）。
    for (const [callId, call] of calls.entries()) {
      if (!okCallIds.has(callId)) continue
      if (call.argPath !== undefined && WRITE_TOOLS.has(call.name)) addPath(call.turn, call.argPath)
    }

    // 相对路径与同一文件的绝对路径去重。
    for (const [turn, paths] of bySession.entries()) {
      bySession.set(turn, dedupePaths(paths))
    }

    cache.set(sessionId, bySession)
    // 只把游标推进到「已结束回合」的末尾：如果窗口末尾不是 turn/end，
    // 说明最后一轮还在跑，保持游标在 endedSeq，下次增量扫描会重新拉这段
    // 事件（tool/call 与 tool/result 的配对才完整，相对路径也不会丢）。
    // 整个会话都没有 turn/end 事件时（历史被截断）游标不前进，最多多扫几遍，
    // 不会把运行中的回合漏掉。
    cursor.set(sessionId, endedSeq)
  } catch {
    /* 历史拉取失败：本轮不显示产出行 */
  }
}

/** 作废某会话的产出缓存（新回合完成后调用，下次读取会重新增量扫描）。 */
export function invalidateProduced(sessionId?: string): void {
  if (sessionId === undefined) {
    cache.clear()
    cursor.clear()
  } else {
    cache.delete(sessionId)
    cursor.delete(sessionId)
  }
}

export function resetProduced(sessionId?: string): void {
  invalidateProduced(sessionId)
}
