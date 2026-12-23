/**
 * 工具子进程的环境变量白名单（P0-5）。
 *
 * 背景：`run_command` / `job_start` 之前直接 `{ ...process.env, ...env }`，
 * 等于把主进程的全部环境变量交给每一次命令执行。用户很可能把 API Key、
 * 代理凭据、CI token 放在环境变量里，agent 一条 `env` 就能读走。
 *
 * 做法：只透传「让命令能正常跑起来」所必需的变量，其余一律丢弃。
 * 需要额外变量的场景有两条显式路径：
 *   1. 工具入参 `env`（模型显式声明，会写进审批内容）；
 *   2. 用户设置 `WEXORA_TOOL_ENV_ALLOW`（逗号分隔的变量名，用于放行
 *      自家工具链确实需要的变量，例如 `MY_CLI_HOME`）。
 *
 * 注意：Windows 的环境变量名大小写不敏感，这里统一按大写匹配。
 */

/** 放行清单：路径 / 临时目录 / 用户身份 / 区域 / 架构。 */
const ALLOWED = new Set([
  // 可执行文件查找
  'PATH',
  'PATHEXT',
  'COMSPEC',
  // Windows 系统根与盘符
  'WINDIR',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'OS',
  // 临时目录
  'TEMP',
  'TMP',
  // 用户身份与主目录
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'USERNAME',
  'USERDOMAIN',
  'COMPUTERNAME',
  // 区域 / 时区 / 代码页
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  // 架构
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_ARCHITEW6432',
  'NUMBER_OF_PROCESSORS',
  // 公共目录（部分工具链会读）
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'PROGRAMDATA',
  'APPDATA',
  'LOCALAPPDATA',
  'PUBLIC',
  'ALLUSERSPROFILE',
])

/** 无论如何都不放行：内部变量与明显的秘密。 */
const DENY_PATTERNS: RegExp[] = [
  /^WEXORA_/, // 内部配置（数据目录、开关、E2E 后门）
  /^ELECTRON_/, // ELECTRON_RUN_AS_NODE 等
  /^NODE_OPTIONS$/,
  /^NODE_PATH$/,
  /(^|_)(API_?KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_?KEY|CREDENTIAL|AUTH_?TOKEN|BEARER)(_|$)/i,
  /(^|_)(ACCESS_?KEY|SECRET_?KEY|CLIENT_?SECRET|REFRESH_?TOKEN|SESSION_?KEY)(_|$)/i,
]

/** 用户显式放行的变量名（大写）。 */
function userAllowed(): Set<string> {
  const raw = process.env.WEXORA_TOOL_ENV_ALLOW
  if (raw === undefined || raw.length === 0) return new Set()
  const result = new Set<string>()
  for (const name of raw.split(/[,;]/)) {
    const trimmed = name.trim().toUpperCase()
    if (trimmed.length > 0) result.add(trimmed)
  }
  return result
}

/** 判断某个变量名是否被拒绝（即使它在放行清单里）。 */
export function isToolEnvDenied(name: string): boolean {
  const upper = name.toUpperCase()
  return DENY_PATTERNS.some((pattern) => pattern.test(upper))
}

/**
 * 构造工具子进程的环境变量。
 *
 * 只包含放行清单中的变量；`WEXORA_TOOL_ENV_ALLOW` 可追加。
 * 不读取 `process.env` 的其余部分。
 */
export function buildToolEnv(): Record<string, string> {
  const extra = userAllowed()
  const result: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    const upper = name.toUpperCase()
    if (!ALLOWED.has(upper) && !extra.has(upper)) continue
    if (isToolEnvDenied(name)) continue
    result[name] = value
  }
  return result
}

/**
 * 合并工具入参里的自定义 env。
 *
 * 入参 env 是模型显式声明的，允许覆盖白名单变量（例如设置 `NODE_ENV`），
 * 但**不允许**注入被拒绝的变量名——否则等于绕过白名单。
 */
export function mergeToolEnv(
  base: Record<string, string>,
  extra: Record<string, string> | undefined,
): Record<string, string> {
  if (extra === undefined) return base
  const result = { ...base }
  for (const [name, value] of Object.entries(extra)) {
    if (isToolEnvDenied(name)) continue
    result[name] = value
  }
  return result
}