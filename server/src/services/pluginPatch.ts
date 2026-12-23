/**
 * bundle patch 解析（`dsh.bundle.patch` 指向的 cordis.patch.yml）与宿主行表。
 *
 * 框架的插件模型是「装包 → 应用 patch」。patch 顶层是数组，每项两种形态：
 *   - `{ insert: [EntryOptions, …] }`：往当前树里追加行；
 *   - `{ id, name?, config?, disabled?, inject? }`：按 id 定位已有行做覆盖
 *     （框架语义：整个 `config` 被替换；同一行被多层 patch 命中时后者覆盖前者）。
 *
 * 这里实现同一套语义的行表（`HostEntryTable`），并支持 `!!js` 表达式（求值
 * 作用域与框架 loader 一致：process / require / baseUrl / ctx / `dshHomePath`）。
 *
 * 与框架的差异：不实现 `group`（嵌套子树）与 `isolate`（依赖拦截域）；命中这些
 * 形态时如实记为不支持，而不是静默做错。
 */
import vm from 'node:vm'
import yaml from 'js-yaml'

/** `!!js <expr>` 解析后的占位对象。 */
export interface JsExpression {
  __wexoraJs: string
}

export interface PatchRow {
  id: string
  name?: string
  config?: unknown
  inject?: unknown
  disabled?: unknown
  group?: unknown
}

export interface PatchEntry {
  insert?: PatchRow[]
  id?: string
  name?: string
  config?: unknown
  inject?: unknown
  disabled?: unknown
  group?: unknown
}

/** 行表中的一行（未求值的原始配置）。 */
export interface LoaderRow {
  id: string
  name: string
  config: unknown
  inject: unknown
  disabled: unknown
  /** 贡献这行的 patch 来源（`dsh-base` 或插件 id），用于启用 / 卸载时回退。 */
  source: string
  seq: number
}

const JS_TYPE = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  construct: (data: string): JsExpression => ({ __wexoraJs: data }),
})
const PATCH_SCHEMA = yaml.DEFAULT_SCHEMA.extend([JS_TYPE])

export function parsePluginPatch(text: string): PatchEntry[] {
  const loaded = (yaml.load as any)(text, { schema: PATCH_SCHEMA }) as unknown
  if (!Array.isArray(loaded)) return []
  return loaded.filter((row): row is PatchEntry => typeof row === 'object' && row !== null)
}

function isJsExpression(value: unknown): value is JsExpression {
  return typeof value === 'object' && value !== null && typeof (value as JsExpression).__wexoraJs === 'string'
}

/**
 * 宿主行表：按 patch 应用顺序保存行，支持 insert 追加、按 id 覆盖、按来源回退。
 * 多层 patch 叠加时，后应用的覆盖先应用的（框架的「last write winning」）。
 */
export class HostEntryTable {
  private rows = new Map<string, LoaderRow>()
  private nextSeq = 0

  clear(): void {
    this.rows.clear()
    this.nextSeq = 0
  }

  /**
   * 应用一份 patch。
   * @returns 统计：新增 / 覆盖 / 定位不到目标的覆盖（ignored）。
   */
  apply(entries: readonly PatchEntry[], source: string): {
    added: number
    updated: number
    ignored: string[]
  } {
    let added = 0
    let updated = 0
    const ignored: string[] = []
    for (const entry of entries) {
      if (entry.group !== undefined) {
        ignored.push(`group 形态（Wexora 不支持嵌套子树）`)
        continue
      }
      if (entry.insert !== undefined) {
        for (const row of entry.insert) {
          if (typeof row.id !== 'string' || row.id.length === 0) {
            ignored.push('insert 行缺少 id')
            continue
          }
          if (this.rows.has(row.id)) {
            // 后装插件覆盖先装插件是框架语义，但要让 UI 能看到谁覆盖谁。
            ignored.push(`行 ${row.id} 被来源 ${source} 覆盖`)
            updated += 1
          } else {
            added += 1
          }
          this.upsert(row.id, row, source)
        }
        continue
      }
      if (typeof entry.id !== 'string' || entry.id.length === 0) continue
      const existing = this.rows.get(entry.id)
      if (existing === undefined) {
        // 覆盖一个尚不存在的行：框架会报错；这里若给了 name 就当 insert 处理，
        // 否则记为定位不到。
        if (typeof entry.name === 'string' && entry.name.length > 0) {
          this.upsert(entry.id, entry, source)
          added += 1
        } else {
          ignored.push(entry.id)
        }
        continue
      }
      // 覆盖：只更新显式给出的字段；config 整体替换（框架语义）。
      const next: LoaderRow = {
        id: existing.id,
        name: typeof entry.name === 'string' ? entry.name : existing.name,
        config: entry.config !== undefined ? entry.config : existing.config,
        inject: entry.inject !== undefined ? entry.inject : existing.inject,
        disabled: entry.disabled !== undefined ? entry.disabled : existing.disabled,
        source,
        seq: existing.seq,
      }
      this.rows.set(entry.id, next)
      updated += 1
    }
    return { added, updated, ignored }
  }

