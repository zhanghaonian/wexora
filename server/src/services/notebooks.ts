/**
 * Notebook 单元格模型（P2-7）。
 *
 * 之前的 `notebook_exec` 只能「跑一段代码」，没有单元格、没有状态延续：
 * 第 3 格定义的变量，第 5 格用不了。
 *
 * 这里补上 Jupyter 式的单元格模型：
 *   - 单元格 CRUD（增删改、排序）；
 *   - 执行时把「本格及之前所有格」拼成一个脚本跑，变量因此能延续；
 *   - 每格的输出、状态、耗时单独保存；
 *   - 按会话持久化到 `<dataDir>/notebooks/<sessionId>.json`。
 *
 * 为什么不用常驻内核：Python / Node 的 REPL 协议各不相同，常驻进程还要
 * 处理中断、崩溃重启、内存泄漏。拼接执行慢一点，但行为可预测、崩溃只
 * 影响当前格，对 agent 来说更好用。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { runNotebook, type NotebookResult } from './notebook.js'

export type NotebookLanguage = 'python' | 'node'

export type CellStatus = 'idle' | 'running' | 'ok' | 'error'

export interface NotebookCell {
  id: string
  source: string
  status: CellStatus
  stdout: string
  stderr: string
  durationMs: number
  exitCode: number | null
  executedAt?: number
}

export interface Notebook {
  sessionId: string
  language: NotebookLanguage
  cells: NotebookCell[]
  createdAt: number
  updatedAt: number
}

const MAX_CELLS = 200
const MAX_CELL_CHARS = 200_000

function fileOf(sessionId: string): string {
  return path.join(ensureDataDir(), 'notebooks', `${sessionId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
}

function load(sessionId: string): Notebook | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(fileOf(sessionId), 'utf8')) as Notebook
    if (typeof parsed.sessionId !== 'string' || !Array.isArray(parsed.cells)) return undefined
    return parsed
  } catch {
    return undefined
  }
}

function persist(notebook: Notebook): void {
  notebook.updatedAt = Date.now()
  safeAtomicWriteFileSync(fileOf(notebook.sessionId), JSON.stringify(notebook, null, 2), 'notebook')
}

const cache = new Map<string, Notebook>()

function getOrCreate(sessionId: string, language: NotebookLanguage): Notebook {
  const cached = cache.get(sessionId)
  if (cached !== undefined) return cached
  const existing = load(sessionId)
  if (existing !== undefined) {
    cache.set(sessionId, existing)
    return existing
  }
  const notebook: Notebook = {
    sessionId,
    language,
    cells: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  cache.set(sessionId, notebook)
  persist(notebook)
  return notebook
}

export function openNotebook(sessionId: string, language: NotebookLanguage): Notebook {
  const existing = cache.get(sessionId) ?? load(sessionId)
  if (existing !== undefined) return existing
  return getOrCreate(sessionId, language)
}

export function getNotebook(sessionId: string): Notebook | undefined {
  return cache.get(sessionId) ?? load(sessionId)
}

export function listCells(sessionId: string): NotebookCell[] {
  return getNotebook(sessionId)?.cells ?? []
}

export function addCell(sessionId: string, source: string, afterCellId?: string): NotebookCell {
  const notebook = getOrCreate(sessionId, 'python')
  if (notebook.cells.length >= MAX_CELLS) throw new Error(`单元格数量上限 ${MAX_CELLS}`)
  const cell: NotebookCell = {
    id: `cell-${randomUUID().slice(0, 8)}`,
    source: source.slice(0, MAX_CELL_CHARS),
    status: 'idle',
    stdout: '',
    stderr: '',
    durationMs: 0,
    exitCode: null,
  }
  const index = afterCellId === undefined ? -1 : notebook.cells.findIndex((item) => item.id === afterCellId)
  if (index < 0) notebook.cells.push(cell)
  else notebook.cells.splice(index + 1, 0, cell)
  persist(notebook)
  return cell
}

export function updateCell(sessionId: string, cellId: string, source: string): NotebookCell {
  const notebook = getNotebook(sessionId)
  if (notebook === undefined) throw new Error('notebook 不存在，先 open')
  const cell = notebook.cells.find((item) => item.id === cellId)
  if (cell === undefined) throw new Error(`单元格不存在：${cellId}`)
  cell.source = source.slice(0, MAX_CELL_CHARS)
  cell.status = 'idle'
  cell.stdout = ''
  cell.stderr = ''
  persist(notebook)
  return cell
}

export function removeCell(sessionId: string, cellId: string): boolean {
  const notebook = getNotebook(sessionId)
  if (notebook === undefined) return false
  const before = notebook.cells.length
  notebook.cells = notebook.cells.filter((item) => item.id !== cellId)
  if (notebook.cells.length === before) return false
  persist(notebook)
  return true
}

export function moveCell(sessionId: string, cellId: string, toIndex: number): NotebookCell {
  const notebook = getNotebook(sessionId)
  if (notebook === undefined) throw new Error('notebook 不存在，先 open')
  const index = notebook.cells.findIndex((item) => item.id === cellId)
  if (index < 0) throw new Error(`单元格不存在：${cellId}`)
  const [cell] = notebook.cells.splice(index, 1)
  const target = Math.max(0, Math.min(notebook.cells.length, toIndex))
  notebook.cells.splice(target, 0, cell as NotebookCell)
  persist(notebook)
  return cell as NotebookCell
}

/**
 * 执行一个单元格。
 *
 * 把「本格及之前所有格」按顺序拼成一个脚本，变量因此能跨格延续。
 * 只执行到本格为止——后面的格不影响当前结果。
 */
