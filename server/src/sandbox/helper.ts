/**
 * 定位 OS 沙箱辅助进程（`wexora-sandbox.exe`）。
 *
 * 候选位置：
 *   1. 与编译产物同目录（`server/dist/sandbox/`）；
 *   2. 仓库内 `shell/launcher/`（开发态）；
 *   3. 打包态 `resources/sandbox/`。
 *
 * 找不到返回 undefined，调用方回退到普通 `spawn` / `fork`。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export function findSandboxHelper(): string | undefined {
  // P5-4：沙箱辅助进程是 Windows-only（Job Object）。macOS / Linux 上直接
  // 返回 undefined，工具回落到普通 spawn；否则打包时放一个占位 exe 会被
  // 误当成可用沙箱，运行时报错。
  if (process.platform !== 'win32') return undefined
  const here = path.dirname(fileURLToPath(import.meta.url))
  // `process.resourcesPath` 是 Electron 注入的，Node 类型里没有。
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const candidates = [
    path.join(here, 'wexora-sandbox.exe'),
    path.join(here, '..', '..', '..', 'shell', 'launcher', 'wexora-sandbox.exe'),
    resourcesPath === undefined ? '' : path.join(resourcesPath, 'sandbox', 'wexora-sandbox.exe'),
  ].filter((item) => item.length > 0)
  return candidates.find((item) => fs.existsSync(item))
}

/**
 * 取沙箱辅助进程路径，找不到时打一条 warn（只打一次）。
 *
 * P0-4：之前 `findSandboxHelper()` 返回 undefined 时调用方静默回退到无限制
 * `spawn`——工具照样跑，但 Job Object 的进程树隔离没了，日志里一个字都没有。
 * 这种「安全能力悄悄失效」比报错更难排查：用户以为沙箱开着，实际没有。
 *
 * `context` 说明是哪条执行路径（run_command / job_start / notebook），
 * 便于判断是打包缺文件还是某个环境变量被设成了 `WEXORA_TOOL_SANDBOX=0`。
 */
let missingHelperWarned = false

export function requireSandboxHelper(context: string): string | undefined {
  const helper = findSandboxHelper()
  if (helper === undefined) {
    if (!missingHelperWarned) {
      missingHelperWarned = true
      console.warn(
        `[sandbox] 未找到 wexora-sandbox.exe（触发点：${context}），本次工具执行回退到无限制 spawn，`
          + '进程树不会被 Job Object 收拢。构建辅助进程（npm run build:sandbox）或设置 '
          + 'WEXORA_TOOL_SANDBOX=0 可消除这条提示。',
      )
    }
    return undefined
  }
  return helper
}

/**
 * 是否启用工具执行的 OS 沙箱（P0-1）。
 *
 * 默认开启；`WEXORA_TOOL_SANDBOX=0` 显式关闭（辅助进程缺失的开发环境 /
 * 排查问题时用）。辅助进程不存在时也会回退，但会打一条 warn。
 */
export function toolSandboxEnabled(): boolean {
  return process.env.WEXORA_TOOL_SANDBOX !== '0'
}

/**
 * 会话访问模式（与 `toolPermissions.ts` 的 `SessionAccessMode` 同值）。
 *
 * 这里用本地字面量联合而**不**从 `toolPermissions.ts` import：`utils/` 不能
 * 反向依赖 `services/`（见 `scripts/check-layer-boundary.mjs` 的分层规则）。
 */
export type SandboxWriteMode = 'read-only' | 'workspace-write'

export interface SandboxCapabilities {
  /** 支持 `--mode read-only`（restricting SIDs 不含写入 SID，不改任何 DACL）。 */
  readOnly: boolean
  /** 支持 `--mode workspace-write` + `--workspace-write <dir>` + `--temp <dir>`。 */
  workspaceWrite: boolean
}

const NO_CAPABILITIES: SandboxCapabilities = { readOnly: false, workspaceWrite: false }

let cachedCapabilities: SandboxCapabilities | undefined

