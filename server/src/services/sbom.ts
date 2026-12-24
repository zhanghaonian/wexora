/**
 * P2-4：插件 SBOM / 漏洞扫描 / 供应链告警。
 *
 * 只做「可验证的本地事实」：package.json + wexora-lock.json + 已安装的
 * 直接依赖。不联网抓漏洞库；advisory 表可由企业镜像 / CI 注入
 * （<dataDir>/advisories.json 或构造参数），避免把在线查询失败伪装成「无漏洞」。
 */
import fs from 'node:fs'
import path from 'node:path'
import * as semver from 'semver'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export type AdvisorySeverity = 'low' | 'moderate' | 'high' | 'critical'
export type SupplyChainStatus = 'clean' | 'low' | 'high' | 'critical' | 'unknown'

export interface Advisory {
  id: string
  package: string
  affectedRange: string
  severity: AdvisorySeverity
  summary: string
  fix?: string
  aliases?: string[]
}

export interface SbomPackage {
  name: string
  version: string
  integrity?: string
  resolved?: string
  license?: string
  dev?: boolean
}

export interface Sbom {
  spdxVersion: 'SPDX-2.3'
  SPDXID: string
  name: string
  version: string
  generatedAt: string
  plugin: { id: string; version: string | null }
  packages: SbomPackage[]
  source: 'wexora-sbom'
}

export interface AdvisoryFinding {
  advisoryId: string
  package: string
  installedVersion: string
  affectedRange: string
  severity: AdvisorySeverity
  summary: string
  fix?: string
}

export interface SupplyChainReport {
  status: SupplyChainStatus
  findings: AdvisoryFinding[]
  sbomAt: number | null
  packages: number
}

interface LockPackage {
  version: string
  resolved?: string
  integrity?: string | null
}

const MAX_PACKAGES = 2000

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'plugin'
}

function sbomFile(pluginId: string): string {
  return path.join(ensureDataDir(), 'sbom', `${sanitizeId(pluginId)}.json`)
}

function advisoryFile(): string {
  return path.join(ensureDataDir(), 'advisories.json')
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return undefined
  }
}

function parseLockKey(key: string): { name: string; version: string } | undefined {
  const at = key.lastIndexOf('@')
  if (at <= 0) return undefined
  return { name: key.slice(0, at), version: key.slice(at + 1) }
}

function readInstalledPackage(pluginDir: string, name: string): SbomPackage | undefined {
  const file = path.join(pluginDir, 'node_modules', name, 'package.json')
  const pkg = readJson<Record<string, unknown>>(file)
  if (pkg === undefined) return undefined
  const version = typeof pkg.version === 'string' ? pkg.version : undefined
  if (version === undefined) return undefined
  return {
    name,
    version,
    ...(typeof pkg.license === 'string' ? { license: pkg.license } : {}),
  }
}

function mergePackage(map: Map<string, SbomPackage>, pkg: SbomPackage): void {
  const key = `${pkg.name}@${pkg.version}`
  const existing = map.get(key)
  if (existing !== undefined) {
    map.set(key, {
      ...existing,
      ...(existing.integrity === undefined && pkg.integrity !== undefined ? { integrity: pkg.integrity } : {}),
      ...(existing.resolved === undefined && pkg.resolved !== undefined ? { resolved: pkg.resolved } : {}),
      ...(existing.license === undefined && pkg.license !== undefined ? { license: pkg.license } : {}),
    })
    return
  }
  map.set(key, pkg)
}

/** 生成 SPDX-lite SBOM（本地文件事实，不联网）。 */
export function generateSbom(
  pluginDir: string,
  meta: { id?: string; version?: string | null } = {},
): Sbom {
  const pkg = readJson<Record<string, unknown>>(path.join(pluginDir, 'package.json')) ?? {}
  const name = typeof pkg.name === 'string' ? pkg.name : path.basename(pluginDir)
  const version = typeof pkg.version === 'string' ? pkg.version : null
  const lock = readJson<{ packages?: Record<string, LockPackage> }>(path.join(pluginDir, 'wexora-lock.json'))
  const packages = new Map<string, SbomPackage>()

  for (const [key, value] of Object.entries(lock?.packages ?? {})) {
    const parsed = parseLockKey(key)
    if (parsed === undefined || typeof value?.version !== 'string') continue
    mergePackage(packages, {
      name: parsed.name,
      version: value.version,
      ...(typeof value.integrity === 'string' ? { integrity: value.integrity } : {}),
      ...(typeof value.resolved === 'string' ? { resolved: value.resolved } : {}),
    })
  }

  const deps = {
    ...(pkg.dependencies !== null && typeof pkg.dependencies === 'object' ? (pkg.dependencies as Record<string, string>) : {}),
    ...(pkg.optionalDependencies !== null && typeof pkg.optionalDependencies === 'object'
      ? (pkg.optionalDependencies as Record<string, string>)
      : {}),
  }
  for (const dep of Object.keys(deps)) {
    if (packages.size >= MAX_PACKAGES) break
    const installed = readInstalledPackage(pluginDir, dep)
    if (installed !== undefined) mergePackage(packages, installed)
  }

  const rows = [...packages.values()]
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
    .slice(0, MAX_PACKAGES)
  return {
    spdxVersion: 'SPDX-2.3',
    SPDXID: `SPDXRef-wexora-plugin-${sanitizeId(meta.id ?? name)}`,
    name,
    version: meta.version ?? version ?? '0.0.0',
    generatedAt: new Date().toISOString(),
    plugin: { id: meta.id ?? name, version: meta.version ?? version },
    packages: rows,
    source: 'wexora-sbom',
  }
}

