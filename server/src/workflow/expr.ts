/**
 * 工作流表达式与插值。
 *
 * 对齐 alpha 的 workflow/expr.py：一个**受限**的只读表达式语言，用于
 * branch 条件与 `{{ }}` 插值。不做任意代码执行 —— 手写递归下降解析，
 * 只认比较 / 逻辑 / 字面量 / 变量路径 / 白名单函数。
 *
 * 支持：
 *   - 比较 == != > >= < <=、in、not in、is、is not
 *   - 逻辑 and / or / not
 *   - 字面量：字符串 / 数字 / true / false / null / 列表 / 对象
 *   - 路径：inputs.mode、nodes.fetch.output（宽容取值，缺字段得 null）
 *   - 白名单函数：len str int float bool abs min max round
 *   - 白名单方法：startswith endswith lower upper strip replace split join
 *     find count get keys values items format
 */

export type Scope = Record<string, unknown>

export class ConditionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConditionError'
  }
}

// ------------------------------------------------------------------ 词法
type Token =
  | { kind: 'num'; value: number }
  | { kind: 'str'; value: string }
  | { kind: 'name'; value: string }
  | { kind: 'op'; value: string }
  | { kind: 'eof' }

function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  let index = 0
  while (index < source.length) {
    const char = source[index]
    if (char === undefined) break
    if (/\s/.test(char)) {
      index += 1
      continue
    }
    if (char === '"' || char === "'") {
      const { value, next } = readString(source, index)
      tokens.push({ kind: 'str', value })
      index = next
      continue
    }
    if (/[0-9]/.test(char) || (char === '-' && /[0-9]/.test(source[index + 1] ?? ''))) {
      const { value, next } = readNumber(source, index)
      tokens.push({ kind: 'num', value })
      index = next
      continue
    }
    if (/[A-Za-z_]/.test(char)) {
      const { value, next } = readName(source, index)
      tokens.push({ kind: 'name', value })
      index = next
      continue
    }
    const two = source.slice(index, index + 2)
    if (['==', '!=', '>=', '<=', 'and', 'or', 'is'].includes(two) || two === 'in') {
      tokens.push({ kind: 'op', value: two })
      index += 2
      continue
    }
    if (['>', '<', '(', ')', '[', ']', '{', '}', ',', '.', ':', '+', '*', '/'].includes(char)) {
      tokens.push({ kind: 'op', value: char })
      index += 1
      continue
    }
    throw new ConditionError(`无法识别的字符：${char}`)
  }
  tokens.push({ kind: 'eof' })
  return tokens
}

function readString(source: string, start: number): { value: string; next: number } {
  const quote = source[start]
  let index = start + 1
  let value = ''
  while (index < source.length) {
    const char = source[index]
    if (char === undefined) break
    if (char === '\\') {
      const escape = source[index + 1]
      value += escape === 'n' ? '\n' : escape === 't' ? '\t' : escape ?? ''
      index += 2
      continue
    }
    if (char === quote) return { value, next: index + 1 }
    value += char
    index += 1
  }
  throw new ConditionError('字符串没有闭合')
}

function readNumber(source: string, start: number): { value: number; next: number } {
  const match = /^-?\d+(?:\.\d+)?/.exec(source.slice(start))
  if (match === null) throw new ConditionError('数字解析失败')
  return { value: Number(match[0]), next: start + match[0].length }
}

function readName(source: string, start: number): { value: string; next: number } {
  const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(start))
  if (match === null) throw new ConditionError('标识符解析失败')
  return { value: match[0], next: start + match[0].length }
}

// ------------------------------------------------------------------ 解析
const ALLOWED_FUNCTIONS: Record<string, (...args: unknown[]) => unknown> = {
  len: (value) => (typeof value === 'string' || Array.isArray(value) ? value.length : 0),
  str: (value) => String(value ?? ''),
  int: (value) => Number.parseInt(String(value), 10),
  float: (value) => Number.parseFloat(String(value)),
  bool: (value) => Boolean(value),
  abs: (value) => Math.abs(Number(value)),
  min: (...args) => Math.min(...args.map(Number)),
  max: (...args) => Math.max(...args.map(Number)),
  round: (value) => Math.round(Number(value)),
}

