/**
 * L-10 模型对比升级验证：并行、失败隔离、cost/score/expect 位置、repeats 方差、LLM 裁判计费。
 * 用法（先 `npm run build:server`）：node server/scripts/verify-llm-compare.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-llm-compare-'))
process.env.WEXORA_SERVER_DATA = tmp

const { runModelCompare, scoreExpectDetail, parseJudgeReply } = await import(
  pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'modelCompare.js')).href
)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  // ①② 3 个模型（1 个必失败且慢失败）并行，总耗时 ≈ 最慢而非三者之和
  const delays = { 'm-slow': 320, 'm-mid': 220, 'm-fail': 280 }
  const started = Date.now()
  const parallel = await runModelCompare({
    prompt: '答案是 42',
    models: [
      { provider: 'p', model: 'm-slow' },
      { provider: 'p', model: 'm-mid' },
      { provider: 'p', model: 'm-fail' },
    ],
    repeats: 1,
    expect: '42',
    runner: async (_provider, model) => {
      await sleep(delays[model] ?? 50)
      if (model === 'm-fail') throw new Error('upstream boom')
      return { text: model === 'm-slow' ? '答案就是 42，没错' : '我不知道', usage: { input_tokens: 100, output_tokens: 50 } }
    },
  })
  const elapsed = Date.now() - started
  const serialSum = delays['m-slow'] + delays['m-mid'] + delays['m-fail']
  check('① 3 模型并行总耗时接近最慢模型而非总和', elapsed < serialSum * 0.7, `elapsed=${elapsed}ms serial=${serialSum}ms`)
  check('② 失败模型带 error 且不阻塞其余模型', parallel.results.length === 3 && parallel.results[2]?.error?.includes('boom') && parallel.results[0]?.error === undefined && parallel.results[0]?.text.includes('42'), JSON.stringify(parallel.results.map((r) => ({ m: r.model, err: r.error, text: r.text }))))

  // ③ cost / score / usage / expect 位置与命中数
  const r0 = parallel.results[0]
  check('③ cost > 0 且有 usage 明细', r0.cost > 0 && r0.costMean > 0 && r0.usage !== undefined, JSON.stringify({ cost: r0.cost, usage: r0.usage }))
  check('③ score 落在 0..1 且 costPerPoint 可算', typeof r0.score === 'number' && r0.score >= 0 && r0.score <= 1 && r0.costPerPoint >= 0, JSON.stringify({ score: r0.score, cpp: r0.costPerPoint }))
  check('③ expect 模式返回匹配位置与命中数', Array.isArray(r0.expectPositions) && r0.expectPositions.length >= 1 && r0.expectCount >= 1, JSON.stringify({ pos: r0.expectPositions, count: r0.expectCount }))
  check('② 失败模型 score 为 0', parallel.results[2].score === 0, String(parallel.results[2].score))

  // 正则 expect 部分匹配与命中计数
  const regexDetail = scoreExpectDetail('foo 12 and foo 34 and bar 56', '/\\d+/g')
  check('③ expect 支持正则并统计全部命中数', regexDetail.count === 3 && regexDetail.positions.length === 3, JSON.stringify(regexDetail))

  // ④ repeats=3 时 scoreStd > 0 且 costMean 是单次均值
  const counters = {}
  const rep = await runModelCompare({
    prompt: 'hi',
    models: [{ provider: 'p', model: 'var' }],
    repeats: 3,
    expect: '42',
    runner: async (_provider, model) => {
      counters[model] = (counters[model] ?? 0) + 1
      const n = counters[model]
      return { text: n === 1 ? '42' : n === 2 ? 'nope' : '42 again', cost: 0.002, ttftMs: 30 + n }
    },
  })
  const vr = rep.results[0]
  check('④ repeats=3 返回 scoreMean / scoreStd（方差 > 0）与 costMean', vr.scoreMean > 0 && vr.scoreMean < 1 && vr.scoreStd > 0 && Math.abs(vr.costMean - 0.002) < 1e-9 && vr.repeats === 3, JSON.stringify({ mean: vr.scoreMean, std: vr.scoreStd, costMean: vr.costMean }))

  // LLM 裁判：返回 0..1 分与 reason，裁判成本计入 cost 且单独记录 judgeCostUsd
  const judged = await runModelCompare({
    prompt: '解释递归',
    models: [{ provider: 'p', model: 'candidate' }],
    repeats: 2,
    judge: { mode: 'llm', rubric: '解释准确', judgeModel: { provider: 'p', model: 'cheap-judge' } },
    runner: async (_provider, model, text) => {
      if (model === 'cheap-judge') {
        await sleep(5)
        return { text: '{"score": 0.75, "reason": "基本准确"}', cost: 0.0005 }
      }
      return { text: '递归是函数调用自身', cost: 0.01, ttftMs: 12 }
    },
  })
  const jr = judged.results[0]
  check('LLM 裁判给出分数与 reason，裁判费用计入总 cost 并单列', jr.scoreMean === 0.75 && jr.judgeReason === '基本准确' && jr.judgeCostUsd > 0 && jr.costMean > jr.cost / 2 - 0.01 && jr.costMean > 0.01, JSON.stringify({ mean: jr.scoreMean, reason: jr.judgeReason, cost: jr.cost, costMean: jr.costMean, judgeCostUsd: jr.judgeCostUsd }))

  // 单次超时保护：忽略 signal 的 runner 也会被 withTimeout 截断
  const tStart = Date.now()
  const timedOut = await runModelCompare({
    prompt: 'slow',
    models: [{ provider: 'p', model: 'hang' }],
    repeats: 1,
    timeoutMs: 200,
    runner: async () => {
      await sleep(5_000)
      return { text: 'too late' }
    },
  })
  check('单次调用超时（即使 runner 忽略 signal）不无限挂起', Date.now() - tStart < 1_500 && timedOut.results[0]?.error !== undefined, `elapsed=${Date.now() - tStart}ms`)

  check('parseJudgeReply 兜底解析纯数字分数', parseJudgeReply('评分：0.6').score === 0.6, JSON.stringify(parseJudgeReply('评分：0.6')))
} catch (error) {
  check('执行未抛异常', false, error?.stack ?? String(error))
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? ` — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
