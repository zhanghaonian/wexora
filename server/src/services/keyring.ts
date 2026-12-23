/**
 * 凭据主密钥的保存后端。
 *
 * 目标：密钥**不与密文放在同一个目录**。Windows 上用 DPAPI（CurrentUser）
 * 把 32 字节主密钥加密后再落盘；DPAPI 的主密钥由登录用户的凭据保护，
 * 换用户 / 拷贝文件 / 恶意插件直接读文件都拿不到明文。
 *
 * 降级：DPAPI 不可用（非 Windows、PowerShell 被策略禁用、系统 API 失败）时
 * 回落到旧的明文 key 文件，并在启动日志里打警告。降级是**可用性优先**，
 * 不是安全首选；日志里必须能看见。
 *
 * 兼容：旧的 `.credential-key`（hex 明文）会被读取、用 DPAPI 重新加密、
 * 然后删除，用户无感。
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'

const KEY_BYTES = 32
const DPAPI_FILE = '.credential-key.dpapi'
const LEGACY_FILE = '.credential-key'

/**
 * DPAPI 的 PowerShell 封装。用 stdin 传 base64，避免密钥出现在命令行
 * （Windows 上命令行会被其它进程读到）。
 */
const PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$mode = [Environment]::GetEnvironmentVariable('WEXORA_DPAPI_MODE')
$raw = [Console]::In.ReadToEnd().Trim()
if ($raw.Length -eq 0) { throw 'empty input' }
$b = [Convert]::FromBase64String($raw)
if ($mode -eq 'protect') {
  $p = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, 'CurrentUser')
  [Console]::Out.Write([Convert]::ToBase64String($p))
} else {
  $u = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, 'CurrentUser')
  [Console]::Out.Write([Convert]::ToBase64String($u))
}
`

function dpapi(input: Buffer, mode: 'protect' | 'unprotect'): Buffer | undefined {
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(PS_SCRIPT, 'utf16le').toString('base64')],
      {
        input: input.toString('base64'),
        encoding: 'utf8',
        timeout: 20_000,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        maxBuffer: 1024 * 1024,
        env: { ...process.env, WEXORA_DPAPI_MODE: mode },
      },
    )
    const text = String(out).trim()
    if (text.length === 0) return undefined
    return Buffer.from(text, 'base64')
  } catch (error) {
    console.warn('[wexora-server] DPAPI 不可用，凭据密钥将回落到本地文件：', error instanceof Error ? error.message : String(error))
    return undefined
  }
}

function readLegacyKey(file: string): Buffer | undefined {
  try {
    const text = fs.readFileSync(file, 'utf8').trim()
    if (!/^[0-9a-f]{64}$/i.test(text)) return undefined
    return Buffer.from(text, 'hex')
  } catch {
    return undefined
  }
}

function writeLegacyKey(file: string, key: Buffer): void {
  try {
    fs.writeFileSync(file, key.toString('hex'), { mode: 0o600 })
  } catch (error) {
    console.warn('[wexora-server] 凭据密钥文件写入失败：', error instanceof Error ? error.message : String(error))
  }
}

let cached: Buffer | undefined

/**
 * 取（或创建）凭据主密钥。进程内缓存，只调用一次 PowerShell。
 */
export function loadOrCreateKey(): Buffer {
  if (cached !== undefined) return cached
  const dir = ensureDataDir()
  const dpapiFile = path.join(dir, DPAPI_FILE)
  const legacyFile = path.join(dir, LEGACY_FILE)

  // 1) 已有 DPAPI 信封：解出来。
  try {
    const protectedBlob = Buffer.from(fs.readFileSync(dpapiFile, 'utf8').trim(), 'base64')
    const plain = dpapi(protectedBlob, 'unprotect')
    if (plain !== undefined && plain.length === KEY_BYTES) {
      cached = plain
      return plain
    }
    console.warn('[wexora-server] DPAPI 信封解不开，尝试重建凭据密钥')
    // 保留现场：可能是升级 / 换用户 / 文件损坏，重建前先备份，便于人工恢复。
    try {
      fs.renameSync(dpapiFile, `${dpapiFile}.bak`)
    } catch {
      /* ignore */
    }
  } catch {
    /* 文件不存在或读失败，走下面的分支 */
  }

  // 2) 旧明文 key：升级成 DPAPI 信封。
  const legacy = readLegacyKey(legacyFile)
  if (legacy !== undefined) {
    const protectedBlob = dpapi(legacy, 'protect')
    if (protectedBlob !== undefined) {
      try {
        fs.writeFileSync(dpapiFile, protectedBlob.toString('base64'), { mode: 0o600 })
        fs.rmSync(legacyFile, { force: true })
      } catch (error) {
        console.warn('[wexora-server] 凭据密钥升级写盘失败：', error instanceof Error ? error.message : String(error))
      }
    }
    cached = legacy
    return legacy
  }

  // 3) 首次运行：生成新密钥。
  const key = randomBytes(KEY_BYTES)
  const protectedBlob = dpapi(key, 'protect')
  if (protectedBlob !== undefined) {
    try {
      fs.writeFileSync(dpapiFile, protectedBlob.toString('base64'), { mode: 0o600 })
    } catch (error) {
      console.warn('[wexora-server] 凭据密钥信封写盘失败：', error instanceof Error ? error.message : String(error))
      writeLegacyKey(legacyFile, key)
    }
  } else {
    writeLegacyKey(legacyFile, key)
  }
  cached = key
  return key
}

/** 测试 / 迁移用：清掉进程内缓存。 */
export function resetKeyCache(): void {
  cached = undefined
}

/**
 * 写入一把新主密钥（轮换用）。优先写 DPAPI 信封，失败才回落到明文文件。
 * 写成功后清掉旧的明文 key，避免两套并存。
 */
export function storeKey(key: Buffer): void {
  const dir = ensureDataDir()
  const dpapiFile = path.join(dir, DPAPI_FILE)
  const legacyFile = path.join(dir, LEGACY_FILE)
  const protectedBlob = dpapi(key, 'protect')
  if (protectedBlob !== undefined) {
    fs.writeFileSync(dpapiFile, protectedBlob.toString('base64'), { mode: 0o600 })
    try {
      fs.rmSync(legacyFile, { force: true })
    } catch {
      /* ignore */
    }
  } else {
    writeLegacyKey(legacyFile, key)
  }
  cached = key
}
