/**
 * 敏感信息脱敏：工具结果 / 工具入参 / 审批快照在落库、广播、回灌模型前
 * 先过一遍，避免 API Key、Bearer token、私钥等被写进 sessions.json、
 * 事件流或 UI。
 *
 * 设计取舍：
 *   - 只匹配高置信度的模式（带明确前缀的 key、Authorization 头、PEM 块、
 *     JWT、常见赋值），不做“看起来像秘密”的模糊匹配，避免把正常代码
 *     （例如 `const token = getUserToken()`）误伤。
 *   - 替换为 `[REDACTED]`，保留原文长度信息对调试没用，反而可能泄露。
 *   - 对对象做深拷贝式脱敏，不修改调用方传入的原对象。
 */

const REDACTED = '[REDACTED]'

/** 高置信度秘密模式。顺序不重要，逐个替换。 */
const PATTERNS: ReadonlyArray<{ re: RegExp; replacement: string }> = [
  // OpenAI / Anthropic / 兼容网关的 sk-* key
  { re: /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/g, replacement: REDACTED },
  // GitHub / GitLab / Slack 等常见 token 前缀
  { re: /\b(?:gh[pousr]|glpat|gitlab|slack|xox[baprs])[-_][A-Za-z0-9_-]{16,}\b/g, replacement: REDACTED },
  // AWS access key id
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replacement: REDACTED },
  // Google API key
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/g, replacement: REDACTED },
  // Bearer / Basic authorization 头
  { re: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi, replacement: `$1 ${REDACTED}` },
  // JWT（三段 base64url）
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replacement: REDACTED },
  // PEM 私钥整块
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: `-----BEGIN PRIVATE KEY-----\n${REDACTED}\n-----END PRIVATE KEY-----`,
  },
  // 常见赋值：api_key=... / password: "..." / secret=...
  {
    re: /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret)\b(\s*[:=]\s*)(["']?)([A-Za-z0-9._~+/=-]{12,})\3/gi,
    replacement: `$1$2$3${REDACTED}$3`,
  },
]

/** 脱敏一段文本；非字符串原样返回。 */
export function redactSecrets(value: string): string {
  let out = value
  for (const { re, replacement } of PATTERNS) out = out.replace(re, replacement)
  return out
}

/**
 * 深脱敏任意 JSON 值：字符串走 `redactSecrets`，数组/对象递归，
 * 其他类型原样返回。不会修改入参。
 */
const SENSITIVE_FIELD_KEY =
  /^(password|passwd|secret|api_?key|access_?token|refresh_?token|auth_?token|client_?secret|private_?key|authorization|credential|token|signing_?secret|encrypt_?key|webhook_?secret)$/

/** 精确按字段名判断（camelCase 转 snake_case 后匹配，不误伤 tokenCount / tokensUsed 等计数字段）。 */
function isSensitiveFieldKey(key: string): boolean {
  const normalized = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]/g, '_')
    .toLowerCase()
  return SENSITIVE_FIELD_KEY.test(normalized)
}

export function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactSecrets(value)
  if (Array.isArray(value)) return value.map((item) => redactValue(item))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      // 值级模式优先（先递归走 redactSecrets 的高置信度规则），同时对敏感键名下的
      // 短口令（如 password: 'hunter2hunter2'，值本身没有 password= 前缀）按键名兜底。
      out[key] = typeof item === 'string' && isSensitiveFieldKey(key) ? REDACTED : redactValue(item)
    }
    return out
  }
  return value
}

/** 脱敏后序列化（失败回退 String）。 */
export function redactJson(value: unknown): string {
  try {
    return JSON.stringify(redactValue(value))
  } catch {
    return redactSecrets(String(value))
  }
}