const ALLOWED_METHODS = new Set([
  'startswith', 'endswith', 'lower', 'upper', 'strip', 'lstrip', 'rstrip',
  'replace', 'split', 'rsplit', 'join', 'find', 'rfind', 'count', 'index',
  'isdigit', 'isalpha',  'isnumeric', 'isspace', 'get', 'keys', 'values',
  'items', 'format',
])

export function evaluateCondition(source: string, scope: Scope): unknown {
  const tokens = tokenize(source)
  let position = 0
  const peek = (): Token => tokens[position] as Token
  const next = (): Token => tokens[position++]
  const expectOp = (value: string): void => {
    const token = next()
    if (token.kind !== 'op' || token.value !== value) {
      throw new ConditionError(`期望 ${value}，得到 ${token.kind === 'eof' ? '结尾' : token.value}`)
    }
  }

  function parseExpression(): unknown {
    return parseOr()
  }

  function parseOr(): unknown {
    let left = parseAnd()
    while (isKeyword('or')) {
      next()
      const right = parseAnd()
      left = Boolean(left) || Boolean(right)
    }
    return left
  }

  function parseAnd(): unknown {
    let left = parseNot()
    while (isKeyword('and')) {
      next()
      const right = parseNot()
      left = Boolean(left) && Boolean(right)
    }
    return left
  }

  function parseNot(): unknown {
    if (isKeyword('not')) {
      next()
      return !parseNot()
    }
    return parseComparison()
  }

  function parseComparison(): unknown {
    let left = parseAdditive()
    for (;;) {
      const token = peek()
      if (token.kind === 'op' && ['==', '!=', '>', '>=', '<', '<='].includes(token.value)) {
        next()
        const right = parseAdditive()
        left = compare(token.value, left, right)
        continue
      }
      if (token.kind === 'op' && (token.value === 'in' || token.value === 'is')) {
        next()
        let negate = false
        if (isKeyword('not')) {
          next()
          negate = true
        }
        const right = parseAdditive()
        const result = contains(token.value, left, right)
        left = negate ? !result : result
        continue
      }
      if (token.kind === 'name' && (token.value === 'in' || token.value === 'is')) {
        next()
        let negate = false
        if (isKeyword('not')) {
          next()
          negate = true
        }
        const right = parseAdditive()
        const result = contains(token.value, left, right)
        left = negate ? !result : result
        continue
      }
      break
    }
    return left
  }

  function parseAdditive(): unknown {
    let left = parseMultiplicative()
    for (;;) {
      const token = peek()
      if (token.kind === 'op' && token.value === '+') {
        next()
        const right = parseMultiplicative()
        left = add(left, right)
        continue
      }
      break
    }
    return left
  }

  function parseMultiplicative(): unknown {
    let left = parseUnary()
    for (;;) {
      const token = peek()
      if (token.kind === 'op' && (token.value === '*' || token.value === '/')) {
        next()
        const right = parseUnary()
        left = token.value === '*' ? Number(left) * Number(right) : Number(left) / Number(right)
        continue
      }
      break
    }
    return left
  }

  function parseUnary(): unknown {
    const token = peek()
    if (token.kind === 'op' && token.value === '-') {
      next()
      return -Number(parseUnary())
    }
    if (isKeyword('not')) {
      next()
      return !parseUnary()
    }
    return parsePostfix()
  }

  function parsePostfix(): unknown {
    let value = parsePrimary()
    for (;;) {
      const token = peek()
      if (token.kind === 'op' && token.value === '.') {
        next()
        const name = next()
        if (name.kind !== 'name') throw new ConditionError('`.` 后期望字段名')
        if (peek().kind === 'op' && (peek() as { value: string }).value === '(') {
          // 方法调用
          if (!ALLOWED_METHODS.has(name.value)) {
            throw new ConditionError(`不允许的方法：${name.value}`)
          }
          next()
          const args = parseArgs()
          value = callMethod(value, name.value, args)
        } else {
          value = readPath(value, name.value)
        }
        continue
      }
      if (token.kind === 'op' && token.value === '(') {
        // 直接函数调用（仅名字）
        if (typeof value !== 'string' || !Object.hasOwn(ALLOWED_FUNCTIONS, value)) {
          throw new ConditionError('不允许的函数调用')
        }
        next()
        const args = parseArgs()
        value = ALLOWED_FUNCTIONS[value]?.(...args)
        continue
      }
      if (token.kind === 'op' && token.value === '[') {
        next()
        const key = parseExpression()
        expectOp(']')
        value = readPath(value, String(key))
        continue
      }
      break
    }
    return value
  }

  function parseArgs(): unknown[] {
    const args: unknown[] = []
    if (peek().kind === 'op' && (peek() as { value: string }).value === ')') {
      next()
      return args
    }
    for (;;) {
      args.push(parseExpression())
      const token = peek()
      if (token.kind === 'op' && token.value === ',') {
        next()
        continue
      }
      expectOp(')')
      break
    }
    return args
  }

  function parsePrimary(): unknown {
    const token = next()
    if (token.kind === 'num') return token.value
    if (token.kind === 'str') return token.value
    if (token.kind === 'name') {
      if (token.value === 'true') return true
      if (token.value === 'false') return false
      if (token.value === 'null' || token.value === 'none' || token.value === 'None') return null
      if (peek().kind === 'op' && (peek() as { value: string }).value === '(') {
        if (!Object.hasOwn(ALLOWED_FUNCTIONS, token.value)) {
          throw new ConditionError(`不允许的函数：${token.value}`)
        }
        next()
        const args = parseArgs()
        return ALLOWED_FUNCTIONS[token.value]?.(...args)
      }
      return readPath(scope, token.value)
    }
    if (token.kind === 'op' && token.value === '(') {
      const value = parseExpression()
      expectOp(')')
      return value
    }
    if (token.kind === 'op' && token.value === '[') {
      const items: unknown[] = []
      if (!(peek().kind === 'op' && (peek() as { value: string }).value === ']')) {
        for (;;) {
          items.push(parseExpression())
          if (peek().kind === 'op' && (peek() as { value: string }).value === ',') {
            next()
            continue
          }
          break
        }
      }
      expectOp(']')
      return items
    }
    if (token.kind === 'op' && token.value === '{') {
      const record: Record<string, unknown> = {}
      if (!(peek().kind === 'op' && (peek() as { value: string }).value === '}')) {
        for (;;) {
          const key = next()
          if (key.kind !== 'name' && key.kind !== 'str') throw new ConditionError('对象键必须是名字或字符串')
          expectOp(':')
          record[key.value] = parseExpression()
          if (peek().kind === 'op' && (peek() as { value: string }).value === ',') {
            next()
            continue
          }
          break
        }
      }
      expectOp('}')
      return record
    }
    throw new ConditionError(`意外的记号：${token.kind}`)
  }

  function isKeyword(word: string): boolean {
    const token = peek()
    return token.kind === 'name' && token.value === word
  }

  const result = parseExpression()
  if (peek().kind !== 'eof') throw new ConditionError(`表达式末尾有多余内容：${source}`)
  return result
}