/**
 * 探测辅助进程支持哪些写入限制能力（只探测一次）。
 *
 * P0-4 / G-1：`wexora-sandbox.exe` 的写入限制是后加的能力，而仓库里、用户
 * 机器上、打包产物里都可能躺着**旧二进制**——它不认识 `--workspace-write`，
 * 会把未知参数当成要执行的命令，直接启动失败。所以上层必须先问再传：
 * `--capabilities` 是辅助进程的自述接口，旧二进制遇到它会当作命令执行并失败，
 * 这里 catch 住后判定为「全部不支持」，自动降级到今天的 Job-Object-only 行为。
 *
 * 探测失败**绝不**抛异常：沙箱能力缺失只应该让限制变弱（并留 warn），
 * 不能让工具执行整体不可用。
 */
export function sandboxCapabilities(): SandboxCapabilities {
  if (cachedCapabilities !== undefined) return cachedCapabilities
  const helper = findSandboxHelper()
  if (helper === undefined) {
    cachedCapabilities = NO_CAPABILITIES
    return cachedCapabilities
  }
  try {
    const out = execFileSync(helper, ['--capabilities'], {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    // 逐行精确匹配：`workspace-write-temp` 这类扩展名不能被
    // `includes('workspace-write')` 误判成支持。
    const lines = new Set(
      out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    )
    cachedCapabilities = {
      readOnly: lines.has('read-only'),
      workspaceWrite: lines.has('workspace-write'),
    }
  } catch {
    // 旧二进制（不认识 `--capabilities`）或执行失败 → 按无能力处理。
    cachedCapabilities = NO_CAPABILITIES
  }
  return cachedCapabilities
}

/** 测试用：清掉能力缓存。 */
export function resetSandboxCapabilities(): void {
  cachedCapabilities = undefined
}

/**
 * 每个「会话 × 工作区」一个私有临时目录。
 *
 * 为什么必须给：`workspace-write` 模式下受限令牌只被授权写工作区根目录，
 * 而 `npm` / `python` / `git` 这类命令几乎都要写 `%TEMP%`。不单独授权一个
 * 私有临时目录，它们会大面积 EPERM。
 *
 * 为什么按会话分：不同会话的临时能力应该彼此不可见（对齐 DSH 的
 * `tempWriteSid` 语义）。目录由上层（非受限进程）创建，因此归调用者所有——
 * 这是给目录授 ACE 的前提（`dsh-sandbox-windows-acl/README.zh.md:82`）。
 */
const tempDirs = new Map<string, string>()

export function sandboxTempDir(sessionId: string, workspaceRoot: string): string {
  const key = `${sessionId}\u0000${workspaceRoot}`
  const existing = tempDirs.get(key)
  if (existing !== undefined && fs.existsSync(existing)) return existing
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-sandbox-tmp-'))
  tempDirs.set(key, dir)
  return dir
}

let writeFallbackReason: string | undefined

/** 取写入限制被降级的原因（给验证脚本与一次性 warn 用）。 */
export function sandboxWriteFallbackReason(): string | undefined {
  return writeFallbackReason
}

/**
 * 把会话访问模式翻译成传给辅助进程的写入限制参数。
 *
 * 返回空数组表示**不加写入限制**（只保留 Job Object 进程树隔离）。
 * 三种情况会走到空数组：非 Windows、辅助进程缺失、辅助进程是旧版本。
 */
export function sandboxWriteArgs(options: {
  mode: SandboxWriteMode
  workspaceRoot: string
  sessionId: string
}): string[] {
  if (process.platform !== 'win32') return []
  const caps = sandboxCapabilities()
  if (options.mode === 'read-only') {
    if (!caps.readOnly) {
      writeFallbackReason = '辅助进程不支持 --mode read-only'
      return []
    }
    return ['--mode', 'read-only']
  }
  if (!caps.workspaceWrite) {
    writeFallbackReason = '辅助进程不支持 --mode workspace-write（旧版本？）'
    return []
  }
  return [
    '--mode',
    'workspace-write',
    '--workspace-write',
    options.workspaceRoot,
    '--temp',
    sandboxTempDir(options.sessionId, options.workspaceRoot),
  ]
}