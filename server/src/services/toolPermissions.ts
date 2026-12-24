import { AsyncLocalStorage } from 'node:async_hooks'
import { resolvePolicy, type AccessMode } from './trustPolicy.js'

/**
 * 工具权限：白名单 / 需审批集合 / 已授权账本。
 *
 * 这是「后续审批帧」的落点：注册表执行前会过 `checkExecutionGate`，
 * 需要审批的工具在没有已授权记录时不会执行，只回一个可识别的
 * 工具级错误码 `TOOL_APPROVAL_REQUIRED`（不是 RPC 错误码，不动
 * `rpcErrorSchema`）。审批帧接好后，只需调用 `grantApproval` 放行，
 * 或在这里替换成「挂起等待 approval/resolved 事件」的实现。
 *
 * 语义：
 *   - 白名单（ALLOWED）：只有登记在白名单里的工具可被执行。
 *     registry.register() 会把内置 / MCP 工具加进来，未登记的同名工具
 *     走不到执行（registry 先按名字查表）。
 *   - 拒绝名单（DENIED）：显式禁用（优先级高于白名单）。
 *   - 需审批（TOOL_PERMISSIONS[*].approval === 'always'）：执行前必须有
 *     `grantApproval` 记录，否则拦下。
 *
 * 既有 skill / job_* / workflow_* 工具保持原行为（approval: 'never'），
 * 不因为引入审批门而改变。
 */

export type PermissionCategory = 'read' | 'write' | 'exec' | 'network' | 'meta'

export interface ToolPermission {
  /** 权限类别：审批帧按它分组展示。 */
  category: PermissionCategory
  /** 是否必须人工审批后才执行。 */
  approval: 'never' | 'always'
  /** 审批理由（展示给人看的一句话）。 */
  reason: string
}

/** 内置工具权限表。键即工具名。 */
export const TOOL_PERMISSIONS: Readonly<Record<string, ToolPermission>> = {
  // ---- 既有工具：保持不破坏（不引入新的拦截） ----
  skill: { category: 'meta', approval: 'never', reason: '读取技能说明' },
  job_start: { category: 'exec', approval: 'never', reason: '启动后台任务（既有行为，保持不拦）' },
  job_list: { category: 'read', approval: 'never', reason: '列出后台任务' },
  job_output: { category: 'read', approval: 'never', reason: '读取后台任务输出' },
  job_kill: { category: 'exec', approval: 'never', reason: '停止后台任务（既有行为，保持不拦）' },
  workflow_list: { category: 'read', approval: 'never', reason: '列出工作流' },
  workflow_run: { category: 'exec', approval: 'never', reason: '运行工作流（既有行为，保持不拦）' },
  workflow_status: { category: 'read', approval: 'never', reason: '查看工作流运行结果' },

  // ---- 新增内置工具 ----
  read_file: { category: 'read', approval: 'never', reason: '读取工作区内文本文件' },
  stat: { category: 'read', approval: 'never', reason: '查看工作区内文件 / 目录元数据' },
  move_file: { category: 'write', approval: 'always', reason: '移动 / 重命名工作区文件' },
  delete_file: { category: 'write', approval: 'always', reason: '删除工作区文件 / 目录' },
  view_image: { category: 'read', approval: 'never', reason: '读取工作区内图片（视觉模型）' },
  list_dir: { category: 'read', approval: 'never', reason: '列出工作区目录内容' },
  glob: { category: 'read', approval: 'never', reason: '按通配符查找工作区文件' },
  search_text: { category: 'read', approval: 'never', reason: '搜索工作区文件内容' },
  index_workspace: { category: 'read', approval: 'never', reason: '建立工作区语义索引（只读工作区，写索引到 dataDir）' },
  semantic_search: { category: 'read', approval: 'never', reason: '按语义搜索工作区代码' },
  wait_for_change: { category: 'read', approval: 'never', reason: '等待文件变化 / 端口就绪' },
  json_output: { category: 'meta', approval: 'never', reason: '结构化 JSON 输出（可带 schema 校验）' },
  todo_write: { category: 'meta', approval: 'never', reason: '维护任务清单（会话内，不改工作区）' },
  ask_user_question: { category: 'meta', approval: 'never', reason: '向用户提问以确认 / 补充信息' },
  plan_mode: { category: 'meta', approval: 'never', reason: '切换计划模式 / 提交计划提案' },
  goal: { category: 'meta', approval: 'never', reason: '更新会话目标状态' },
  json_mode: { category: 'meta', approval: 'never', reason: '切换 JSON 输出模式' },
  skill_capture: { category: 'meta', approval: 'never', reason: '把成功做法沉淀为技能' },
  document_ingest: { category: 'read', approval: 'never', reason: '读取文档并写入知识库' },
  office_write: { category: 'write', approval: 'always', reason: '生成 DOCX / CSV / PPTX 等办公文件' },
  chart_svg: { category: 'write', approval: 'always', reason: '生成 SVG 图表' },
  notebook_exec: { category: 'exec', approval: 'always', reason: '在临时目录执行 Python / Node 代码' },
  notebook_open: { category: 'meta', approval: 'never', reason: '打开 notebook' },
  notebook_edit: { category: 'meta', approval: 'never', reason: '编辑 notebook 单元格' },
  notebook_run: { category: 'exec', approval: 'always', reason: '执行 notebook 单元格' },
  notebook_list: { category: 'read', approval: 'never', reason: '列出 notebook 单元格' },
  notebook_reset: { category: 'meta', approval: 'never', reason: '重置 notebook 执行结果' },
  ocr: { category: 'read', approval: 'never', reason: 'OCR 识别图片文字' },
  calendar_add: { category: 'write', approval: 'always', reason: '写入日历事件' },
  email_draft: { category: 'write', approval: 'always', reason: '生成邮件草稿' },
  image_svg: { category: 'write', approval: 'always', reason: '生成 SVG 图片' },
  clipboard_read: { category: 'read', approval: 'never', reason: '读取剪贴板文本' },
  clipboard_write: { category: 'write', approval: 'always', reason: '写入剪贴板文本' },
  screenshot: { category: 'read', approval: 'always', reason: '截取屏幕图像' },
  browser_open: { category: 'network', approval: 'always', reason: '用系统浏览器打开网页' },
  im_send: { category: 'network', approval: 'always', reason: '向 IM webhook 发送消息' },
  mouse_click: { category: 'exec', approval: 'always', reason: '控制鼠标点击' },
  type_text: { category: 'exec', approval: 'always', reason: '模拟键盘输入' },
  key_press: { category: 'exec', approval: 'always', reason: '模拟按键' },
  sheet_calc: { category: 'write', approval: 'always', reason: '求值表格公式并写回 CSV' },
  tts: { category: 'exec', approval: 'always', reason: '语音朗读文本' },
  browser_cdp: { category: 'exec', approval: 'always', reason: '驱动浏览器（CDP）' },
  window_list: { category: 'read', approval: 'never', reason: '列出系统窗口' },
  window_click: { category: 'exec', approval: 'always', reason: '点击系统窗口' },
  screen_record: { category: 'read', approval: 'always', reason: '录制屏幕帧' },
  image_generate: { category: 'network', approval: 'always', reason: '调用文生图 API' },
  ssh_tunnel: { category: 'network', approval: 'always', reason: '建立 SSH 端口转发' },
  write_file: { category: 'write', approval: 'always', reason: '写入工作区文件（会覆盖已有内容）' },
  edit_file: { category: 'write', approval: 'always', reason: '编辑工作区文件' },
  apply_patch: { category: 'write', approval: 'always', reason: '批量应用补丁（多文件原子写入）' },
  run_command: { category: 'exec', approval: 'always', reason: '在工作区内执行 shell 命令' },
  run_interactive: { category: 'exec', approval: 'always', reason: '在持久 PTY 里执行交互式命令' },
  web_fetch: { category: 'network', approval: 'always', reason: '抓取网页正文' },
  web_search: { category: 'network', approval: 'always', reason: '联网搜索' },
  // ---- git 安全网（P0-3） ----
  git_status: { category: 'read', approval: 'never', reason: '查看 git 工作区状态' },
  git_diff: { category: 'read', approval: 'never', reason: '查看 git 差异' },
  git_log: { category: 'read', approval: 'never', reason: '查看 git 提交历史' },
  git_checkpoint: { category: 'write', approval: 'never', reason: '记录一个回合快照（只写 ref，不改工作区）' },
  git_commit: { category: 'write', approval: 'always', reason: '提交 git 变更' },
  git_restore: { category: 'write', approval: 'always', reason: '把工作区文件恢复到某个提交' },
  git_merge_worktree: { category: 'write', approval: 'always', reason: '把 worktree 的改动合并回主工作区' },
  // ---- 多智能体编排（P0-4） ----
  // 之前这四个工具不在表里，`effectivePermissionOf` 回落成 meta/never：
  // 既不走写串行链，也不要求审批。子会话自己的工具仍按子会话的权限表审批。
  task: { category: 'exec', approval: 'never', reason: '派发子智能体任务（子会话工具面独立审批）' },
  task_parallel: { category: 'exec', approval: 'never', reason: '并行派发多个子智能体任务' },
  orchestrate: { category: 'exec', approval: 'never', reason: '多智能体角色轮转编排' },
}

