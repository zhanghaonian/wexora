import { describe, expect, it } from 'vitest'
import {
  defaultArgsExampleForSchema,
  parseCustomToolHeaders,
  parseCustomToolRunArgs,
  validateCustomToolDraft,
} from '../../agent/tabs/custom-tool-ui-utils'
import { zh as agentZh, en as agentEn } from '../../agent/locales'

describe('自定义工具管理表单校验纯函数', () => {
  it('请求头解析严格报告坏行而不是静默丢弃', () => {
    const ok = parseCustomToolHeaders('Authorization: Bearer abc\nX-Trace: 1\n')
    expect(ok.headers).toEqual({ Authorization: 'Bearer abc', 'X-Trace': '1' })
    expect(ok.invalidLines).toEqual([])
    const bad = parseCustomToolHeaders('Good: 1\nbroken-line\n: empty-key')
    expect(bad.invalidLines).toHaveLength(2)
  })

  it('草稿校验覆盖名称、URL、Schema 与 bodyTemplate', () => {
    const valid = validateCustomToolDraft({
      name: 'my_api',
      url: 'https://api.example.com/search',
      headersText: 'X-Api: 1',
      inputSchemaText: '{"type":"object","properties":{"q":{"type":"string"}}}',
      bodyTemplate: '{"q":"{{args.q}}"}',
    })
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.value.inputSchema).toBeDefined()
      expect(valid.value.bodyTemplate).toBe('{"q":"{{args.q}}"}')
    }

    expect(validateCustomToolDraft({ name: '1bad', url: 'https://a.com', headersText: '', inputSchemaText: '', bodyTemplate: '' }).ok).toBe(false)
    expect(validateCustomToolDraft({ name: 'ok', url: 'ftp://a.com', headersText: '', inputSchemaText: '', bodyTemplate: '' }).ok).toBe(false)
    expect(validateCustomToolDraft({ name: 'ok', url: 'https://a.com', headersText: 'badline', inputSchemaText: '', bodyTemplate: '' }).ok).toBe(false)
    expect(validateCustomToolDraft({ name: 'ok', url: 'https://a.com', headersText: '', inputSchemaText: '[1,2]', bodyTemplate: '' }).ok).toBe(false)
  })

  it('试跑入参解析仅接受 JSON 对象，词条中英文齐全', () => {
    expect(parseCustomToolRunArgs('{}').ok).toBe(true)
    expect(parseCustomToolRunArgs('[1]').ok).toBe(false)
    expect(parseCustomToolRunArgs('{bad').ok).toBe(false)
    expect(JSON.parse(defaultArgsExampleForSchema({ type: 'object', properties: { q: { type: 'string' }, n: { type: 'number', default: 5 } } }))).toEqual({ q: 'demo', n: 5 })
    const newKeys = [
      'customToolListTitle',
      'customToolDeleteBtn',
      'customToolConfirmDelete',
      'customToolRunBtn',
      'customToolRunSubmit',
      'customToolBodyTemplate',
      'customToolErrInvalidHeaders',
      'customToolErrArgsJson',
    ]
    for (const k of newKeys) {
      expect((agentZh as Record<string, string>)[k]).toBeTruthy()
      expect((agentEn as Record<string, string>)[k]).toBeTruthy()
    }
  })
})
