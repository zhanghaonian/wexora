import { describe, expect, it } from 'vitest'
import { matchesType, validateSchemaShape, validateToolArgs } from '../src/tools/schema.js'

describe('类型匹配', () => {
  it('基本类型', () => {
    expect(matchesType('x', 'string')).toBe(true)
    expect(matchesType(1, 'number')).toBe(true)
    expect(matchesType(1.5, 'integer')).toBe(false)
    expect(matchesType(2, 'integer')).toBe(true)
    expect(matchesType(true, 'boolean')).toBe(true)
    expect(matchesType([], 'array')).toBe(true)
    expect(matchesType({}, 'object')).toBe(true)
    expect(matchesType(null, 'object')).toBe(false)
    expect(matchesType(null, 'null')).toBe(true)
  })

  it('未知类型放行（不误伤）', () => {
    expect(matchesType('x', 'unknown-type')).toBe(true)
  })
})

describe('入参校验', () => {
  const schema = {
    type: 'object',
    required: ['name'],
    properties: {
      name: { type: 'string' },
      count: { type: 'integer' },
      mode: { type: 'string', enum: ['a', 'b'] },
      nested: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      tags: { type: 'array', items: { type: 'string' } },
    },
  }

  it('合法入参通过', () => {
    expect(validateToolArgs(schema, { name: 'x', count: 1, mode: 'a', nested: { id: 'y' }, tags: ['t'] })).toBeUndefined()
  })

  it('缺必填字段', () => {
    expect(validateToolArgs(schema, {})).toContain('name')
  })

  it('类型不符', () => {
    expect(validateToolArgs(schema, { name: 1 })).toContain('string')
    expect(validateToolArgs(schema, { name: 'x', count: 1.5 })).toContain('integer')
  })

  it('枚举越界', () => {
    expect(validateToolArgs(schema, { name: 'x', mode: 'c' })).toContain('允许范围')
  })

  it('嵌套对象递归校验', () => {
    expect(validateToolArgs(schema, { name: 'x', nested: {} })).toContain('nested')
    expect(validateToolArgs(schema, { name: 'x', nested: { id: 1 } })).toContain('nested')
  })

  it('数组元素类型校验', () => {
    expect(validateToolArgs(schema, { name: 'x', tags: ['a', 1] })).toContain('第 1 项')
  })

  it('非 object schema 直接放行', () => {
    expect(validateToolArgs({ type: 'string' }, {})).toBeUndefined()
  })
})

describe('schema 形状校验', () => {
  it('合法 schema 通过', () => {
    expect(validateSchemaShape({ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] })).toBeUndefined()
  })

  it('空 schema 通过', () => {
    expect(validateSchemaShape(undefined)).toBeUndefined()
    expect(validateSchemaShape({})).toBeUndefined()
  })

  it('非对象被拒', () => {
    expect(validateSchemaShape('nope')).toContain('必须是对象')
    expect(validateSchemaShape([])).toContain('必须是对象')
  })

  it('未知 type 被拒', () => {
    expect(validateSchemaShape({ type: 'strin' })).toContain('未知')
  })

  it('required 非数组被拒', () => {
    expect(validateSchemaShape({ type: 'object', required: 'a' })).toContain('required')
  })

  it('required 含非字符串被拒', () => {
    expect(validateSchemaShape({ type: 'object', required: [1] })).toContain('只能包含字符串')
  })

  it('properties 非对象被拒', () => {
    expect(validateSchemaShape({ type: 'object', properties: [] })).toContain('properties')
  })

  it('嵌套属性递归校验', () => {
    expect(validateSchemaShape({ type: 'object', properties: { a: { type: 'nope' } } })).toContain('properties.a')
  })
})