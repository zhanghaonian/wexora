import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SCHEMA_VERSION, TASK_SCOPE_MIGRATIONS, migrateFile, withSchemaVersion, type Migration } from '../src/store/schema.js'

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

describe('TASK_SCOPE_MIGRATIONS（A-9 任务域显式 scope 迁移）', () => {
  it('为 items / tasks / crossSession / boards 补齐 scope，保留已有 scope 与非对象项，并落盘版本号', () => {
    const file = path.join(dir, 'tasks-v0.json')
    fs.writeFileSync(
      file,
      JSON.stringify({
        items: [{ id: 'i1' }, { id: 'i2', scope: 'keep' }, null, 42, ['arr']],
        tasks: [{ id: 't1', workspaceId: 'ws-1' }, { id: 't2' }],
        crossSession: [{ id: 'c1' }],
        boards: {
          b1: { workspaceId: 'ws-2', tasks: [{ id: 'bt1' }, { id: 'bt2', scope: 'custom' }] },
          b2: { title: 'no tasks' },
          b3: null,
        },
        extra: 'untouched',
      }),
    )
    const res = migrateFile(file, TASK_SCOPE_MIGRATIONS, () => ({}))
    expect(res.migrated).toBe(true)
    expect(res.fromVersion).toBe(0)
    expect(res.data._schemaVersion).toBe(1)
    const d = res.data as Record<string, any>
    expect(d.items[0].scope).toBe('bot')
    expect(d.items[1].scope).toBe('keep')
    expect(d.items[2]).toBeNull()
    expect(d.items[3]).toBe(42)
    expect(d.items[4]).toEqual(['arr'])
    expect(d.tasks[0].scope).toBe('workspace')
    expect(d.tasks[1].scope).toBe('session')
    expect(d.crossSession[0].scope).toBe('global')
    expect(d.boards.b1.tasks[0].scope).toBe('workspace')
    expect(d.boards.b1.tasks[1].scope).toBe('custom')
    expect(d.boards.b2).toEqual({ title: 'no tasks' })
    expect(d.boards.b3).toBeNull()
    expect(d.extra).toBe('untouched')
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(persisted._schemaVersion).toBe(1)

    // 非数组字段原样保留；再次迁移幂等不再重写
    const file2 = path.join(dir, 'tasks-empty.json')
    fs.writeFileSync(file2, JSON.stringify({ items: 'none', boards: [] }))
    const res2 = migrateFile(file2, TASK_SCOPE_MIGRATIONS, () => ({}))
    expect(res2.data.items).toBe('none')
    const again = migrateFile(file2, TASK_SCOPE_MIGRATIONS, () => ({}))
    expect(again.migrated).toBe(false)
  })
})