// ------------------------------------------------------------------ 求值辅助
function compare(operator: string, left: unknown, right: unknown): boolean {
  switch (operator) {
    case '==':
      return looseEqual(left, right)
    case '!=':
      return !looseEqual(left, right)
    case '>':
      return Number(left) > Number(right)
    case '>=':
      return Number(left) >= Number(right)
    case '<':
      return Number(left) < Number(right)
    case '<=':
      return Number(left) <= Number(right)
    default:
      return false
  }
}

function looseEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left === 'number' && typeof right === 'string') return left === Number(right)
  if (typeof left === 'string' && typeof right === 'number') return Number(left) === right
  return false
}

function contains(operator: string, left: unknown, right: unknown): boolean {
  if (operator === 'is') return left === right
  if (typeof right === 'string') return right.includes(String(left))
  if (Array.isArray(right)) return right.some((item) => looseEqual(item, left))
  if (typeof right === 'object' && right !== null) return Object.prototype.hasOwnProperty.call(right, String(left))
  return false
}

function add(left: unknown, right: unknown): unknown {
  if (typeof left === 'string' || typeof right === 'string') return String(left ?? '') + String(right ?? '')
  if (Array.isArray(left) && Array.isArray(right)) return [...left, ...right]
  return Number(left) + Number(right)
}