  private upsert(id: string, row: PatchRow | PatchEntry, source: string): void {
    const existing = this.rows.get(id)
    const seq = existing?.seq ?? this.nextSeq++
    this.rows.set(id, {
      id,
      name: typeof row.name === 'string' ? row.name : '',
      config: row.config,
      inject: row.inject,
      disabled: row.disabled,
      source,
      seq,
    })
  }

  /** 按插入顺序列出全部行。 */
  list(): LoaderRow[] {
    return [...this.rows.values()].sort((a, b) => a.seq - b.seq)
  }

  get(id: string): LoaderRow | undefined {
    return this.rows.get(id)
  }

  /** 移除某来源贡献的所有行，返回被移除的行 id（用于卸载 / 重装回退）。 */
  removeSource(source: string): string[] {
    const removed: string[] = []
    for (const [id, row] of [...this.rows.entries()]) {
      if (row.source === source) {
        this.rows.delete(id)
        removed.push(id)
      }
    }
    return removed
  }
}

/**
 * `!!js` 表达式的危险标识符：插件 bundle 来自外部市场，裸 `new Function`
 * 让恶意包在服务端拿到 process / require，等同 RCE。这里做词法白名单，
 * 命中即拒绝求值（返回占位对象），不试图"沙箱化"任意 JS。
 */
const JS_DENY_TOKENS = [
  'process', 'require', 'global', 'globalThis', 'module', 'exports',
  'constructor', '__proto__', 'prototype', 'eval', 'Function',
  'import', 'fetch', 'XMLHttpRequest', 'WebAssembly', 'Reflect', 'Object',
  'window', 'document', 'setTimeout', 'setInterval', 'Promise',
  // 宿主上下文 / 全局构造器：补丁表达式只应做 dshHomePath 之类的取值，
  // 不应能拿到 cordis ctx、Buffer、URL、crypto 等逃生口。
  'ctx', 'arguments', 'this', 'Proxy', 'Buffer', 'URL', 'URLSearchParams',
  'TextEncoder', 'TextDecoder', 'crypto', 'performance', 'queueMicrotask',
  'console', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt',
  'Date', 'RegExp', 'Error', 'Map', 'Set', 'JSON', 'Math', 'Intl',
  'ArrayBuffer', 'DataView', 'Uint8Array', 'Int8Array', 'Float32Array',
  'Float64Array', 'structuredClone', 'atob', 'btoa',
]

/** 词法白名单：只允许成员访问、字符串/数字、三元、常见运算符与白名单标识符。 */
function jsExpressionAllowed(expression: string, scope: Record<string, unknown>): boolean {
  const source = expression.trim()
  if (source.length === 0 || source.length > 2_000) return false
  // 模板字符串会把 `${…}` 里的标识符从下面的词法扫描中“藏”起来（字符串
  // 剥离会把整个模板替换成 ""），而 vm 上下文里又有 process / require，
  // 等于绕过白名单。补丁表达式不需要模板字符串，直接拒绝。
  if (source.includes('`') || source.includes('${')) return false
  // 先把字符串字面量挖掉（字符串内容里出现 process 等词是合法的）。
  const withoutStrings = source.replace(/(['"])(?:\\.|(?!\1)[^\\])*\1/g, '""')
  if (/[;{}]|\/\/[^\n]*|\/\*/.test(withoutStrings)) return false // 语句 / 注释 / 正则
  if (/=>/.test(withoutStrings)) return false // 箭头函数
  if (/\b(?:new|typeof|instanceof|delete|void|await|yield|in|of)\b/.test(withoutStrings)) return false
  for (const token of JS_DENY_TOKENS) {
    if (new RegExp(`\\b${token}\\b`).test(withoutStrings)) return false
  }
  // 剩余标识符必须是 scope 提供的键（`dshHomePath` 等）。
  for (const match of withoutStrings.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) {
    const name = match[0] as string
    if (!Object.prototype.hasOwnProperty.call(scope, name) && !/^(?:true|false|null|undefined|NaN|Infinity)$/.test(name)) {
      return false
    }
  }
  return true
}

/**
 * 递归求值 `!!js`。作用域与框架 loader 的表达式一致（可注入 `dshHomePath` 等）。
 * 求值失败 / 含危险标识符时不抛整包失败，留下占位对象由插件自行处理。
 */
export function evaluateValue(
  value: unknown,
  scope: Record<string, unknown>,
): unknown {
  if (isJsExpression(value)) {
    const expression = value.__wexoraJs
    if (typeof expression !== 'string' || !jsExpressionAllowed(expression, scope)) return value
    try {
      // 用 vm 新上下文而不是宿主作用域里的 new Function：表达式拿不到
      // 宿主全局，且禁止在上下文里再生成字符串代码（eval / new Function）。
      const context = vm.createContext(
        { ...scope },
        { name: 'wexora-plugin-expr', codeGeneration: { strings: false, wasm: false } },
      )
      return vm.runInContext(`("use strict", (${expression}))`, context, { timeout: 1_000 })
    } catch {
      return value
    }
  }
  if (Array.isArray(value)) return value.map((item) => evaluateValue(item, scope))
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) out[key] = evaluateValue(item, scope)
    return out
  }
  return value
}
