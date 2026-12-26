#!/usr/bin/env node
/**
 * E-9：依赖钉版、版本线与 lockfile 漂移门禁（挂进 npm run check）。
 * 离线可跑：只读 package.json 与 package-lock.json（CI 在 npm ci 后跑同样成立）。
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"))

const EXACT_RE = /^\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/
const MAIN_DSH_LINE = "0.1.1-rc.2"
/** 跨版本线显式豁免：上游这些包不在 0.1.1-rc.2 版本线上，单独钉死精确版本。 */
const CROSS_LINE_EXEMPTIONS = {
  "@deepseek-ai/dsh-client-ui-brand-official": {
    "version": "0.1.0-rc.8",
    "reason": "上游官方独立版本线包（cordis 插件各自演进），显式钉死到当前 lockfile 解析版本"
  },
  "@deepseek-ai/dsh-client-ui-directory-picker-browse": {
    "version": "0.0.1-rc.3",
    "reason": "上游官方独立版本线包（cordis 插件各自演进），显式钉死到当前 lockfile 解析版本"
  },
  "@deepseek-ai/dsh-client-ui-directory-picker-native": {
    "version": "0.0.1-rc.3",
    "reason": "上游官方独立版本线包（cordis 插件各自演进），显式钉死到当前 lockfile 解析版本"
  },
  "@deepseek-ai/dsh-client-ui-goal": {
    "version": "0.0.1-rc.1",
    "reason": "上游官方独立版本线包（cordis 插件各自演进），显式钉死到当前 lockfile 解析版本"
  },
  "@deepseek-ai/dsh-client-ui-trajectory": {
    "version": "0.0.1-rc.1",
    "reason": "上游官方独立版本线包（cordis 插件各自演进），显式钉死到当前 lockfile 解析版本"
  },
  "@deepseek-ai/dsh-client-ui-workflow-run": {
    "version": "0.0.1-rc.2",
    "reason": "上游官方独立版本线包（cordis 插件各自演进），显式钉死到当前 lockfile 解析版本"
  }
}

const problems = []
const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }
for (const [name, range] of Object.entries(allDeps)) {
  if (!name.startsWith("@deepseek-ai/")) continue
  if (!EXACT_RE.test(range)) {
    problems.push(name + " 版本号未精确钉死：" + range + "（禁止 ^ / ~）")
    continue
  }
  if (name.startsWith("@deepseek-ai/dsh-") && range !== MAIN_DSH_LINE) {
    const ex = CROSS_LINE_EXEMPTIONS[name]
    if (!ex) problems.push(name + " 偏离主版本线 " + MAIN_DSH_LINE + "（" + range + "），且不在跨线豁免清单")
    else {
      if (ex.version !== range) problems.push(name + " 豁免版本 " + ex.version + " 与实际声明 " + range + " 不一致")
      if (!ex.reason || ex.reason.length < 5) problems.push(name + " 豁免缺少理由")
    }
  }
  const lockVer = lock.packages?.["node_modules/" + name]?.version
  if (lockVer !== undefined && lockVer !== range) {
    problems.push(name + " lockfile 解析版本 " + lockVer + " ≠ 钉版 " + range)
  }
}

// lockfile 根依赖声明必须与 package.json 完全一致（防 npm install 后忘提交 lockfile）
for (const section of ["dependencies", "devDependencies"]) {
  const a = pkg[section] || {}
  const b = lock.packages?.[""]?.[section] || {}
  for (const [k, v] of Object.entries(a)) {
    if (b[k] !== v) problems.push("lockfile packages[\"\"]." + section + "[\"" + k + "\"] 漂移：" + String(b[k]) + " ≠ " + v)
  }
  for (const k of Object.keys(b)) {
    if (!(k in a)) problems.push("package.json 已删除依赖 " + k + "，但 lockfile 根声明里仍存在")
  }
}

// legacy-peer-deps 退出路径断言：cordis 必须只有 4.0.1 单版本
const cordisVer = lock.packages?.["node_modules/@deepseek-ai/cordis"]?.version
if (cordisVer !== "4.0.1") problems.push("@deepseek-ai/cordis 版本漂移：" + cordisVer + "（预期单一 4.0.1）")

if (problems.length > 0) {
  console.error("✗ 依赖钉版 / lockfile 一致性检查未通过（" + problems.length + " 项）：")
  for (const p of problems.slice(0, 40)) console.error("  - " + p)
  process.exit(1)
}
console.log("✓ 依赖钉版检查通过：" + Object.keys(allDeps).filter(k=>k.startsWith("@deepseek-ai/")).length + " 个 @deepseek-ai 包全部精确钉版，lockfile 根声明零漂移")