function readPath(root: unknown, key: string): unknown {
  if (typeof root !== 'object' || root === null) return null
  const value = (root as Record<string, unknown>)[key]
  return value === undefined ? null : value
}

function callMethod(target: unknown, name: string, args: unknown[]): unknown {
  if (target === null || target === undefined) return null
  switch (name) {
    case 'lower':
      return String(target).toLowerCase()
    case 'upper':
      return String(target).toUpperCase()
    case 'strip':
      return String(target).trim()
    case 'lstrip':
      return String(target).trimStart()
    case 'rstrip':
      return String(target).trimEnd()
    case 'startswith':
      return String(target).startsWith(String(args[0] ?? ''))
    case 'endswith':
      return String(target).endsWith(String(args[0] ?? ''))
    case 'replace':
      return String(target).split(String(args[0] ?? '')).join(String(args[1] ?? ''))
    case 'split':
      return String(target).split(String(args[0] ?? ''))
    case 'rsplit':
      return String(target).split(String(args[0] ?? '')).reverse()
    case 'join':
      return (target as unknown[]).map((item) => String(item)).join(String(args[0] ?? ''))
    case 'find':
      return String(target).indexOf(String(args[0] ?? ''))
    case 'rfind':
      return String(target).lastIndexOf(String(args[0] ?? ''))
    case 'count':
      return String(target).split(String(args[0] ?? '')).length - 1
    case 'index':
      return String(target).indexOf(String(args[0] ?? ''))
    case 'isdigit':
      return /^\d+$/.test(String(target))
    case 'isalpha':
      return /^[A-Za-z]+$/.test(String(target))
    case 'isnumeric':
      return /^\d+(\.\d+)?$/.test(String(target))
    case 'isspace':
      return /^\s+$/.test(String(target))
    case 'keys':
      return typeof target === 'object' ? Object.keys(target) : []
    case 'values':
      return typeof target === 'object' ? Object.values(target) : []
    case 'items':
      return typeof target === 'object' ? Object.entries(target) : []
    case 'get':
      return readPath(target, String(args[0] ?? ''))
    case 'format':
      return String(target).replace(/\{(\w*)\}/g, (_match, key: string) => String(args[Number(key) ?? 0] ?? key))
    default:
      throw new ConditionError(`不允许的方法：${name}`)
  }
}

// ------------------------------------------------------------------ 插值
/** 把 `{{ expr }}` 插值成求值结果（结果转字符串；null → 空串）。 */
export function interpolate(template: string, scope: Scope): string {
  if (typeof template !== 'string') return String(template ?? '')
  return template.replace(/\{\{([\s\S]*?)\}\}/g, (_match, expression: string) => {
    const value = evaluateCondition(expression.trim(), scope)
    if (value === null || value === undefined) return ''
    if (typeof value === 'object') return JSON.stringify(value)
    return String(value)
  })
}

/** 深度插值：对象/数组里的字符串都过一遍。 */
export function interpolateDeep<T>(value: T, scope: Scope): T {
  if (typeof value === 'string') return interpolate(value, scope) as unknown as T
  if (Array.isArray(value)) return value.map((item) => interpolateDeep(item, scope)) as unknown as T
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) result[key] = interpolateDeep(item, scope)
    return result as unknown as T
  }
  return value
}
