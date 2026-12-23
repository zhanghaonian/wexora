import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SCHEMA_VERSION, migrateFile, withSchemaVersion, type Migration } from '../src/store/schema.js'

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-schema-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('migrateFile', () => {
  it('文件不存在时返回空对象', () => {
    const result = migrateFile(path.join(dir, 'missing.json'), [], () => ({ items: [] }))
    expect(result.data).toEqual({ items: [] })
    expect(result.migrated).toBe(false)
  })

  it('坏 JSON 返回空对象而不是抛错', () => {
    const file = path.join(dir, 'bad.json')
    fs.writeFileSync(file, '{not json', 'utf8')
    const result = migrateFile(file, [], () => ({ items: [] }))
    expect(result.data).toEqual({ items: [] })
  })

  it('无迁移时原样返回', () => {
    const file = path.join(dir, 'plain.json')
    fs.writeFileSync(file, JSON.stringify({ items: [1] }), 'utf8')
    const result = migrateFile(file, [], () => ({ items: [] }))
    expect(result.data).toEqual({ items: [1] })
    expect(result.migrated).toBe(false)
  })

  it('按版本链迁移并写回', () => {
    const file = path.join(dir, 'v0.json')
    fs.writeFileSync(file, JSON.stringify({ items: [1] }), 'utf8')
    const migrations: Migration[] = [
      { from: 0, to: 1, run: (data) => ({ ...data, added: 'x' }) },
      { from: 1, to: 2, run: (data) => ({ ...data, added2: true }) },
    ]
    const result = migrateFile(file, migrations, () => ({}))
    expect(result.migrated).toBe(true)
    expect(result.fromVersion).toBe(0)
    expect(result.toVersion).toBe(2)
    expect(result.data).toMatchObject({ items: [1], added: 'x', added2: true, _schemaVersion: 2 })
    // 落盘后再次读取不应重复迁移。
    const again = migrateFile(file, migrations, () => ({}))
    expect(again.migrated).toBe(false)
    expect(again.toVersion).toBe(2)
  })

  it('迁移抛错时不写回', () => {
    const file = path.join(dir, 'boom.json')
    const original = JSON.stringify({ items: [1] })
    fs.writeFileSync(file, original, 'utf8')
    const result = migrateFile(
      file,
      [{ from: 0, to: 1, run: () => { throw new Error('boom') } }],
      () => ({}),
    )
    expect(result.error).toBe('boom')
    expect(result.migrated).toBe(false)
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
  })

  it('迁移链断裂时报错', () => {
    const file = path.join(dir, 'gap.json')
    fs.writeFileSync(file, JSON.stringify({ _schemaVersion: 0 }), 'utf8')
    const result = migrateFile(
      file,
      [
        { from: 0, to: 1, run: (data) => data },
        { from: 5, to: 6, run: (data) => data },
      ],
      () => ({}),
    )
    expect(result.error).toContain('迁移链断裂')
  })

  it('已到最新版本时不写回', () => {
    const file = path.join(dir, 'latest.json')
    fs.writeFileSync(file, JSON.stringify({ _schemaVersion: 2, items: [] }), 'utf8')
    const result = migrateFile(
      file,
      [{ from: 0, to: 1, run: (data) => data }],
      () => ({}),
    )
    expect(result.migrated).toBe(false)
    expect(result.toVersion).toBe(2)
  })
})

describe('withSchemaVersion', () => {
  it('写入当前版本号', () => {
    expect(withSchemaVersion({ a: 1 })).toEqual({ a: 1, _schemaVersion: SCHEMA_VERSION })
  })
})