export async function runCell(
  sessionId: string,
  cellId: string,
  options?: { cwd?: string; timeoutMs?: number; workspaceRoot?: string },
): Promise<{ cell: NotebookCell; result: NotebookResult }> {
  const notebook = getNotebook(sessionId)
  if (notebook === undefined) throw new Error('notebook 不存在，先 open')
  const index = notebook.cells.findIndex((item) => item.id === cellId)
  if (index < 0) throw new Error(`单元格不存在：${cellId}`)
  const cell = notebook.cells[index] as NotebookCell
  if (cell.source.trim().length === 0) throw new Error('单元格内容为空')
  const code = notebook.cells
    .slice(0, index + 1)
    .map((item) => `${notebook.language === 'node' ? '//' : '#'} --- ${item.id} ---\n${item.source}`)
    .join('\n\n')
  cell.status = 'running'
  persist(notebook)
  const result = await runNotebook({
    language: notebook.language,
    code,
    sessionId,
    ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options?.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot }),
    ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })
  cell.stdout = result.stdout
  cell.stderr = result.stderr
  cell.durationMs = result.durationMs
  cell.exitCode = result.exitCode
  cell.status = result.exitCode === 0 && !result.timedOut ? 'ok' : 'error'
  cell.executedAt = Date.now()
  persist(notebook)
  return { cell, result }
}

/** 清空所有单元格的执行结果（保留源码）。 */
export function resetNotebook(sessionId: string): Notebook {
  const notebook = getNotebook(sessionId)
  if (notebook === undefined) throw new Error('notebook 不存在，先 open')
  for (const cell of notebook.cells) {
    cell.status = 'idle'
    cell.stdout = ''
    cell.stderr = ''
    cell.durationMs = 0
    cell.exitCode = null
    cell.executedAt = undefined
  }
  persist(notebook)
  return notebook
}

/** 删除整个 notebook。 */
export function closeNotebook(sessionId: string): boolean {
  cache.delete(sessionId)
  try {
    fs.rmSync(fileOf(sessionId), { force: true })
    return true
  } catch {
    return false
  }
}