/** 白名单：初始为全部内置工具；registry.register() 会补充 MCP 工具。 */
const ALLOWED = new Set<string>(Object.keys(TOOL_PERMISSIONS))
/** 显式拒绝名单（优先级高于白名单）。 */
const DENIED = new Set<string>()
/**
 * 已授权账本（审批帧 / 测试用）：sessionId → 工具名集合。
 *
 * 旧实现是进程级全局 Set，一次「允许一次」会对所有会话、所有后续回合
 * 永久放行，审批体系形同虚设。改为会话作用域，并由回合收尾时清空，
 * 使「允许一次」的语义真正局限在当前会话的当前回合。
 */
const GRANTED = new Map<string, Set<string>>()

/** 授权账本的键：无会话的调用点用空串，不会与任何真实会话冲突。 */
function grantKey(sessionId?: string): string {
  return sessionId ?? ACCESS_MODE_SESSION.getStore() ?? ''
}

/** 某会话是否已授权某工具（终端开 shell 前要查，与执行闸门同一份授权表）。 */
export function isApproved(name: string, sessionId?: string): boolean {
  return GRANTED.get(grantKey(sessionId))?.has(name) === true
}
/**
 * 审批档位覆盖（`toolPermission.set` 写面）。键即工具名，值是覆盖后的
 * `approval`。未覆盖时回落到 `TOOL_PERMISSIONS` 的内置默认。
 */
const APPROVAL_OVERRIDES = new Map<string, 'never' | 'always'>()

/** 规则效果：放行 / 询问 / 拒绝。 */
export type PermissionRuleEffect = 'allow' | 'ask' | 'deny'

/** 规则匹配的参数字段（P0-4：从「工具名」细化到「参数」）。 */
export type PermissionRuleField =
  | 'command' // 完整命令文本
  | 'commandName' // 命令名（第一个 token 的 basename）
  | 'flag' // 命令里的某个 flag / 子命令 token（如 --force / push）
  | 'path' // 完整路径
  | 'pathPrefix' // 路径前缀（目录级放行）
  | 'url' // 完整 URL
  | 'urlHost' // URL 主机名
  | 'query' // 搜索词
  | 'any' // 任意字符串参数

export interface PermissionRule {
  id: string
  /** 工具名；`*` 表示所有工具。 */
  tool: string
  effect: PermissionRuleEffect
  /** 匹配哪个参数；缺省按工具推断（run_command -> command，文件工具 -> path…）。 */
  field?: PermissionRuleField
  /** 通配符模式（`*` / `?`），大小写不敏感。 */
  pattern: string
  reason?: string
  createdAt: number
}

/**
 * 规则表只放在内存里；持久化由 `methods/tools.ts` 负责（它已经持有
 * `dataFile` / 原子写）。这样 `tools/registry.ts` 的依赖图保持纯净：
 * `verify-tools.mjs` 会把 registry + toolPermissions 打进 data: URL，
 * 那里 `store/paths.ts` 的 `import.meta.url` 不是 file: URL。
 */
let RULES: PermissionRule[] = []

function isPermissionRule(value: unknown): value is PermissionRule {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.id === 'string' &&
    typeof record.tool === 'string' &&
    (record.effect === 'allow' || record.effect === 'ask' || record.effect === 'deny') &&
    typeof record.pattern === 'string'
  )
}

/** 序列化规则表（methods/tools.ts 落盘用）。 */
export function serializePermissionRules(): string {
  return JSON.stringify({ rules: RULES }, null, 2)
}

/** 从持久化 JSON 恢复规则表；坏 JSON / 坏条目跳过。 */
export function restorePermissionRules(raw: string): void {
  try {
    const parsed = JSON.parse(raw) as { rules?: unknown }
    RULES = Array.isArray(parsed.rules) ? parsed.rules.filter(isPermissionRule) : []
  } catch {
    RULES = []
  }
}

/** 列出当前规则（按创建时间倒序）。 */
export function listPermissionRules(): PermissionRule[] {
  return [...RULES].sort((a, b) => b.createdAt - a.createdAt)
}

