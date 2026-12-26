/**
 * 自定义斜杠命令管理弹窗用的纯预览与输入工具（与后端 customCommands.ts 渲染规则保持一致）。
 */

export interface CustomCommandFileItem {
  name: string
  description: string
  argumentHint: string
  scope: 'user' | 'project'
  path: string
  body: string
  shadowedByProject: boolean
}

export function renderCustomCommandPreview(template: string, rawArgs: string): string {
  const args = String(rawArgs ?? '').trim()
  const tokens = args.length > 0 ? args.split(/\s+/u) : []
  const hasPlaceholder = /\$ARGUMENTS|\{\{\s*args\s*\}\}|\$[1-9]/u.test(template)
  let out = String(template ?? '')
  out = out.replace(/\$([1-9])/g, (_m, idx: string) => tokens[Number(idx) - 1] ?? '')
  out = out.replace(/\$ARGUMENTS|\{\{\s*args\s*\}\}/g, args)
  if (!hasPlaceholder && args.length > 0) out = `${out.trim()}\n\n${args}`
  return out.trim()
}
