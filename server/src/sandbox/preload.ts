/**
 * 插件子进程的运行时护栏（P0-01）。
 *
 * 由 `host.ts` 在加载插件**之前** import。它按 `WEXORA_PLUGIN_CAPS` 声明的
 * 能力，给 `node:fs` / `node:http` / `node:net` / `node:child_process` /
 * `node:worker_threads` / `process.dlopen` / 全局 `fetch` 套一层检查。
 *
 * 定位：**纵深防御**，不是硬边界。Node 的 `process.binding` 等内部入口
 * 仍可绕过；真正的硬边界是「凭据密钥不在磁盘上」（P0-02）+ 独立进程 +
 * 最小环境变量。护栏负责拦住绝大多数误用和随手写的越权代码。
 *
 * 放行 Node 内部调用（`node:internal` 栈帧），否则会破坏模块加载本身。
 */
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

// 关键：用 createRequire 拿 CJS 的 module.exports，**不要**静态 import 这些
// 内建模块。ESM 的命名导出是首次 import 时的快照；一旦 preload 先 import 了
// `node:child_process`，插件里的 `import { spawn }` 就绑到快照上，改 CJS
// 对象也没用。用 require 改完，插件的 ESM 命名导入才会看到补丁。
const require = createRequire(import.meta.url)
const fs = require('node:fs') as typeof import('node:fs')
const fsp = require('node:fs/promises') as typeof import('node:fs/promises')
const http = require('node:http') as typeof import('node:http')
const https = require('node:https') as typeof import('node:https')
const net = require('node:net') as typeof import('node:net')
const tls = require('node:tls') as typeof import('node:tls')
const childProcess = require('node:child_process') as typeof import('node:child_process')
const workerThreads = require('node:worker_threads') as typeof import('node:worker_threads')
const dns = require('node:dns') as typeof import('node:dns')

interface RuntimeCaps {
  fs: { read: string[]; write: string[] }
  net: 'none' | 'loopback' | 'any'
  childProcess: boolean
  worker: boolean
  addons: boolean
}

function readCaps(): RuntimeCaps | undefined {
  const raw = process.env.WEXORA_PLUGIN_CAPS
  if (raw === undefined || raw.length === 0) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<RuntimeCaps>
    return {
      fs: {
        read: Array.isArray(parsed.fs?.read) ? parsed.fs.read.filter((item): item is string => typeof item === 'string') : [],
        write: Array.isArray(parsed.fs?.write) ? parsed.fs.write.filter((item): item is string => typeof item === 'string') : [],
      },
      net: parsed.net === 'any' || parsed.net === 'loopback' ? parsed.net : 'none',
      childProcess: parsed.childProcess === true,
      worker: parsed.worker === true,
      addons: parsed.addons === true,
    }
  } catch {
    return undefined
  }
}

const caps = readCaps()

function resolveRoots(entries: readonly string[]): string[] {
  const pluginDir = process.env.WEXORA_PLUGIN_DIR ?? ''
  const dataDir = process.env.WEXORA_DATA_DIR ?? ''
  const workspaceDir = process.env.WEXORA_WORKSPACE_DIR ?? ''
  const out: string[] = []
  for (const entry of entries) {
    let value = ''
    if (entry === 'plugin') value = pluginDir
    else if (entry === 'data') value = dataDir
    else if (entry === 'workspace') value = workspaceDir
    else value = entry
    if (value.length === 0) continue
    out.push(path.resolve(value).toLowerCase())
  }
  return out
}

const READ_ROOTS = caps === undefined ? [] : resolveRoots(caps.fs.read)
const WRITE_ROOTS = caps === undefined ? [] : resolveRoots(caps.fs.write)

