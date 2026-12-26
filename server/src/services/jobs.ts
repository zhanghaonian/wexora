/**
 * 后台任务（jobs）域：起进程、收输出、停止。
 *
 * 对齐 alpha 的 jobs.py：
 *   - 环形缓冲 + 落盘日志（超长截断）；
 *   - 读接口支持 tail 与 since_offset（绝对偏移）；
 *   - 终态：finished / failed / stopped / timeout；
 *   - 停止杀整棵进程树（Windows 用 taskkill /T）。
 *
 * 与 alpha 一样，HTTP 层只暴露列表 / 输出 / 停止；「按命令启动」走工具审批，
 * 由 agent 的 job_start 工具调用 start()。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { ensureDataDir } from '../store/paths.js'
import { decodeConsoleOutput } from '../utils/console-output.js'
import { buildToolEnv } from './toolEnv.js'
import { requireSandboxHelper, sandboxWriteArgs, toolSandboxEnabled } from '../sandbox/helper.js'
import { sandboxArgvFor, sandboxHelperArgs, shellSpawnCommand, type ShellKind } from '../utils/shell.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { getSessionAccessMode, getSessionSandbox } from './toolPermissions.js'
import { eventBus } from './events.js'
import type { TaskCenter } from './taskCenter.js'

export type JobStatus = 'running' | 'finished' | 'failed' | 'stopped' | 'timeout'

export interface JobRecord {
  id: string
  name: string
  command: string
  cwd: string
  session_id: string
  status: JobStatus
  created_at: number
  started_at: number
  finished_at: number
  exit_code: number | null
  total_bytes: number
  log_path: string
  log_truncated: boolean
  stop_reason: string
  error: string
}

interface Runtime {
  proc: ChildProcessWithoutNullStreams | null
  buffer: Buffer
  bufferStart: number
  onFinish: (() => void) | null
}

const MAX_BUFFER_BYTES = 512 * 1024
const MAX_FILE_BYTES = 2 * 1024 * 1024

export class JobService {
  private readonly file = path.join(ensureDataDir(), 'jobs.json')
  private readonly logDir = path.join(ensureDataDir(), 'job-logs')
  private records: JobRecord[] = []
  private readonly runtime = new Map<string, Runtime>()
  /** 后台任务完成通知（P5-10）。 */
  private finishListener: ((record: JobRecord) => void) | undefined
  /** P2-7：任务中心（可选；由 index.ts 注入）。 */
  private taskCenter: TaskCenter | undefined

  setTaskCenter(center: TaskCenter): void {
    this.taskCenter = center
  }

  /** P2-7：把 job 状态同步到任务中心。 */
  private syncTask(record: JobRecord, sessionId?: string): void {
    this.taskCenter?.upsert({
      id: `job:${record.id}`,
      kind: 'job',
      refId: record.id,
      ...(sessionId === undefined || sessionId.length === 0 ? {} : { sessionId }),
      title: record.name.length > 0 ? record.name : record.command.slice(0, 60),
      status:
        record.status === 'running'
          ? 'running'
          : record.status === 'finished'
            ? 'completed'
            : record.status === 'stopped'
              ? 'cancelled'
              : 'failed',
      ...(record.error.length > 0 ? { error: record.error } : {}),
    })
    this.publishSessionJobs(record.session_id)
  }

  /** 推送官方 `session/jobs` 帧，点亮会话页头后台任务按钮与任务浮层。 */
  private publishSessionJobs(sessionId: string): void {
    if (sessionId.length === 0) return
    eventBus.publishMux('session/jobs', {
      type: 'session/jobs',
      sessionId,
      jobs: this.runningJobViews(sessionId),
    })
  }

  private runningJobViews(sessionId: string): Array<{
    id: string
    kind: string
    label: string
    status: 'running'
    detail: string
    startedAt: number
  }> {
    return this.records
      .filter((job) => job.session_id === sessionId && job.status === 'running')
      .map((job) => ({
        id: job.id,
        kind: 'command',
        label: (job.name.trim().length > 0 ? job.name.trim() : job.command).slice(0, 80),
        status: 'running' as const,
        detail: job.command.slice(0, 200),
        startedAt: Math.max(0, Math.round((job.started_at || job.created_at) * 1000)),
      }))
  }

  /** mux 建连基线：把当前运行中的后台任务快照推给新连接。 */
  sessionJobsFrames(): Array<{ method: string; payload: unknown }> {
    const sessionIds = new Set(
      this.records.filter((job) => job.status === 'running' && job.session_id.length > 0).map((job) => job.session_id),
    )
    return [...sessionIds].map((sessionId) => ({
      method: 'session/jobs',
      payload: {
        type: 'session/jobs',
        sessionId,
        jobs: this.runningJobViews(sessionId),
      },
    }))
  }

  constructor(private readonly maxConcurrent = 4) {
    this.load()
    fs.mkdirSync(this.logDir, { recursive: true })
  }

  /** 注册完成回调（index.ts 用来发 host/job-finished）。 */
  setFinishListener(listener: ((record: JobRecord) => void) | undefined): void {
    this.finishListener = listener
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(raw) as { jobs?: JobRecord[] }
      const now = Date.now() / 1000
      // 上次进程留下的 running 记录是僵死状态：不修正会一直占着
      // maxConcurrent 名额，新任务永远起不来。
      this.records = (parsed.jobs ?? []).map((job) =>
        job.status === 'running'
          ? {
              ...job,
              status: 'stopped' as JobStatus,
              stop_reason: 'shutdown',
              finished_at: job.finished_at > 0 ? job.finished_at : now,
              error: job.error.length > 0 ? job.error : '服务重启，后台任务已停止',
            }
          : job,
      )
      if (this.records.some((job) => job.stop_reason === 'shutdown')) this.persist()
    } catch {
      this.records = []
    }
  }

  private persist(): void {
    safeAtomicWriteFileSync(this.file, JSON.stringify({ jobs: this.records }), 'jobs')
  }

  private runtimeOf(id: string): Runtime {
    let entry = this.runtime.get(id)
    if (entry === undefined) {
      entry = { proc: null, buffer: Buffer.alloc(0), bufferStart: 0, onFinish: null }
      this.runtime.set(id, entry)
    }
    return entry
  }

  /** 起一个后台任务（工具层调用；HTTP 层不直接暴露）。 */
  start(
    command: string,
    cwd: string,
    opts: {
      name?: string
      sessionId?: string
      timeoutMs?: number
      shell?: 'cmd' | 'bash' | 'powershell'
      /** 工作区根，用于 G-1 的写入限制授权。缺省用 cwd。 */
      workspaceRoot?: string
    } = {},
  ): JobRecord {
    const trimmed = command.trim()
    if (trimmed.length === 0) throw new Error('命令不能为空')
    if (this.runningCount() >= this.maxConcurrent) {
      throw new Error(`同时最多 ${this.maxConcurrent} 个后台任务`)
    }
    const id = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const logPath = path.join(this.logDir, `${id}.log`)
    const now = Date.now() / 1000
    const record: JobRecord = {
      id,
      name: opts.name ?? '',
      command: trimmed,
      cwd: cwd || process.cwd(),
      session_id: opts.sessionId ?? '',
      status: 'running',
      created_at: now,
      started_at: now,
      finished_at: 0,
      exit_code: null,
      total_bytes: 0,
      log_path: logPath,
      log_truncated: false,
      stop_reason: '',
      error: '',
    }
    const runtime = this.runtimeOf(id)
    const logFile = fs.createWriteStream(logPath)
    // 磁盘满 / 日志文件被占用时别把进程打崩：标记截断，内存缓冲仍可读。
    logFile.on('error', () => {
      record.log_truncated = true
    })
    let proc: ChildProcessWithoutNullStreams
    // Windows 的 cmd 会把多行命令截断成第一行；bash / powershell 走临时
    // 脚本文件，换行和引号都安全（与 run_command 的 shell 参数一致）。
    const shell: ShellKind = opts.shell ?? 'cmd'
    let spawnCommand = trimmed
    let tempFile: string | undefined
    if (process.platform === 'win32' && shell === 'bash') {
      tempFile = path.join(this.logDir, `${id}.sh`)
      fs.writeFileSync(tempFile, trimmed, 'utf8')
      spawnCommand = shellSpawnCommand(shell, trimmed, tempFile)
    } else if (process.platform === 'win32' && shell === 'powershell') {
      tempFile = path.join(this.logDir, `${id}.ps1`)
      fs.writeFileSync(tempFile, trimmed.replace(/\r?\n/g, '\r\n'), 'utf8')
      spawnCommand = shellSpawnCommand(shell, trimmed, tempFile)
    }
    const cleanupTemp = (): void => {
      if (tempFile === undefined) return
      try {
        fs.unlinkSync(tempFile)
      } catch {
        /* 已删除 */
      }
      tempFile = undefined
    }
    try {
      // P0-6：后台任务与 run_command 走同一套 OS 沙箱。之前 job_start 直接
      // spawn，绕过了 Job Object 进程树隔离。
      const sandboxArgv = sandboxArgvFor(shell, trimmed, tempFile)
      // G-1：后台任务与 run_command 用同一套写入限制。`danger-full-access`
      // 不加限制；其余模式按会话访问模式授权。
      const sessionId = opts.sessionId ?? ''
      const accessMode = getSessionAccessMode(sessionId)
      const sessionSandbox = getSessionSandbox(sessionId)
      const sandboxWrite =
        accessMode === 'danger-full-access'
          ? []
          : sandboxWriteArgs({
              mode: accessMode,
              workspaceRoot: opts.workspaceRoot ?? cwd,
              sessionId,
            })
      const sandboxEnabled =
        sessionSandbox === 'none' ? false : sessionSandbox === 'full' ? true : toolSandboxEnabled()
      const helper =
        sandboxArgv === undefined || !sandboxEnabled
          ? undefined
          : requireSandboxHelper('job_start')
      const childEnv = buildToolEnv()
      proc =
        helper === undefined || sandboxArgv === undefined
          ? (spawn(spawnCommand, [], {
              cwd: record.cwd,
              shell: true,
              windowsHide: true,
              // POSIX 独立成组：停止时按进程组杀，否则只杀掉 shell，子孙进程
              // （npm / make / 后台子进程）会继续跑。
              detached: process.platform !== 'win32',
              // P0-5：只透传白名单变量，不继承主进程的全部环境变量。
              env: childEnv,
              stdio: ['ignore', 'pipe', 'pipe'],
            }) as unknown as ChildProcessWithoutNullStreams)
          : (spawn(
              helper,
              sandboxHelperArgs(sandboxArgv, { cwd: record.cwd, writeArgs: sandboxWrite }),
              {
                cwd: record.cwd,
                windowsHide: true,
                env: childEnv,
                stdio: ['ignore', 'pipe', 'pipe'],
              },
            ) as unknown as ChildProcessWithoutNullStreams)
    } catch (error) {
      cleanupTemp()
      logFile.close()
      record.status = 'failed'
      record.finished_at = Date.now() / 1000
      record.error = String(error)
      this.records.push(record)
      this.persist()
      throw error
    }
    runtime.proc = proc
    proc.stdout?.on('data', (chunk: Buffer) => append(runtime, record, chunk, logFile))
    proc.stderr?.on('data', (chunk: Buffer) => append(runtime, record, chunk, logFile))
    proc.on('exit', (code) => {
      if (record.status !== 'running') return
      cleanupTemp()
      logFile.end()
      record.exit_code = code
      record.finished_at = Date.now() / 1000
      record.status = record.stop_reason === 'timeout' ? 'timeout' : code === 0 ? 'finished' : 'failed'
      this.persist()
      this.syncTask(record, opts.sessionId)
      runtime.proc = null
      runtime.onFinish?.()
      this.finishListener?.(record)
    })
    proc.on('error', (error) => {
      cleanupTemp()
      record.error = String(error)
      logFile.end()
      record.finished_at = Date.now() / 1000
      record.status = 'failed'
      this.persist()
      this.syncTask(record, opts.sessionId)
      runtime.proc = null
      runtime.onFinish?.()
      this.finishListener?.(record)
    })
    this.records.push(record)
    this.persist()
    this.syncTask(record, opts.sessionId)
    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      setTimeout(() => {
        if (record.status === 'running') this.stop(id, true, 'timeout')
      }, opts.timeoutMs).unref()
    }
    return record
  }

  list(includeFinished = false): { jobs: JobRecord[]; total: number; running: number; limit: number } {
    const jobs = this.records
      .filter((job) => includeFinished || job.status === 'running')
      .sort((a, b) => b.created_at - a.created_at)
    return {
      jobs,
      total: jobs.length,
      running: this.records.filter((job) => job.status === 'running').length,
      limit: this.maxConcurrent,
    }
  }

  get(id: string): JobRecord {
    const record = this.records.find((job) => job.id === id)
    if (record === undefined) throw new Error(`后台任务「${id}」不存在`)
    return record
  }

  /** 读输出：tail 字节或 since_offset 之后的全部。 */
  output(id: string, tailBytes = 8000, sinceOffset?: number): { text: string; offset: number; next_offset: number; lost: boolean; buffered_bytes: number; status: JobStatus } {
    const record = this.get(id)
    const runtime = this.runtimeOf(id)
    const bufferEnd = runtime.bufferStart + runtime.buffer.length
    let lost = false
    let offset: number
    if (sinceOffset !== undefined) {
      const start = Math.max(0, sinceOffset)
      if (start < runtime.bufferStart) {
        lost = true
        offset = runtime.bufferStart
      } else {
        offset = start
      }
    } else {
      offset = bufferEnd
    }
    // 先解码完整缓冲再按字符截取：Windows 控制台输出通常是 GBK（cp936），
    // 直接 toString('utf-8') 会乱码；按字节 tail 还可能切在字符中间。
    const fullText = decodeConsoleOutput(runtime.buffer)
    let text: string
    if (sinceOffset !== undefined) {
      const prefixBytes = runtime.buffer.subarray(0, Math.min(runtime.buffer.length, Math.max(0, offset - runtime.bufferStart)))
      text = fullText.slice(decodeConsoleOutput(prefixBytes).length)
    } else {
      const limit = Math.max(1, tailBytes)
      text = fullText.length <= limit ? fullText : fullText.slice(-limit)
    }
    return {
      text,
      offset,
      next_offset: bufferEnd,
      lost,
      buffered_bytes: runtime.buffer.length,
      status: record.status,
    }
  }

  /** 等待任务结束（工具层轮询用）。 */
  async wait(id: string, timeoutMs = 30_000): Promise<JobRecord> {
    const record = this.get(id)
    if (record.status !== 'running') return record
    const runtime = this.runtimeOf(id)
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        runtime.onFinish = null
        resolve()
      }
      runtime.onFinish = finish
      timer = setTimeout(() => {
        // 清掉回调：否则下一次 wait 会被这次遗留的 onFinish 立刻唤醒。
        if (runtime.onFinish === finish) runtime.onFinish = null
        resolve()
      }, timeoutMs)
    })
    return this.get(id)
  }

  /** 停止任务；force 直接杀进程树。 */
  stop(id: string, force = false, reason = 'stopped'): JobRecord {
    const record = this.get(id)
    if (record.status !== 'running') return record
    const runtime = this.runtimeOf(id)
    const proc = runtime.proc
    record.stop_reason = reason
    if (proc !== null && proc.exitCode === null) {
      const pid = proc.pid
      if (process.platform === 'win32') {
        if (force && pid !== undefined) {
          spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        } else {
          proc.kill()
        }
      } else if (pid !== undefined) {
        try {
          process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM')
        } catch {
          proc.kill(force ? 'SIGKILL' : 'SIGTERM')
        }
      } else {
        proc.kill(force ? 'SIGKILL' : 'SIGTERM')
      }
    } else {
      record.status = reason === 'timeout' ? 'timeout' : 'stopped'
      record.finished_at = Date.now() / 1000
      this.persist()
      this.syncTask(record, record.session_id)
    }
    return record
  }

  private runningCount(): number {
    return this.records.filter((job) => job.status === 'running').length
  }

  async shutdown(): Promise<void> {
    for (const job of this.records) {
      if (job.status === 'running') this.stop(job.id, true, 'shutdown')
    }
  }
}

function append(runtime: Runtime, record: JobRecord, chunk: Buffer, logFile: fs.WriteStream): void {
  if (chunk.length === 0) return
  record.total_bytes += chunk.length
  runtime.buffer = Buffer.concat([runtime.buffer, chunk])
  if (runtime.buffer.length > MAX_BUFFER_BYTES) {
    const overflow = runtime.buffer.length - MAX_BUFFER_BYTES
    runtime.buffer = runtime.buffer.subarray(overflow)
    runtime.bufferStart += overflow
  }
  if (!record.log_truncated) {
    const remaining = MAX_FILE_BYTES - (record.total_bytes - chunk.length)
    if (remaining <= 0) {
      record.log_truncated = true
    } else {
      try {
        logFile.write(chunk.subarray(0, remaining))
      } catch {
        record.log_truncated = true
      }
      if (record.total_bytes >= MAX_FILE_BYTES) record.log_truncated = true
    }
  }
}