/** 新增一条规则；返回落库后的规则。 */
export function setPermissionRule(input: {
  tool: string
  effect: PermissionRuleEffect
  pattern: string
  field?: PermissionRuleField
  reason?: string
}): PermissionRule {
  const tool = input.tool.trim()
  const pattern = input.pattern.trim()
  if (tool.length === 0) throw new Error('tool is required')
  if (pattern.length === 0) throw new Error('pattern is required')
  if (!['allow', 'ask', 'deny'].includes(input.effect)) throw new Error('effect must be allow | ask | deny')
  const rule: PermissionRule = {
    id: `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    tool,
    effect: input.effect,
    pattern,
    ...(input.field === undefined ? {} : { field: input.field }),
    ...(input.reason === undefined || input.reason.trim().length === 0 ? {} : { reason: input.reason.trim() }),
    createdAt: Date.now(),
  }
  RULES.push(rule)
  return rule
}

/** 删除一条规则；返回是否真的删掉。 */
export function removePermissionRule(id: string): boolean {
  const before = RULES.length
  RULES = RULES.filter((rule) => rule.id !== id)
  return RULES.length !== before
}

/** 通配符 -> 正则（只支持 `*` / `?`，其余字符转义）。 */
/** P1-8???? / ??????`*` / `?`?? */
export function matchesToolPattern(name: string, pattern: string): boolean {
  const value = pattern.trim()
  if (value.length === 0) return false
  if (value === '*' || value === name) return true
  return wildcardToRegExp(value).test(name)
}

function wildcardToRegExp(pattern: string, options?: { prefix?: boolean }): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  // 前缀匹配：只锚开头，用于「整个目录放行」这类规则。
  return new RegExp(options?.prefix === true ? `^${escaped}` : `^${escaped}$`, 'i')
}

function ruleFieldOf(name: string): PermissionRuleField {
  if (name === 'run_command' || name === 'job_start') return 'command'
  if (name === 'web_fetch') return 'url'
  if (name === 'web_search') return 'query'
  if (name === 'glob' || name === 'search_text') return 'any'
  if (
    name === 'read_file' ||
    name === 'write_file' ||
    name === 'edit_file' ||
    name === 'list_dir'
  ) {
    return 'path'
  }
  return 'any'
}

/** 命令名：第一个 token 的 basename（去掉路径与 .exe 后缀）。 */
function commandNameOf(command: string): string {
  const first = command.trim().split(/\s+/)[0] ?? ''
  const base = first.replace(/^.*[/\\]/, '')
  return base.replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '')
}

/** 命令里的 token 集合（用于 flag / 子命令匹配）。 */
function commandTokens(command: string): string[] {
  return command
    .split(/\s+/)
    .map((token) => token.replace(/^["']|["']$/g, ''))
    .filter((token) => token.length > 0)
}

/** URL 主机名；解析失败返回空串。 */
function urlHostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

/** 规范化路径分隔符，便于跨平台前缀匹配。 */
function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '')
}

function ruleValueOf(rule: PermissionRule, name: string, args: Record<string, unknown> | undefined): string {
  const field = rule.field ?? ruleFieldOf(name)
  if (field === 'any') {
    if (args === undefined) return ''
    return Object.values(args)
      .filter((value): value is string => typeof value === 'string')
      .join('\n')
  }
  // 派生字段没有同名入参，先映射回它们的源参数。
  const sourceField =
    field === 'commandName' || field === 'flag'
      ? 'command'
      : field === 'pathPrefix'
        ? 'path'
        : field === 'urlHost'
          ? 'url'
          : field
  const value = args?.[sourceField]
  return typeof value === 'string' ? value : ''
}

/** 规则是否命中；返回命中的候选值（用于日志 / 审批展示）。 */
function matchRule(rule: PermissionRule, name: string, args: Record<string, unknown> | undefined): string | undefined {
  const field = rule.field ?? ruleFieldOf(name)
  const raw = ruleValueOf(rule, name, args)
  if (raw.length === 0) return undefined
  const pattern = rule.pattern
  switch (field) {
    case 'command': {
      // 完整命令 + 命令名都试：`rm -rf /` 与 `rm` 都能命中 `rm`。
      const candidates = [raw]
      const commandName = commandNameOf(raw)
      if (commandName.length > 0) candidates.push(commandName)
      return candidates.find((candidate) => wildcardToRegExp(pattern).test(candidate))
    }
    case 'commandName': {
      const commandName = commandNameOf(raw)
      return wildcardToRegExp(pattern).test(commandName) ? commandName : undefined
    }
    case 'flag': {
      const hit = commandTokens(raw).find((token) => wildcardToRegExp(pattern).test(token))
      return hit
    }
    case 'path': {
      return wildcardToRegExp(pattern).test(raw) ? raw : undefined
    }
    case 'pathPrefix': {
      // 目录级放行：`/repo/src` 命中 `/repo/src/a.ts`，但不命中 `/repo/srcx`。
      // 用 `(?=/|$)` 要求模式后面必须是路径分隔符或结尾，避免同前缀目录误伤。
      const normalized = normalizeSlashes(raw)
      const normalizedPattern = normalizeSlashes(pattern)
      const escaped = normalizedPattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.')
      const hit = new RegExp(`^${escaped}(?=/|$)`, 'i').test(normalized)
      return hit ? raw : undefined
    }
    case 'url': {
      return wildcardToRegExp(pattern).test(raw) ? raw : undefined
    }
    case 'urlHost': {
      const host = urlHostOf(raw)
      return host.length > 0 && wildcardToRegExp(pattern).test(host) ? host : undefined
    }
    case 'query':
    case 'any':
    default: {
      return wildcardToRegExp(pattern).test(raw) ? raw : undefined
    }
  }
}

/**
 * 按规则表求值；deny > ask > allow，返回命中的第一条同效果规则。
 *
 * P0-4：匹配从「工具名」细化到参数——命令名、flag、路径前缀、URL 主机名。
 */
export function evaluatePermissionRules(
  name: string,
  args: Record<string, unknown> | undefined,
): { effect: PermissionRuleEffect; rule: PermissionRule } | undefined {
  const matches = RULES.filter((rule) => {
    if (rule.tool !== '*' && rule.tool !== name) return false
    return matchRule(rule, name, args) !== undefined
  })
  for (const effect of ['deny', 'ask', 'allow'] as const) {
    const hit = matches.find((rule) => rule.effect === effect)
    if (hit !== undefined) return { effect, rule: hit }
  }
  return undefined
}

/**
 * 从一次实际调用生成规则（审批 UI 的「记住这次选择」）。
 *
 * 生成的字段按工具推断：命令取命令名、文件取所在目录、URL 取主机名。
 * 这样「允许这次」可以升级成「以后这个命令 / 这个目录都允许」，而不是
 * 只能逐次点。
 */
export function suggestPermissionRule(
  name: string,
  args: Record<string, unknown> | undefined,
  effect: PermissionRuleEffect,
): { tool: string; effect: PermissionRuleEffect; field: PermissionRuleField; pattern: string; reason: string } | undefined {
  const field = ruleFieldOf(name)
  const raw = ruleValueOf({ tool: name, field, effect, pattern: '', id: '', createdAt: 0 }, name, args)
  if (raw.length === 0) return undefined
  switch (field) {
    case 'command': {
      const commandName = commandNameOf(raw)
      if (commandName.length === 0) return undefined
      return { tool: name, effect, field: 'commandName', pattern: commandName, reason: `命令 ${commandName}` }
    }
    case 'path': {
      const normalized = normalizeSlashes(raw)
      const dir = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : normalized
      if (dir.length === 0) return undefined
      return { tool: name, effect, field: 'pathPrefix', pattern: dir, reason: `目录 ${dir}` }
    }
    case 'url': {
      const host = urlHostOf(raw)
      if (host.length === 0) return undefined
      return { tool: name, effect, field: 'urlHost', pattern: host, reason: `站点 ${host}` }
    }
    default:
      return { tool: name, effect, field: 'any', pattern: raw.slice(0, 200), reason: `参数 ${raw.slice(0, 80)}` }
  }
}

/** 把工具加入白名单（registry.register 调用）。 */
export function allowTool(name: string): void {
  ALLOWED.add(name)
}

/** 显式禁用某工具（优先级高于白名单，且不会被 allowTool 覆盖）。 */
export function denyTool(name: string): void {
  DENIED.add(name)
}

/** 解除禁用（管理面用）。 */
export function undenyTool(name: string): void {
  DENIED.delete(name)
}

/** 工具是否在白名单且未被拒绝。 */
export function isToolAllowed(name: string): boolean {
  if (DENIED.has(name)) return false
  return ALLOWED.has(name)
}

/** 查权限条目（未登记的工具返回 undefined，即无审批要求）。 */
export function permissionOf(name: string): ToolPermission | undefined {
  return TOOL_PERMISSIONS[name]
}

/**
 * 生效的权限条目：内置默认 + `toolPermission.set` 的审批档位覆盖。
 * 执行闸门与读面都必须走这里，否则「设为每次询问」不会真正拦下。
 */
export function effectivePermissionOf(name: string): ToolPermission {
  const base = TOOL_PERMISSIONS[name]
  const override = APPROVAL_OVERRIDES.get(name)
  if (base === undefined) {
    return { category: 'meta', approval: override ?? 'never', reason: '' }
  }
  return { ...base, approval: override ?? base.approval }
}

/** 是否需要审批（当前会话已授权则视为不需要）。 */
export function requiresApproval(name: string, sessionId?: string): boolean {
  if (isApproved(name, sessionId)) return false
  return effectivePermissionOf(name).approval === 'always'
}

/** 记录一次会话级授权（审批帧收到 allowed-once 后调用）。 */
export function grantApproval(name: string, sessionId?: string): void {
  const key = grantKey(sessionId)
  let bucket = GRANTED.get(key)
  if (bucket === undefined) {
    bucket = new Set<string>()
    GRANTED.set(key, bucket)
  }
  bucket.add(name)
}

/** 撤销某会话对某工具的授权。 */
export function revokeApproval(name: string, sessionId?: string): void {
  GRANTED.get(grantKey(sessionId))?.delete(name)
}

/** 清空某会话的全部授权（回合结束时调用，使 allowed-once 不跨回合）。 */
export function clearSessionApprovals(sessionId: string): void {
  GRANTED.delete(sessionId)
}

/** 是否已授权。 */
export function hasApproval(name: string, sessionId?: string): boolean {
  return isApproved(name, sessionId)
}

/** 清空授权账本（测试 / 会话切换用）。 */
export function clearApprovals(): void {
  GRANTED.clear()
}

/**
 * 计划模式：开启后禁止 write / exec 类工具，直到计划被批准。
 * 状态按会话存放；`plan_mode` 工具与 PlanService 共同维护。
 */
const PLAN_MODE = new Map<string, boolean>()

export function setPlanMode(sessionId: string, active: boolean): void {
  if (sessionId.trim().length === 0) return
  if (active) PLAN_MODE.set(sessionId, true)
  else PLAN_MODE.delete(sessionId)
}

export function isPlanMode(sessionId: string | undefined): boolean {
  if (sessionId === undefined) return false
  return PLAN_MODE.get(sessionId) === true
}

/** 当前工具调用所属的会话（`runWithAccessModeSession` 设置的 ALS）。 */
export function currentToolSession(): string | undefined {
  return ACCESS_MODE_SESSION.getStore()
}

/** 子智能体嵌套深度：防止 task 工具无限递归。 */
const AGENT_DEPTH = new Map<string, number>()

export function setAgentDepth(sessionId: string, depth: number): void {
  if (sessionId.trim().length === 0) return
  AGENT_DEPTH.set(sessionId, Math.max(0, depth))
}

export function getAgentDepth(sessionId: string | undefined): number {
  if (sessionId === undefined) return 0
  return AGENT_DEPTH.get(sessionId) ?? 0
}

/** JSON 输出模式：开启后 OpenAI 兼容协议会带 response_format=json_object。 */
const JSON_MODE = new Map<string, boolean>()

export function setJsonMode(sessionId: string, active: boolean): void {
  if (sessionId.trim().length === 0) return
  if (active) JSON_MODE.set(sessionId, true)
  else JSON_MODE.delete(sessionId)
}

export function isJsonMode(sessionId: string | undefined): boolean {
  if (sessionId === undefined) return false
  return JSON_MODE.get(sessionId) === true
}

export interface ToolGate {
  ok: boolean
  code?: string
  message?: string
  details?: Record<string, unknown>
}

/** 命令风险分级（P3-08 / P0-03）。 */
export type CommandRisk = 'low' | 'medium' | 'high'

export interface CommandVerdict {
  risk: CommandRisk
  reason: string
  /** 命中的规则说明（可能多条）。 */
  matched: string[]
  /** PowerShell -EncodedCommand 解出来的明文（如果有）。 */
  decoded?: string
}

const HIGH_RISK: ReadonlyArray<{ re: RegExp; reason: string }> = [
  { re: /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\s+\/(?:\s|$)/i, reason: '递归删除根目录' },
  { re: /\brm\s+-rf\s+\*/i, reason: '递归删除通配目录' },
  { re: /\b(?:format|mkfs(?:\.\w+)?|fdisk|parted|diskpart)\b/i, reason: '格式化 / 分区' },
  { re: /\bdd\s+if=/i, reason: '直接写块设备' },
  { re: /\b(?:shutdown|reboot|halt|poweroff)\b/i, reason: '关机 / 重启' },
  { re: /\bchmod\s+(?:-R\s+)?777\s+\//i, reason: '放开根目录权限' },
  { re: /\b(?:curl|wget|iwr|invoke-webrequest)\b[^\n|]*\|\s*(?:sh|bash|zsh|iex|invoke-expression)\b/i, reason: '远程脚本直接执行' },
  { re: /\bInvoke-Expression\b|\biex\b/i, reason: '执行任意 PowerShell 字符串' },
  { re: /\bRemove-Item\b[^\n]*(?:-Recurse|-Force)/i, reason: '递归 / 强制删除' },
  { re: /\b(?:del|erase|rd|rmdir)\s+\/s\b/i, reason: '递归删除' },
  { re: /\b(?:Stop-Computer|Restart-Computer)\b/i, reason: '关机 / 重启' },
  { re: /\btaskkill\b[^\n]*\/F/i, reason: '强制结束进程' },
  { re: /\breg\s+delete\s+HKLM\\/i, reason: '删除系统注册表' },
  { re: /\bnetsh\s+advfirewall\s+set\b/i, reason: '修改防火墙策略' },
  { re: /\b(?:vssadmin|wmic)\b[^\n]*(?:delete|shadowcopy)/i, reason: '删除卷影副本' },
  { re: /\bcipher\s+\/w\b/i, reason: '覆写磁盘空闲空间' },
  { re: /:\(\)\s*\{.*\};:/, reason: 'fork 炸弹' },
  { re: /\b(?:iwr|invoke-webrequest)\b[^\n]*\|[^\n]*\biex\b/i, reason: '下载并执行' },
]

const MEDIUM_RISK: ReadonlyArray<{ re: RegExp; reason: string }> = [
  { re: /\b(?:npm|pnpm|yarn|bun)\s+(?:install|add|remove|uninstall|publish)\b/i, reason: '安装 / 卸载 / 发布依赖' },
  { re: /\bpip\d?\s+install\b/i, reason: '安装 Python 依赖' },
  { re: /\bgit\s+push\b/i, reason: '推送到远端' },
  { re: /\bdocker\b/i, reason: '操作容器' },
  { re: /\b(?:scp|ssh|rsync)\b/i, reason: '远程传输 / 登录' },
  { re: /\breg\s+(?:add|delete)\b/i, reason: '修改注册表' },
  { re: /\b(?:net|sc)\s+(?:start|stop|delete)\b/i, reason: '启停系统服务' },
  { re: /\bpowershell\b[^\n]*-(?:enc|encodedcommand)\b/i, reason: '编码后的 PowerShell（混淆）' },
]

/**
 * 解 PowerShell 的 `-EncodedCommand` / `-enc`。编码是 UTF-16LE 的 base64，
 * 攻击者常拿它绕过基于文本的规则，所以必须先解再判。
 */
function decodePowerShell(command: string): string | undefined {
  // 只在 PowerShell 上下文里解，避免 `grep -e pattern` 这类命令被误判。
  if (!/\b(?:powershell|pwsh)\b/i.test(command)) return undefined
  const match = command.match(/-(?:encodedcommand|enc|e)\s+([A-Za-z0-9+/=]{8,})/i)
  if (match === null) return undefined
  try {
    const decoded = Buffer.from(match[1] as string, 'base64').toString('utf16le')
    return decoded.length > 0 && decoded.length < 100_000 ? decoded : undefined
  } catch {
    return undefined
  }
}

function scan(text: string): { risk: CommandRisk; reason: string; matched: string[] } {
  const matched: string[] = []
  for (const rule of HIGH_RISK) {
    if (rule.re.test(text)) matched.push(rule.reason)
  }
  if (matched.length > 0) return { risk: 'high', reason: matched[0] as string, matched }
  for (const rule of MEDIUM_RISK) {
    if (rule.re.test(text)) matched.push(rule.reason)
  }
  if (matched.length > 0) return { risk: 'medium', reason: matched[0] as string, matched }
  return { risk: 'low', reason: '', matched }
}

/** 按命令文本分级；低风险返回 low。 */
export function classifyCommand(command: string): CommandVerdict {
  const text = String(command ?? '')
  const direct = scan(text)
  const decoded = decodePowerShell(text)
  if (decoded === undefined) return direct
  const inner = scan(decoded)
  if (inner.risk === 'low') return direct
  // 解码后更危险：以解码结果为准，并把明文带回去给审批 UI 看。
  return {
    risk: inner.risk,
    reason: `${inner.reason}（来自 -EncodedCommand）`,
    matched: [...new Set([...direct.matched, ...inner.matched])],
    decoded,
  }
}

/**
 * 执行前闸门：会话访问模式 / 白名单 / 拒绝 / 审批四级检查。
 * ok 为 false 时，registry.run 直接把它转成 isError 结果，不执行工具。
 *
 * sessionId 可缺省（例如 workflows 直接调 registry.run）：缺省时按默认
 * （工作区内修改）行为，不套用会话访问模式。
 */
function checkExecutionGateUncounted(
  name: string,
  sessionId?: string,
  args?: Record<string, unknown>,
  /** P1-8?Agent ??? tools.requireApproval???????? allow ???? */
  extra?: { requireApproval?: string[] },
): ToolGate {
  const effectiveSessionId = sessionId ?? ACCESS_MODE_SESSION.getStore()
  let accessMode = effectiveSessionId === undefined ? undefined : getSessionAccessMode(effectiveSessionId)
  // 信任层级（P0-05）：server 模式下把完全权限夹到工作区内修改，并强制审批。
  const trust = resolvePolicy((accessMode ?? DEFAULT_SESSION_ACCESS_MODE) as AccessMode)
  if (accessMode !== undefined) accessMode = trust.maxAccessMode
  const rule = evaluatePermissionRules(name, args)
  const commandRisk =
    name === 'run_command' || name === 'job_start'
      ? classifyCommand(typeof args?.command === 'string' ? args.command : '')
      : undefined

  // 完全权限：跳过审批 / 白名单，但用户显式写的 deny 规则仍然生效
  // （「完全权限」不该覆盖「我明确禁止 rm -rf /」这种规则）。
  // 高风险命令即使完全权限也要求确认，除非规则显式 allow。
  if (accessMode === 'danger-full-access') {
    if (rule?.effect === 'deny') {
      return {
        ok: false,
        code: 'TOOL_DENIED',
        message: `规则拒绝执行工具「${name}」：${rule.rule.reason ?? rule.rule.pattern}`,
        details: { tool: name, ruleId: rule.rule.id, effect: 'deny' },
      }
    }
    if (commandRisk?.risk === 'high' && rule?.effect !== 'allow') {
      return {
        ok: false,
        code: 'TOOL_COMMAND_RISK',
        message: `高风险命令需要确认：${commandRisk.reason}`,
        details: {
          tool: name,
          risk: commandRisk.risk,
          reason: commandRisk.reason,
          matched: commandRisk.matched,
          ...(commandRisk.decoded === undefined ? {} : { decoded: commandRisk.decoded }),
        },
      }
    }
    return { ok: true }
  }

  // 仅可查看：拒绝 write / exec / network 类工具；read / meta 直接放行。
  // 未登记的工具类别未知，按失败关闭处理（MCP 工具默认不进只读模式）。
  if (accessMode === 'read-only') {
    const base = TOOL_PERMISSIONS[name]
    if (base === undefined) {
      return {
        ok: false,
        code: 'TOOL_ACCESS_READ_ONLY',
        message: `当前会话为「仅可查看」，工具「${name}」需要更高权限`,
        details: { tool: name, accessMode },
      }
    }
    if (
      base.category === 'write' ||
      base.category === 'exec' ||
      base.category === 'network'
    ) {
      return {
        ok: false,
        code: 'TOOL_ACCESS_READ_ONLY',
        message: `当前会话为「仅可查看」，工具「${name}」需要写 / 执行 / 联网权限：${base.reason}`,
        details: { tool: name, category: base.category, accessMode },
      }
    }
    return { ok: true }
  }

  // 计划模式：只允许读 / 搜索 / 提问；写与执行必须等计划批准。
  if (isPlanMode(effectiveSessionId)) {
    const category = permissionOf(name)?.category
    if (category === 'write' || category === 'exec') {
      return {
        ok: false,
        code: 'TOOL_PLAN_MODE',
        message: `当前会话处于计划模式，工具「${name}」需要等计划批准后才能执行`,
        details: { tool: name, category, planMode: true },
      }
    }
  }

  // 工作区内修改（默认）：白名单 / 拒绝 / 规则 / 审批四级。
  if (!isToolAllowed(name)) {
    return { ok: false, code: 'TOOL_DENIED', message: `工具未被允许执行：${name}`, details: { tool: name } }
  }
  // server 信任层级（P0-05）：shell / 联网硬关闭；写 / 执行 / 联网逐次审批。
  // 这条只在 server 生效，local 的行为保持原样。
  if (trust.tier === 'server') {
    const category = permissionOf(name)?.category
    if (!trust.allowShell && (name === 'run_command' || name === 'job_start')) {
      return {
        ok: false,
        code: 'TOOL_DENIED',
        message: 'server 信任层级禁止执行 shell / 作业',
        details: { tool: name, tier: trust.tier, reason: trust.reason },
      }
    }
    if (!trust.allowNetwork && category === 'network') {
      return {
        ok: false,
        code: 'TOOL_DENIED',
        message: 'server 信任层级禁止工具联网',
        details: { tool: name, tier: trust.tier, reason: trust.reason },
      }
    }
    if (trust.requireApproval && !isApproved(name, effectiveSessionId)) {
      if (category === 'write' || category === 'exec' || category === 'network') {
        return {
          ok: false,
          code: 'TOOL_APPROVAL_REQUIRED',
          message: `server 信任层级要求逐次审批：${name}`,
          details: { tool: name, category, tier: trust.tier, reason: trust.reason },
        }
      }
    }
  }
  if (rule?.effect === 'deny') {
    return {
      ok: false,
      code: 'TOOL_DENIED',
      message: `规则拒绝执行工具「${name}」：${rule.rule.reason ?? rule.rule.pattern}`,
      details: { tool: name, ruleId: rule.rule.id, effect: 'deny' },
    }
  }
  // P1-8??????????????????????????????
  if (
    extra?.requireApproval !== undefined &&
    extra.requireApproval.length > 0 &&
    !isApproved(name, effectiveSessionId) &&
    extra.requireApproval.some((pattern) => matchesToolPattern(name, pattern))
  ) {
    return {
      ok: false,
      code: 'TOOL_APPROVAL_REQUIRED',
      message: `Agent ?????????${name}?`,
      details: { tool: name, reason: 'preset-require-approval' },
    }
  }
  if (rule?.effect === 'allow') {
    return { ok: true }
  }
  if (commandRisk !== undefined && commandRisk.risk !== 'low') {
    return {
      ok: false,
      code: 'TOOL_APPROVAL_REQUIRED',
      message: `命令风险等级 ${commandRisk.risk}：${commandRisk.reason || '需要人工确认'}`,
      details: {
        tool: name,
        risk: commandRisk.risk,
        reason: commandRisk.reason,
        matched: commandRisk.matched,
        ...(commandRisk.decoded === undefined ? {} : { decoded: commandRisk.decoded }),
      },
    }
  }
  if (rule?.effect === 'ask') {
    return {
      ok: false,
      code: 'TOOL_APPROVAL_REQUIRED',
      message: `规则要求人工审批工具「${name}」：${rule.rule.reason ?? rule.rule.pattern}`,
      details: { tool: name, ruleId: rule.rule.id, effect: 'ask' },
    }
  }
  const permission = effectivePermissionOf(name)
  if (permission.approval === 'always' && !isApproved(name, effectiveSessionId)) {
    return {
      ok: false,
      code: 'TOOL_APPROVAL_REQUIRED',
      message: `工具「${name}」需要人工审批：${permission.reason}`,
      details: { tool: name, category: permission.category, reason: permission.reason },
    }
  }
  return { ok: true }
}

/**
 * P2-1：按会话统计「被闸门拦下的工具调用」。
 *
 * 预设遥测需要区分「模型没调用工具」与「调用了但被权限 / 审批 / 只读模式
 * 拦下」；后者是提示词或权限配置有问题的强信号。计数只增内存，不落盘，
 * 由 presetGovernance 在回合结束时读取。
 */
const TOOL_DENIAL_STATS = new Map<string, { total: number; tools: string[] }>()

function recordToolDenial(sessionId: string, tool: string): void {
  const stats = TOOL_DENIAL_STATS.get(sessionId) ?? { total: 0, tools: [] }
  stats.total += 1
  if (!stats.tools.includes(tool)) stats.tools.push(tool)
  TOOL_DENIAL_STATS.set(sessionId, stats)
}

/** 会话级工具拒绝统计（P2-1 预设遥测）。 */
export function toolDenialStats(sessionId: string): { total: number; tools: string[] } {
  const stats = TOOL_DENIAL_STATS.get(sessionId)
  return stats === undefined ? { total: 0, tools: [] } : { total: stats.total, tools: [...stats.tools] }
}

/** 测试 / 重置用。 */
export function resetToolDenialStats(sessionId?: string): void {
  if (sessionId === undefined) TOOL_DENIAL_STATS.clear()
  else TOOL_DENIAL_STATS.delete(sessionId)
}

/** 执行闸门包装：统计被拒绝的调用，再原样返回判定结果。 */
export function checkExecutionGate(
  name: string,
  sessionId?: string,
  args?: Record<string, unknown>,
  extra?: { requireApproval?: string[] },
): ToolGate {
  const effectiveSessionId = sessionId ?? ACCESS_MODE_SESSION.getStore()
  const result = checkExecutionGateUncounted(name, sessionId, args, extra)
  if (result.ok === false && effectiveSessionId !== undefined) recordToolDenial(effectiveSessionId, name)
  return result
}

/** 审批快照（前端 / 调试用）。 */
export function approvalSnapshot(): Array<{
  name: string
  category: PermissionCategory
  approval: 'never' | 'always'
  reason: string
  granted: boolean
}> {
  return Object.entries(TOOL_PERMISSIONS).map(([name, permission]) => ({
    name,
    category: permission.category,
    approval: effectivePermissionOf(name).approval,
    reason: permission.reason,
    granted: isApproved(name),
  }))
}

// ---------------------------------------------------------------- 会话访问模式
// 0.2.3 composer 的三档会话访问模式：
//   - danger-full-access：完全权限（全部工具 allow，跳过审批 / 拒绝名单）；
//   - workspace-write：工作区内修改（默认行为：读写可用，write/exec/network 按需询问）；
//   - read-only：仅可查看（拒绝 write / exec / network 类工具）。
// 状态是会话级的（Map），持久化由 `methods.ts` 经 settings 命名空间落盘，
// 启动时由 `index.ts` 恢复。执行闸门走 `checkExecutionGate(name, sessionId)`。

/** 会话级访问模式（与框架 composer 的三档一一对应）。 */
export type SessionAccessMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/**
 * 默认模式：工作区内修改。
 *
 * 安全基线：默认不再「完全权限」。写文件 / 编辑 / 执行命令 / 联网仍会走
 * 审批帧（`TOOL_APPROVAL_REQUIRED`），用户可在 composer 的三档菜单里显式
 * 切到「完全权限」；切换到 danger-full-access 后才会跳过审批。
 *
 * 这与框架的三档语义一致，只是把默认档从全放行改为更保守的 workspace-write。
 */
export const DEFAULT_SESSION_ACCESS_MODE: SessionAccessMode = 'workspace-write'

/** 全部合法档位（前端菜单 / 后端校验共用）。 */
export const SESSION_ACCESS_MODES: readonly SessionAccessMode[] = [
  'read-only',
  'workspace-write',
  'danger-full-access',
]

/** sessionId → 当前访问模式。 */
const SESSION_ACCESS = new Map<string, SessionAccessMode>()

/**
 * 当前执行中的会话（AsyncLocalStorage）。`registry.run` 自身不知道 sessionId，
 * 但它在 `index.ts` 的 `tools.run(sessionId, …)` 里被调用；把 sessionId 放进
 * ALS 后，`checkExecutionGate(name)`（无显式 sessionId 的调用点，例如
 * registry 内部的二级闸门）也能套上会话访问模式，否则「完全权限」会被
 * registry 的无会话闸门重新拦成需要审批。
 */
const ACCESS_MODE_SESSION = new AsyncLocalStorage<string>()

/** 在指定会话的访问模式上下文里执行 fn（index.ts 的 tools.run 包装）。 */
export function runWithAccessModeSession<T>(sessionId: string, fn: () => T): T {
  return ACCESS_MODE_SESSION.run(sessionId, fn)
}

/**
 * 当前回合的取消信号（AsyncLocalStorage）。工具执行链（含长 shell / web /
 * approval wait）通过 `currentToolSignal()` 读取，从而在用户点「停止」时
 * 中止底层工作，而不只是在工具之间检查。
 */
const TOOL_SIGNAL = new AsyncLocalStorage<AbortSignal>()

export function runWithToolSignal<T>(signal: AbortSignal, fn: () => T): T {
  return TOOL_SIGNAL.run(signal, fn)
}

export function currentToolSignal(): AbortSignal | undefined {
  return TOOL_SIGNAL.getStore()
}

/** 校验并归一一个访问模式值；非法返回 undefined。 */
export function normalizeSessionAccessMode(value: unknown): SessionAccessMode | undefined {
  return SESSION_ACCESS_MODES.find((mode) => mode === value)
}

/** 读会话当前访问模式（未设置时返回默认：完全权限）。 */
export function getSessionAccessMode(sessionId: string): SessionAccessMode {
  return SESSION_ACCESS.get(sessionId) ?? DEFAULT_SESSION_ACCESS_MODE
}

/** 写会话访问模式（内存态；持久化由 `methods.ts` 落盘）。 */
export function setSessionAccessMode(sessionId: string, mode: SessionAccessMode): void {
  SESSION_ACCESS.set(sessionId, mode)
}

/** 从序列化体恢复（幂等；坏 JSON / 坏条目跳过）。 */
export function restoreSessionAccessModes(raw: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return
  }
  if (typeof parsed !== 'object' || parsed === null) return
  const modes = (parsed as { modes?: unknown }).modes
  if (typeof modes !== 'object' || modes === null || Array.isArray(modes)) return
  for (const [sessionId, mode] of Object.entries(modes as Record<string, unknown>)) {
    const normalized = normalizeSessionAccessMode(mode)
    if (normalized !== undefined && sessionId.length > 0) SESSION_ACCESS.set(sessionId, normalized)
  }
}

// ---------------------------------------------------------------- 读面 / 写面

/** `toolPermission.set` 的四档档位：恢复默认 / 允许 / 每次询问 / 停用。 */
export type ToolPermissionMode = 'default' | 'allow' | 'ask' | 'deny'

/** 持久化体（`methods/tools.ts` 落盘用；本模块只做序列化 / 恢复）。 */
export interface ToolPermissionState {
  /** 显式停用的工具名。 */
  disabled: string[]
  /** 审批档位覆盖：工具名 → 'never' | 'always'。 */
  approvals: Record<string, 'never' | 'always'>
}

/** 单个工具的权限视图（`toolPermission.list/get` 返回的条目）。 */
export interface ToolPermissionView {
  name: string
  category: PermissionCategory
  /** 生效的审批档位（已含覆盖）。 */
  approval: 'never' | 'always'
  reason: string
  /** 本轮是否已一次性授权（审批帧放行）。 */
  granted: boolean
  /** 是否启用（未被 `deny` / 停用）。 */
  enabled: boolean
  /** 内置默认档位（覆盖前）。 */
  defaultApproval: 'never' | 'always'
  /** 是否被 `toolPermission.set` 覆盖。 */
  overridden: boolean
}

/** 已知工具名（内置权限表 ∪ 已注册工具），按名字排序。 */
function knownTools(): string[] {
  const names = new Set<string>(Object.keys(TOOL_PERMISSIONS))
  for (const name of ALLOWED) names.add(name)
  return [...names].sort((a, b) => a.localeCompare(b))
}

/** 单个工具的权限视图。 */
export function toolPermissionView(name: string): ToolPermissionView {
  const base = TOOL_PERMISSIONS[name]
  const override = APPROVAL_OVERRIDES.get(name)
  const effective = effectivePermissionOf(name)
  return {
    name,
    category: effective.category,
    approval: effective.approval,
    reason: base?.reason ?? '',
    granted: isApproved(name),
    enabled: isToolAllowed(name),
    defaultApproval: base?.approval ?? 'never',
    overridden: override !== undefined,
  }
}

/** 全部已知工具的权限视图（`toolPermission.list`）。 */
export function listToolPermissions(): ToolPermissionView[] {
  return knownTools().map((name) => toolPermissionView(name))
}

/** 权限域能力描述（`toolPermission.describe`）。 */
export function describeToolPermissions(): {
  categories: PermissionCategory[]
  modes: ToolPermissionMode[]
  approvals: Array<'never' | 'always'>
  defaultMode: ToolPermissionMode
  known: number
} {
  return {
    categories: ['read', 'write', 'exec', 'network', 'meta'],
    modes: ['default', 'allow', 'ask', 'deny'],
    approvals: ['never', 'always'],
    defaultMode: 'default',
    known: knownTools().length,
  }
}

/** 启用 / 停用工具（内存态；持久化由 `methods/tools.ts` 落盘）。 */
export function setToolEnabled(name: string, enabled: boolean): ToolPermissionView {
  if (enabled) undenyTool(name)
  else denyTool(name)
  return toolPermissionView(name)
}

/**
 * 设置权限档位（`toolPermission.set`）：
 *   - `default`：删除覆盖 + 解除停用（回到内置默认）；
 *   - `allow`：覆盖为 `never` + 启用；
 *   - `ask`：覆盖为 `always` + 启用；
 *   - `deny`：删除覆盖 + 停用。
 */
export function setToolPermission(name: string, mode: ToolPermissionMode): ToolPermissionView {
  if (mode === 'default') {
    APPROVAL_OVERRIDES.delete(name)
    undenyTool(name)
  } else if (mode === 'allow') {
    APPROVAL_OVERRIDES.set(name, 'never')
    undenyTool(name)
  } else if (mode === 'ask') {
    APPROVAL_OVERRIDES.set(name, 'always')
    undenyTool(name)
  } else {
    APPROVAL_OVERRIDES.delete(name)
    denyTool(name)
  }
  return toolPermissionView(name)
}

/** 恢复内置默认（`toolPermission.reset`）。 */
export function resetToolPermission(name: string): ToolPermissionView {
  return setToolPermission(name, 'default')
}

/** 权限模板（P3-15）。 */
export type PermissionTemplate = 'dev' | 'office' | 'readonly' | 'audit'

const TEMPLATES: Readonly<Record<PermissionTemplate, Readonly<Record<string, ToolPermissionMode>>>> = {
  dev: {
    read_file: 'allow',
    list_dir: 'allow',
    glob: 'allow',
    search_text: 'allow',
    write_file: 'ask',
    edit_file: 'ask',
    run_command: 'ask',
    web_fetch: 'ask',
    web_search: 'ask',
    job_start: 'ask',
  },
  office: {
    read_file: 'allow',
    list_dir: 'allow',
    glob: 'allow',
    search_text: 'allow',
    write_file: 'ask',
    edit_file: 'ask',
    run_command: 'deny',
    web_fetch: 'ask',
    web_search: 'ask',
    job_start: 'deny',
  },
  readonly: {
    read_file: 'allow',
    list_dir: 'allow',
    glob: 'allow',
    search_text: 'allow',
    write_file: 'deny',
    edit_file: 'deny',
    run_command: 'deny',
    web_fetch: 'deny',
    web_search: 'deny',
    job_start: 'deny',
  },
  audit: {
    read_file: 'allow',
    list_dir: 'allow',
    glob: 'allow',
    search_text: 'allow',
    write_file: 'ask',
    edit_file: 'ask',
    run_command: 'ask',
    web_fetch: 'ask',
    web_search: 'ask',
    job_start: 'ask',
  },
}

/** 应用权限模板；返回模板名与应用的工具数。 */
export function applyPermissionTemplate(template: PermissionTemplate): { template: PermissionTemplate; applied: number } {
  const table = TEMPLATES[template]
  if (table === undefined) throw new Error(`unknown permission template: ${template}`)
  let applied = 0
  for (const [name, mode] of Object.entries(table)) {
    setToolPermission(name, mode)
    applied += 1
  }
  return { template, applied }
}

export function listPermissionTemplates(): PermissionTemplate[] {
  return Object.keys(TEMPLATES) as PermissionTemplate[]
}

/** 序列化持久化体（停用名单 + 审批覆盖）。 */
export function serializeToolPermissionState(): string {
  const disabled = [...DENIED].sort((a, b) => a.localeCompare(b))
  const approvals: Record<string, 'never' | 'always'> = {}
  for (const [name, approval] of [...APPROVAL_OVERRIDES.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    approvals[name] = approval
  }
  const state: ToolPermissionState = { disabled, approvals }
  return JSON.stringify(state)
}

/** 从持久化体恢复（幂等；坏 JSON / 坏条目跳过）。 */
export function restoreToolPermissionState(raw: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return
  }
  if (typeof parsed !== 'object' || parsed === null) return
  const record = parsed as Partial<ToolPermissionState>
  if (Array.isArray(record.disabled)) {
    for (const name of record.disabled) {
      if (typeof name === 'string' && name.length > 0) DENIED.add(name)
    }
  }
  if (typeof record.approvals === 'object' && record.approvals !== null && !Array.isArray(record.approvals)) {
    for (const [name, approval] of Object.entries(record.approvals as Record<string, unknown>)) {
      if (approval === 'never' || approval === 'always') APPROVAL_OVERRIDES.set(name, approval)
    }
  }
}
