/**
 * 设置命名空间的 schema 线格式（Schemastery 的 `toJSON()` 信封）。
 *
 * 宿主的 `settings.describe` 把每个命名空间的 schema 序列化成
 * `{ uid, refs }`：`refs` 是「uid -> 节点」的平表，节点之间用 uid 相互引用。
 * 客户端的 `settingsSchema.rehydrate()` 把它还原成可遍历的 schema 树，
 * 设置页靠 `nodeAtPath` 定位「提供方 profile」这类路径。
 *
 * 之前后端直接扔普通 JSON Schema（`{type:'object', properties:{...}}`），
 * 还原出来的树没有 `dict`，`nodeAtPath(['providers','longcat'])` 恒为
 * undefined —— 模型页因此报 `unresolvable settings path`，整页退化成
 * 「添加提供方」的空壳。这里按框架的线格式自己拼一份，不引入额外依赖。
 */

export type SchemaNode =
  | { type: 'object'; dict?: Record<string, SchemaNode>; meta?: Record<string, unknown> }
  | { type: 'dict'; inner: SchemaNode; sKey?: SchemaNode; meta?: Record<string, unknown> }
  | { type: 'array'; inner: SchemaNode; meta?: Record<string, unknown> }
  | { type: 'union'; list: SchemaNode[]; meta?: Record<string, unknown> }
  | { type: 'const'; value: unknown; meta?: Record<string, unknown> }
  | { type: 'string'; meta?: Record<string, unknown> }
  | { type: 'number'; meta?: Record<string, unknown> }
  | { type: 'boolean'; meta?: Record<string, unknown> }

export interface SchemaEnvelope {
  uid: number
  refs: Record<string, unknown>
}

/** 常用叶子节点。 */
export const leaves = {
  string: (): SchemaNode => ({ type: 'string', meta: {} }),
  number: (meta: Record<string, unknown> = {}): SchemaNode => ({ type: 'number', meta }),
  boolean: (): SchemaNode => ({ type: 'boolean', meta: {} }),
  const: (value: unknown): SchemaNode => ({ type: 'const', value, meta: { required: true } }),
}

/**
 * 把节点树编译成 `{uid, refs}`。
 *
 * 同一节点只编一次（按对象标识去重），与 Schemastery 的 refs 去重一致；
 * uid 从 1 起，0 留给「根」之前的占位，避免与客户端的索引假设冲突。
 */
export function compileSchema(root: SchemaNode): SchemaEnvelope {
  const refs: Record<string, unknown> = {}
  let next = 1

  const visit = (node: SchemaNode): number => {
    const id = next
    next += 1
    const record: Record<string, unknown> = { type: node.type, ...(node.meta ?? {}) }
    refs[String(id)] = record
    if (node.type === 'object') {
      const dict: Record<string, unknown> = {}
      for (const [key, child] of Object.entries(node.dict ?? {})) dict[key] = visit(child)
      record.dict = dict
    } else if (node.type === 'dict') {
      record.inner = visit(node.inner)
      record.sKey = visit(node.sKey ?? leaves.string())
    } else if (node.type === 'array') {
      record.inner = visit(node.inner)
    } else if (node.type === 'union') {
      record.list = node.list.map((child) => visit(child))
    } else if (node.type === 'const') {
      record.value = node.value
    }
    return id
  }

  const uid = visit(root)
  return { uid, refs }
}

// ------------------------------------------------------------------ 常用构造

export function objectNode(dict: Record<string, SchemaNode> = {}): SchemaNode {
  return { type: 'object', dict, meta: { default: {} } }
}

export function dictNode(inner: SchemaNode): SchemaNode {
  return { type: 'dict', inner, sKey: leaves.string(), meta: { default: {} } }
}

export function arrayNode(inner: SchemaNode): SchemaNode {
  return { type: 'array', inner, meta: { default: [] } }
}

export function unionNode(list: SchemaNode[]): SchemaNode {
  return { type: 'union', list, meta: {} }
}