function normalizeSeverity(value: unknown): AdvisorySeverity {
  return value === 'critical' || value === 'high' || value === 'moderate' || value === 'low' ? value : 'moderate'
}

/** 解析 advisory 表（数组或 { advisories: [] }）。 */
export function parseAdvisories(raw: unknown): Advisory[] {
  const rows = Array.isArray(raw)
    ? raw
    : raw !== null && typeof raw === 'object' && Array.isArray((raw as { advisories?: unknown[] }).advisories)
      ? (raw as { advisories: unknown[] }).advisories
      : []
  return rows
    .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
    .map((item, index) => ({
      id: typeof item.id === 'string' && item.id.length > 0 ? item.id : `adv-${index + 1}`,
      package: String(item.package ?? ''),
      affectedRange: String(item.affectedRange ?? item.range ?? '*'),
      severity: normalizeSeverity(item.severity),
      summary: String(item.summary ?? ''),
      ...(typeof item.fix === 'string' ? { fix: item.fix } : {}),
      ...(Array.isArray(item.aliases) ? { aliases: item.aliases.map((alias) => String(alias)) } : {}),
    }))
    .filter((item) => item.package.length > 0 && item.affectedRange.length > 0)
}

/** 按 semver 判断已安装版本是否落在受影响区间。 */
export function scanAdvisories(sbom: Sbom, advisories: readonly Advisory[]): AdvisoryFinding[] {
  const findings: AdvisoryFinding[] = []
  for (const pkg of sbom.packages) {
    for (const advisory of advisories) {
      if (advisory.package !== pkg.name) continue
      let affected = false
      try {
        affected = semver.satisfies(pkg.version, advisory.affectedRange)
      } catch {
        affected = false
      }
      if (!affected) continue
      findings.push({
        advisoryId: advisory.id,
        package: pkg.name,
        installedVersion: pkg.version,
        affectedRange: advisory.affectedRange,
        severity: advisory.severity,
        summary: advisory.summary,
        ...(advisory.fix === undefined ? {} : { fix: advisory.fix }),
      })
    }
  }
  return findings
}

export function supplyChainStatus(findings: readonly AdvisoryFinding[]): SupplyChainStatus {
  if (findings.some((item) => item.severity === 'critical')) return 'critical'
  if (findings.some((item) => item.severity === 'high')) return 'high'
  if (findings.some((item) => item.severity === 'moderate' || item.severity === 'low')) return 'low'
  return 'clean'
}

export class SbomService {
  private advisories: Advisory[]

  constructor(advisories: readonly Advisory[] = []) {
    this.advisories = [...advisories]
    if (this.advisories.length === 0) {
      const stored = readJson<unknown>(advisoryFile())
      if (stored !== undefined) this.advisories = parseAdvisories(stored)
    }
  }

  setAdvisories(rows: readonly Advisory[]): void {
    this.advisories = [...rows]
  }

  importAdvisories(file: string): { advisories: number } {
    const parsed = parseAdvisories(readJson<unknown>(file))
    this.advisories = parsed
    safeAtomicWriteFileSync(advisoryFile(), JSON.stringify({ advisories: parsed }, null, 2), 'advisories')
    return { advisories: parsed.length }
  }

  generate(pluginDir: string, meta: { id?: string; version?: string | null } = {}): Sbom {
    const sbom = generateSbom(pluginDir, meta)
    safeAtomicWriteFileSync(sbomFile(sbom.plugin.id), JSON.stringify(sbom, null, 2), 'sbom')
    return sbom
  }

  get(pluginId: string): Sbom | null {
    return readJson<Sbom>(sbomFile(pluginId)) ?? null
  }

  findings(pluginId: string): AdvisoryFinding[] {
    const sbom = this.get(pluginId)
    return sbom === null ? [] : scanAdvisories(sbom, this.advisories)
  }

  report(pluginId: string): SupplyChainReport {
    const sbom = this.get(pluginId)
    if (sbom === null) {
      return { status: 'unknown', findings: [], sbomAt: null, packages: 0 }
    }
    const findings = scanAdvisories(sbom, this.advisories)
    return {
      status: supplyChainStatus(findings),
      findings,
      sbomAt: Date.parse(sbom.generatedAt) || null,
      packages: sbom.packages.length,
    }
  }

  list(): { reports: Array<{ pluginId: string; status: SupplyChainStatus; packages: number; findings: number }> } {
    const dir = path.join(ensureDataDir(), 'sbom')
    let files: string[] = []
    try {
      files = fs.readdirSync(dir).filter((name) => name.endsWith('.json'))
    } catch {
      return { reports: [] }
    }
    const reports = files
      .map((name) => {
        const id = name.slice(0, -5)
        const report = this.report(id)
        return { pluginId: id, status: report.status, packages: report.packages, findings: report.findings.length }
      })
      .sort((a, b) => b.findings - a.findings)
    return { reports }
  }

  advisoriesList(): { advisories: Advisory[] } {
    return { advisories: this.advisories.map((item) => ({ ...item, aliases: [...(item.aliases ?? [])] })) }
  }
}
