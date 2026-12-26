/**
 * 错误显示单一真源（P2-8）。
 *
 * 对齐 FastPlan 的 `error_kind.rs`：一条错误只回答三件事——
 *   1. 发生了什么（title）；
 *   2. 谁的问题（owner）；
 *   3. 现在能做什么（action）。
 *
 * 主界面不出现原文与堆栈；原文只进日志。前端按 `code` 查这张表，三端
 * （桌面 / Web / TUI 等价物）共用同一份口径。
 */

export type ErrorOwner =
  | 'user'
  | 'model'
  | 'tool'
  | 'permission'
  | 'plugin'
  | 'storage'
  | 'network'
  | 'system'

export interface ErrorKind {
  code: string
  title: string
  owner: ErrorOwner
  action: string
}

/** C-4：`TOOL_OUTCOME_UNKNOWN` 工具结果文案（read/meta 可安全重试，写/执行需先核实状态）。 */
export function toolOutcomeUnknownText(toolName: string, category?: string): string {
  const readLike = category === 'read' || category === 'meta'
  return readLike
    ? `（TOOL_OUTCOME_UNKNOWN：上一次中断发生在此工具调用之后，结果未知；工具「${toolName}」为只读 / 元操作，可安全重试。）`
    : `（TOOL_OUTCOME_UNKNOWN：上一次中断发生在此工具调用之后，结果未知；工具「${toolName}」可能有副作用，请先核实状态再重试。）`
}

type KindSpec = Omit<ErrorKind, 'code'>

const KINDS: Record<string, KindSpec> = {
  // ---------------------------------------------------------- 会话
  'session-not-found': {
    title: '会话不存在',
    owner: 'user',
    action: '刷新会话列表；如果刚删除过，重新创建一个会话。',
  },
  'session-busy': {
    title: '会话正在运行',
    owner: 'user',
    action: '等当前回合结束，或先点「停止」再重试。',
  },
  'session-no-history': {
    title: '没有可恢复的内容',
    owner: 'user',
    action: '先发送一条消息，再使用「继续执行」。',
  },
  'session-conflict': {
    title: '会话已存在',
    owner: 'user',
    action: '换一个会话 id，或先删除旧会话。',
  },
  // ---------------------------------------------------------- 模型
  MODEL_FAILED: {
    title: '模型请求失败',
    owner: 'model',
    action: '检查模型供应商与密钥；稍后重试，或换一个模型。',
  },
  'model-not-selected': {
    title: '还没有选择模型',
    owner: 'user',
    action: '在设置 → 模型里登记供应商并选择一个模型。',
  },
  'model-rate-limited': {
    title: '模型限流',
    owner: 'model',
    action: '稍后重试；如果持续限流，换一个供应商或降低并发。',
  },
  'model-context-overflow': {
    title: '上下文超出模型窗口',
    owner: 'user',
    action: '压缩上下文，或把不相关的轮次移出上下文。',
  },
  // ---------------------------------------------------------- 工具
  TOOL_DENIED: {
    title: '工具被拒绝',
    owner: 'permission',
    action: '检查权限规则；如果是误拦，在设置里放行该工具。',
  },
  TOOL_APPROVAL_REQUIRED: {
    title: '需要人工审批',
    owner: 'permission',
    action: '在审批卡片上点「允许一次」或「拒绝」。',
  },
  TOOL_APPROVAL_TIMEOUT: {
    title: '审批超时',
    owner: 'user',
    action: '重新发起工具调用，并在审批卡片上及时确认。',
  },
  TOOL_COMMAND_RISK: {
    title: '高风险命令需要确认',
    owner: 'permission',
    action: '确认命令影响范围；确认后重新执行。',
  },
  TOOL_FAILED: {
    title: '工具执行失败',
    owner: 'tool',
    action: '看工具返回的错误信息；换一种方式重试。',
  },
  TOOL_ACCESS_READ_ONLY: {
    title: '当前会话是「仅可查看」',
    owner: 'permission',
    action: '把会话档位切到「工作区内修改」或「完全权限」。',
  },
  TOOL_PLAN_MODE: {
    title: '计划模式中不能执行',
    owner: 'permission',
    action: '先批准计划，或退出计划模式。',
  },
  // ---------------------------------------------------------- 权限 / 信任
  'permission-missing': {
    title: '插件声明的能力不足',
    owner: 'plugin',
    action: '在插件的 package.json 里补声明所需能力。',
  },
  'signature-invalid': {
    title: '插件签名校验失败',
    owner: 'plugin',
    action: '确认插件来源；不要安装来源不明的包。',
  },
  'trust-denied': {
    title: '当前信任层级不允许',
    owner: 'permission',
    action: '在设置里调整信任层级；server 模式下完全权限不可用。',
  },
  // ---------------------------------------------------------- 插件
  'already-installed': {
    title: '插件已安装',
    owner: 'plugin',
    action: '先卸载旧版本，或使用覆盖安装。',
  },
  'bad-package': {
    title: '插件包不合法',
    owner: 'plugin',
    action: '检查 package.json 与入口文件；确认包完整。',
  },
  // ---------------------------------------------------------- 存储
  'checkpoint-not-found': {
    title: '检查点不存在',
    owner: 'user',
    action: '刷新会话；检查点只保留最近 10 个。',
  },
  'queue-item-not-found': {
    title: '排队项不存在或已开始执行',
    owner: 'user',
    action: '刷新队列；只能编辑 / 撤回尚未开始的项。',
  },
  // ---------------------------------------------------------- 网络
  'network-unreachable': {
    title: '网络不可达',
    owner: 'network',
    action: '检查网络连接与代理设置；稍后重试。',
  },
  'network-blocked': {
    title: '目标地址被策略拦截',
    owner: 'permission',
    action: '检查网络 allowlist；如果是内网 / 回环地址，确认策略允许。',
  },
  // ---------------------------------------------------------- 系统
  'bad-request': {
    title: '请求参数不合法',
    owner: 'user',
    action: '检查输入；错误详情里会指出具体字段。',
  },
  'internal-error': {
    title: '服务内部错误',
    owner: 'system',
    action: '重试；如果持续出现，导出审计日志并反馈。',
  },
}

/** 按 code 查错误口径；未登记的 code 回落到 `internal-error`。 */
export function describeError(code: string, message?: string): ErrorKind {
  const spec = KINDS[code]
  if (spec !== undefined) return { code, ...spec }
  return {
    code,
    title: '操作失败',
    owner: 'system',
    action: message !== undefined && message.trim().length > 0 ? '重试；如果持续出现，导出审计日志并反馈。' : '重试；如果持续出现，导出审计日志并反馈。',
  }
}

/** 全部错误口径（设置页 / 文档用）。 */
export function listErrorKinds(): ErrorKind[] {
  return Object.entries(KINDS).map(([code, spec]) => ({ code, ...spec }))
}