function isWithin(target: string, roots: readonly string[]): boolean {
  const resolved = path.resolve(target).toLowerCase()
  return roots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`))
}

/**
 * 判断当前调用是否来自 Node 内部（`node:internal`）。
 *
 * 不能只看「栈里有没有 node:internal」——插件经 IPC 派发时，栈底一定有
 * `processTicksAndRejections`，会把插件自己的调用也误判成内部调用。
 * 正确做法是跳过 preload 自己的帧，看**第一个外部帧**。
 */
function isInternalCall(): boolean {
  const stack = new Error().stack
  if (stack === undefined) return false
  for (const line of stack.split('\n')) {
    if (line.includes('preload.js')) continue
    return line.includes('node:internal')
  }
  return false
}

function deny(kind: string, detail: string): never {
  const message = `[wexora-sandbox] DENY ${kind}: ${detail}`
  console.error(message)
  throw new Error(message)
}

function pathOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Buffer.isBuffer(value)) return value.toString('utf8')
  if (value instanceof URL) {
    try {
      return fileURLToPath(value)
    } catch {
      return undefined
    }
  }
  return undefined
}

function checkPath(value: unknown, write: boolean): void {
  if (caps === undefined) return
  if (isInternalCall()) return
  const target = pathOf(value)
  if (target === undefined) return
  const roots = write ? WRITE_ROOTS : READ_ROOTS
  if (!isWithin(target, roots)) {
    deny(write ? 'fs-write' : 'fs-read', target)
  }
}

function checkPaths(a: unknown, b: unknown, write: boolean): void {
  checkPath(a, write)
  checkPath(b, write)
}

function isWriteFlags(flags: unknown): boolean {
  if (typeof flags !== 'string') return false
  return flags.includes('w') || flags.includes('a') || flags.includes('+')
}

/** 包装同步函数。 */
function wrapSync<T extends (...args: never[]) => unknown>(fn: T, check: (...args: Parameters<T>) => void): T {
  return function (this: unknown, ...args: Parameters<T>): ReturnType<T> {
    check(...args)
    return fn.apply(this, args) as ReturnType<T>
  } as T
}

/** 包装异步函数（回调或 Promise 都行）。 */
function wrapAsync<T extends (...args: never[]) => unknown>(fn: T, check: (...args: Parameters<T>) => void): T {
  return function (this: unknown, ...args: Parameters<T>): ReturnType<T> {
    check(...args)
    return fn.apply(this, args) as ReturnType<T>
  } as T
}

if (caps !== undefined) {
  // ---------------------------------------------------------------- fs 同步
  const syncRead: Array<keyof typeof fs> = [
    'readFileSync',
    'readdirSync',
    'statSync',
    'lstatSync',
    'statfsSync',
    'accessSync',
    'realpathSync',
    'readlinkSync',
    'opendirSync',
    'globSync',
    'watch',
    'watchFile',
  ]
  for (const name of syncRead) {
    const original = fs[name] as unknown
    if (typeof original !== 'function') continue
    ;(fs as unknown as Record<string, unknown>)[name] = wrapSync(
      original as (...args: never[]) => unknown,
      (arg: unknown) => checkPath(arg, false),
    )
  }
  const syncWrite: Array<keyof typeof fs> = [
    'writeFileSync',
    'appendFileSync',
    'mkdirSync',
    'mkdtempSync',
    'rmSync',
    'unlinkSync',
    'truncateSync',
    'chmodSync',
    'chownSync',
    'utimesSync',
    'symlinkSync',
    'linkSync',
    'createWriteStream',
  ]
  for (const name of syncWrite) {
    const original = fs[name] as unknown
    if (typeof original !== 'function') continue
    ;(fs as unknown as Record<string, unknown>)[name] = wrapSync(
      original as (...args: never[]) => unknown,
      (arg: unknown) => checkPath(arg, true),
    )
  }
  const originalOpenSync = fs.openSync
  fs.openSync = wrapSync(originalOpenSync, (file: Parameters<typeof fs.openSync>[0], flags: Parameters<typeof fs.openSync>[1]) => {
    checkPath(file, isWriteFlags(flags))
  }) as typeof fs.openSync
  const originalRenameSync = fs.renameSync
  fs.renameSync = wrapSync(originalRenameSync, (from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) => {
    checkPaths(from, to, true)
  }) as typeof fs.renameSync
  const originalCopySync = fs.copyFileSync
  fs.copyFileSync = wrapSync(originalCopySync, (src: Parameters<typeof fs.copyFileSync>[0], dest: Parameters<typeof fs.copyFileSync>[1]) => {
    checkPath(src, false)
    checkPath(dest, true)
  }) as typeof fs.copyFileSync
  const originalCpSync = fs.cpSync
  fs.cpSync = wrapSync(originalCpSync, (src: Parameters<typeof fs.cpSync>[0], dest: Parameters<typeof fs.cpSync>[1]) => {
    checkPath(src, false)
    checkPath(dest, true)
  }) as typeof fs.cpSync
  const originalCreateRead = fs.createReadStream
  fs.createReadStream = wrapSync(originalCreateRead, (file: Parameters<typeof fs.createReadStream>[0]) => {
    checkPath(file, false)
  }) as typeof fs.createReadStream
  // `existsSync` 是库用来探测可选文件的，越界时返回 false 而不是抛错，
  // 否则会把「文件不存在」和「不允许看」混成一件事，容易把插件搞崩。
  const originalExistsSync = fs.existsSync
  fs.existsSync = function (path: Parameters<typeof fs.existsSync>[0]): boolean {
    if (caps === undefined || isInternalCall()) return originalExistsSync(path)
    try {
      checkPath(path, false)
    } catch {
      return false
    }
    return originalExistsSync(path)
  } as typeof fs.existsSync

  // ---------------------------------------------------------------- fs 异步
  const asyncRead: Array<keyof typeof fsp> = [
    'readFile',
    'readdir',
    'stat',
    'lstat',
    'statfs',
    'access',
    'realpath',
    'readlink',
    'opendir',
    'glob',
  ]
  for (const name of asyncRead) {
    const original = fsp[name] as unknown
    if (typeof original !== 'function') continue
    ;(fsp as unknown as Record<string, unknown>)[name] = wrapAsync(
      original as (...args: never[]) => unknown,
      (arg: unknown) => checkPath(arg, false),
    )
  }
  const asyncWrite: Array<keyof typeof fsp> = [
    'writeFile',
    'appendFile',
    'mkdir',
    'mkdtemp',
    'rm',
    'unlink',
    'truncate',
    'chmod',
    'chown',
    'utimes',
    'symlink',
    'link',
  ]
  for (const name of asyncWrite) {
    const original = fsp[name] as unknown
    if (typeof original !== 'function') continue
    ;(fsp as unknown as Record<string, unknown>)[name] = wrapAsync(
      original as (...args: never[]) => unknown,
      (arg: unknown) => checkPath(arg, true),
    )
  }
  const originalOpen = fsp.open
  fsp.open = wrapAsync(originalOpen, (file: Parameters<typeof fsp.open>[0], flags: Parameters<typeof fsp.open>[1]) => {
    checkPath(file, isWriteFlags(flags))
  }) as typeof fsp.open
  const originalRename = fsp.rename
  fsp.rename = wrapAsync(originalRename, (from: Parameters<typeof fsp.rename>[0], to: Parameters<typeof fsp.rename>[1]) => {
    checkPaths(from, to, true)
  }) as typeof fsp.rename
  const originalCopy = fsp.copyFile
  fsp.copyFile = wrapAsync(originalCopy, (src: Parameters<typeof fsp.copyFile>[0], dest: Parameters<typeof fsp.copyFile>[1]) => {
    checkPath(src, false)
    checkPath(dest, true)
  }) as typeof fsp.copyFile
  const originalCp = fsp.cp
  fsp.cp = wrapAsync(originalCp, (src: Parameters<typeof fsp.cp>[0], dest: Parameters<typeof fsp.cp>[1]) => {
    checkPath(src, false)
    checkPath(dest, true)
  }) as typeof fsp.cp

  // ---------------------------------------------------------------- 网络
  const isLoopback = (host: string): boolean => {
    const value = host.trim().toLowerCase()
    return value === 'localhost' || value === '::1' || value === '0:0:0:0:0:0:0:1' || value.startsWith('127.')
  }

  const checkHost = (host: string | undefined): void => {
    if (caps === undefined || caps.net === 'any') return
    if (isInternalCall()) return
    if (host === undefined || host.length === 0) {
      deny('net', 'unknown host')
    }
    if (caps.net === 'loopback' && !isLoopback(host)) {
      deny('net', host)
    }
    if (caps.net === 'none') {
      deny('net', host)
    }
  }

  const hostOf = (input: unknown, options?: unknown): string | undefined => {
    if (typeof input === 'string') {
      try {
        return new URL(input).hostname
      } catch {
        return undefined
      }
    }
    if (input instanceof URL) return input.hostname
    for (const value of [input, options]) {
      if (value !== null && typeof value === 'object') {
        const record = value as Record<string, unknown>
        const host = record.hostname ?? record.host
        if (typeof host === 'string') return host
      }
    }
    return undefined
  }

  const wrapHttp = (mod: typeof http | typeof https): void => {
    for (const name of ['request', 'get'] as const) {
      const original = mod[name] as unknown
      if (typeof original !== 'function') continue
      ;(mod as unknown as Record<string, unknown>)[name] = wrapAsync(
        original as (...args: never[]) => unknown,
        (input: unknown, options: unknown) => checkHost(hostOf(input, options)),
      )
    }
  }
  wrapHttp(http)
  wrapHttp(https)

  const netHost = (args: readonly unknown[]): string | undefined => {
    for (const arg of args) {
      if (typeof arg === 'string' && arg.length > 0 && (arg.includes('.') || arg.includes(':'))) return arg
      if (arg !== null && typeof arg === 'object') {
        const record = arg as Record<string, unknown>
        const host = record.host ?? record.hostname
        if (typeof host === 'string') return host
      }
    }
    return undefined
  }

  for (const name of ['connect', 'createConnection'] as const) {
    const original = net[name] as unknown
    if (typeof original !== 'function') continue
    ;(net as unknown as Record<string, unknown>)[name] = wrapAsync(
      original as (...args: never[]) => unknown,
      (...args: unknown[]) => checkHost(netHost(args)),
    )
  }
  const originalTlsConnect = tls.connect
  tls.connect = wrapAsync(originalTlsConnect, (...args: Parameters<typeof tls.connect>) => {
    checkHost(netHost(args as unknown[]))
  }) as typeof tls.connect
  type NetSocket = InstanceType<typeof net.Socket>
  const originalSocketConnect = net.Socket.prototype.connect
  net.Socket.prototype.connect = function (
    this: NetSocket,
    ...args: Parameters<NetSocket['connect']>
  ): NetSocket {
    checkHost(netHost(args as unknown[]))
    return originalSocketConnect.apply(this, args as never)
  } as typeof net.Socket.prototype.connect

  const originalFetch = globalThis.fetch
  if (typeof originalFetch === 'function') {
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      checkHost(hostOf(input))
      return await originalFetch(input, init)
    }) as typeof fetch
  }

  const originalLookup = dns.lookup
  dns.lookup = wrapAsync(originalLookup, (hostname: Parameters<typeof dns.lookup>[0]) => {
    checkHost(typeof hostname === 'string' ? hostname : undefined)
  }) as typeof dns.lookup
  // `dns.promises.lookup` 是独立实现，不走上面的回调版本。
  const originalLookupPromise = dns.promises.lookup
  dns.promises.lookup = wrapAsync(originalLookupPromise, (hostname: Parameters<typeof dns.promises.lookup>[0]) => {
    checkHost(typeof hostname === 'string' ? hostname : undefined)
  }) as typeof dns.promises.lookup

  // ---------------------------------------------------------------- 子进程
  if (!caps.childProcess) {
    for (const name of ['spawn', 'exec', 'execFile', 'fork', 'execSync', 'spawnSync', 'execFileSync'] as const) {
      const original = childProcess[name] as unknown
      if (typeof original !== 'function') continue
      ;(childProcess as unknown as Record<string, unknown>)[name] = function (...args: unknown[]): unknown {
        if (isInternalCall()) return (original as (...input: unknown[]) => unknown).apply(childProcess, args)
        return deny('child-process', name)
      }
    }
  }

  // ---------------------------------------------------------------- worker
  if (!caps.worker) {
    const originalWorker = workerThreads.Worker
    class GuardedWorker extends originalWorker {
      constructor(...args: ConstructorParameters<typeof originalWorker>) {
        if (!isInternalCall()) deny('worker', 'worker_threads.Worker')
        super(...args)
      }
    }
    ;(workerThreads as unknown as Record<string, unknown>).Worker = GuardedWorker
  }

  // ---------------------------------------------------------------- 原生插件
  if (!caps.addons) {
    const originalDlopen = process.dlopen
    process.dlopen = function (...args: Parameters<typeof process.dlopen>): void {
      if (isInternalCall()) {
        originalDlopen.apply(process, args)
        return
      }
      deny('addon', 'process.dlopen')
    } as typeof process.dlopen
  }
}
