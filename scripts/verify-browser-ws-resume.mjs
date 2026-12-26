/**
 * C-5 验证：浏览器实际使用的 WS 下行「断线续传」（离线，不启动 Electron）。
 *
 * 被测对象是**真的后端**：用 esbuild 在内存里把 `server/src/server.ts` 与
 * `server/src/services/events.ts` 打成同一个 bundle（这样 `eventBus` 是同一个
 * 单例），`createServer()` 起在 127.0.0.1 的随机端口上，客户端用 Node 内置的
 * `WebSocket`（undici，与渲染进程里浏览器用的那套 API 同形）真打。
 *
 * 覆盖的续传语义（规格 docs/OPTIMIZATION-POINTS.md:450-467 的目标形态）：
 *   1. 握手 URL 支持 `?since=<seq>`，重连后补齐断线期间的帧；
 *   2. 不重放已经投递过的帧（`since` 就是最后投递到的那一帧的 seq）；
 *   3. 帧上带 `seq`，且跨重连严格 +1（不丢帧、不重复）；
 *   4. 缓冲窗口装不下时发一帧 `event/gap` 并关链（不补发不连续的 seq）；
 *   5. 不带 `?since=` 的新连接不重放（保持改动前行为，基线由 muxBaseline 负责）；
 *   6. 重放帧在基线帧之前；mux / host 两条流互不串台。
 *
 * 运行：`node scripts/verify-browser-ws-resume.mjs`
 */
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')
const require = createRequire(import.meta.url)

let esbuild
try {
  esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))
} catch {
  console.error('找不到 esbuild（仓库 devDependencies 经 vite 间接安装）。请先 `npm install`。')
  process.exit(2)
}

const bundled = esbuild.buildSync({
  stdin: {
    contents:
      "export { createServer } from './server/src/server.ts';\n" +
      "export { eventBus } from './server/src/services/events.ts';\n",
    resolveDir: REPO_ROOT,
    loader: 'ts',
    sourcefile: 'verify-browser-ws-resume-entry.ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  external: ['node:*'],
  target: 'node20',
  logLevel: 'silent',
  define: {
    'import.meta.url': JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'server', 'dist', 'index.js')).href),
  },
})
const { createServer, eventBus } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`
)

// ---------------------------------------------------------------- 断言脚手架
let pass = 0
let fail = 0
const failures = []
function check(name, ok, detail) {
  if (ok) {
    pass += 1
    console.log(`  ✅ ${name}`)
  } else {
    fail += 1
    failures.push(detail === undefined ? name : `${name} — ${detail}`)
    console.log(`  ❌ ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ------------------------------------------------------------- 真 WebSocket 客户端
/** 连一条下行 WS；返回的状态对象会持续收集服务端推来的帧。 */
function openWs(port, pathname) {
  const url = `ws://127.0.0.1:${port}${pathname}`
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    const state = { url, socket, frames: [], closed: false }
    const timer = setTimeout(() => reject(new Error(`connect timeout: ${url}`)), 5000)
    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') {
        state.frames.push({ __binary: true })
        return
      }
      try {
        state.frames.push(JSON.parse(event.data))
      } catch {
        state.frames.push({ __raw: event.data })
      }
    })
    socket.addEventListener('close', () => {
      state.closed = true
    })
    socket.addEventListener('error', () => {})
    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve(state)
    })
  })
}

async function waitForFrames(state, count, timeout = 4000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (state.frames.length >= count) return true
    if (state.closed) return false
    await sleep(10)
  }
  return state.frames.length >= count
}

async function closeWs(state) {
  if (state.closed) return
  state.socket.close()
  const start = Date.now()
  while (!state.closed && Date.now() - start < 2000) await sleep(10)
}

/** 造一帧 `session/event`（载荷形状不重要，这里只关心 seq 与 tag）。 */
function eventFrame(tag) {
  return {
    type: 'session/event',
    sessionId: 's-verify',
    event: { type: 'verify/tick', seq: 1, time: 1, data: { tag } },
  }
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

// --------------------------------------------------------------------- 开始验证
const server = createServer({ host: '127.0.0.1', port: 0 })
const port = await listen(server)
const baselineServer = createServer({
  host: '127.0.0.1',
  port: 0,
  muxBaseline: {
    frames: () => [{ method: 'session/queue', payload: { type: 'session/queue', sessionId: 's-verify', items: [] } }],
  },
})
const baselinePort = await listen(baselineServer)

console.log(`\nC-5 WS 下行断线续传（mux=${port} baseline=${baselinePort}）\n`)

// --- 1. 实时帧 + 帧上的 seq -------------------------------------------------
console.log('1) 实时帧与帧上的 seq')
const live = await openWs(port, '/api/events.mux')
eventBus.publishMux('session/projection', {
  type: 'session/projection',
  sessionId: 's-verify',
  key: 'k',
  value: 1,
  seq: 42,
})
eventBus.publishMux('session/event', eventFrame('live-1'))
eventBus.publishMux('session/event', eventFrame('live-2'))
await waitForFrames(live, 3)
check('T01 实时帧全部到达（3/3）', live.frames.length === 3, `收到 ${live.frames.length}`)
const liveSeqs = live.frames.map((frame) => frame.seq)
check(
  'T02 每帧都带 seq 且严格 +1',
  liveSeqs.every((seq) => typeof seq === 'number') &&
    liveSeqs[1] === liveSeqs[0] + 1 &&
    liveSeqs[2] === liveSeqs[1] + 1,
  JSON.stringify(liveSeqs),
)
check(
  'T03 外壳 seq 不覆盖 payload.seq（session/projection 的水位仍是 42）',
  live.frames[0]?.payload?.seq === 42,
  `payload.seq=${live.frames[0]?.payload?.seq}`,
)
const S1 = liveSeqs[2]

// --- 2. 断线期间产生的帧，重连后补齐 ---------------------------------------
console.log('\n2) 断线续传：补齐断线期间的帧')
await closeWs(live)
eventBus.publishMux('session/event', eventFrame('offline-A'))
eventBus.publishMux('session/event', eventFrame('offline-B'))
const resumed = await openWs(port, `/api/events.mux?since=${S1}`)
await waitForFrames(resumed, 2)
check('T04 重连后补齐断线期间的 2 帧', resumed.frames.length === 2, `收到 ${resumed.frames.length}`)
check(
  'T05 补齐帧的 seq 是 since+1 / since+2（连续）',
  resumed.frames[0]?.seq === S1 + 1 && resumed.frames[1]?.seq === S1 + 2,
  JSON.stringify(resumed.frames.map((frame) => frame.seq)),
)
check(
  'T06 补齐的是断线期间的内容（不丢帧）',
  resumed.frames[0]?.payload?.event?.data?.tag === 'offline-A' &&
    resumed.frames[1]?.payload?.event?.data?.tag === 'offline-B',
  JSON.stringify(resumed.frames.map((frame) => frame.payload?.event?.data?.tag)),
)

// --- 3. 不重放已投递的帧 ----------------------------------------------------
console.log('\n3) 不重放已投递的帧')
const S2 = S1 + 2
const noReplay = await openWs(port, `/api/events.mux?since=${S2}`)
await sleep(200)
check('T07 since=最新 seq 时一帧都不重放', noReplay.frames.length === 0, `收到 ${noReplay.frames.length}`)
eventBus.publishMux('session/event', eventFrame('after-resume'))
await waitForFrames(noReplay, 1)
check(
  'T08 只收到新帧，没有重复投递',
  noReplay.frames.length === 1 && noReplay.frames[0]?.seq === S2 + 1,
  JSON.stringify(noReplay.frames.map((frame) => frame.seq)),
)

// --- 4. 跨重连 seq 继续 +1 --------------------------------------------------
console.log('\n4) 跨重连的 seq 连续性')
const S3 = S2 + 1
eventBus.publishMux('session/event', eventFrame('seq-a'))
eventBus.publishMux('session/event', eventFrame('seq-b'))
await waitForFrames(noReplay, 3)
check(
  'T09 重连后的实时帧 seq 继续 +1（不跳号）',
  noReplay.frames[1]?.seq === S3 + 1 && noReplay.frames[2]?.seq === S3 + 2,
  JSON.stringify(noReplay.frames.map((frame) => frame.seq)),
)

// --- 5. 断档：event/gap + 关链 ---------------------------------------------
console.log('\n5) 缓冲窗口装不下时发 event/gap 并关链')
for (let index = 0; index < 2100; index += 1) {
  eventBus.publishMux('session/event', eventFrame(`bulk-${index}`))
}
const gap = await openWs(port, '/api/events.mux?since=1')
await waitForFrames(gap, 1)
await sleep(150)
check('T10 断档时第一帧是 event/gap', gap.frames[0]?.method === 'event/gap', `method=${gap.frames[0]?.method}`)
check(
  'T11 event/gap 带 since 与 current 水位',
  gap.frames[0]?.payload?.since === 1 && gap.frames[0]?.payload?.current === eventBus.currentSeqOf('mux'),
  JSON.stringify(gap.frames[0]?.payload),
)
check('T12 断档时不补发任何帧（只有 gap 一帧）', gap.frames.length === 1, `收到 ${gap.frames.length}`)
check('T13 断档后服务端主动关链', gap.closed === true, `closed=${gap.closed}`)

// --- 6. 不带 since 的新连接：不重放，能继续收实时帧 -------------------------
console.log('\n6) 不带 since 的新连接（保持改动前行为）')
const fresh = await openWs(port, '/api/events.mux')
await sleep(200)
check('T14 不带 since 不重放陈旧帧', fresh.frames.length === 0, `收到 ${fresh.frames.length}`)
eventBus.publishMux('session/event', eventFrame('fresh-live'))
await waitForFrames(fresh, 1)
check(
  'T15 不带 since 仍能收到实时帧',
  fresh.frames.length === 1 && fresh.frames[0]?.payload?.event?.data?.tag === 'fresh-live',
  JSON.stringify(fresh.frames.map((frame) => frame.payload?.event?.data?.tag)),
)

// --- 7. 非数字 since 降级为 0（补发整个窗口） -------------------------------
console.log('\n7) 非数字 since 降级为 0')
const degraded = await openWs(port, '/api/events.mux?since=not-a-number')
await waitForFrames(degraded, 2000, 6000)
check('T16 补发整个 2000 帧缓冲窗口', degraded.frames.length === 2000, `收到 ${degraded.frames.length}`)
check(
  'T17 补发窗口内 seq 连续无洞',
  degraded.frames.every((frame, index) => index === 0 || frame.seq === degraded.frames[index - 1].seq + 1),
  `首帧 seq=${degraded.frames[0]?.seq} 末帧 seq=${degraded.frames.at(-1)?.seq}`,
)

// --- 8. mux / host 两条流互不串台 ------------------------------------------
console.log('\n8) mux / host 分流')
const muxOnly = await openWs(port, `/api/events.mux?since=${eventBus.currentSeqOf('mux')}`)
eventBus.publishHost('host/session-status', { type: 'host/session-status', sessionId: 's-verify', running: true })
eventBus.publishMux('session/event', eventFrame('mux-only'))
await waitForFrames(muxOnly, 1)
await sleep(120)
check(
  'T18 host 面帧不进 mux 连接',
  muxOnly.frames.length === 1 && muxOnly.frames[0]?.method === 'session/event',
  JSON.stringify(muxOnly.frames.map((frame) => frame.method)),
)

// --- 9. 重放帧在基线帧之前 --------------------------------------------------
console.log('\n9) 重放帧与基线帧的顺序')
const S9 = eventBus.currentSeqOf('mux')
eventBus.publishMux('session/event', eventFrame('replay-1'))
eventBus.publishMux('session/event', eventFrame('replay-2'))
const withBaseline = await openWs(baselinePort, `/api/events.mux?since=${S9}`)
await waitForFrames(withBaseline, 3)
check(
  'T19 先重放（seq 连续）再推基线快照',
  withBaseline.frames.length === 3 &&
    withBaseline.frames[0]?.seq === S9 + 1 &&
    withBaseline.frames[1]?.seq === S9 + 2 &&
    withBaseline.frames[2]?.method === 'session/queue' &&
    withBaseline.frames[2]?.seq === undefined,
  JSON.stringify(withBaseline.frames.map((frame) => [frame.method, frame.seq])),
)

// --- 10. 客户端 schema 不会丢带外壳 seq 的帧 --------------------------------
console.log('\n10) 客户端 schema 兼容性（多一个外壳 seq 字段）')
let zod = null
try {
  zod = require(require.resolve('zod', { paths: [REPO_ROOT] }))
} catch {
  zod = null
}
if (zod === null) {
  check('T20 zod 可用（用于复刻客户端 schema）', false, '仓库里解析不到 zod')
} else {
  // 与 node_modules/@deepseek-ai/dsh-client-connection/lib/client.js:5170 同形：
  // 非严格 object（未知键 strip，不报错）。
  const serverRequestSchema = zod.object({
    type: zod.literal('server-request'),
    rpcId: zod.string(),
    method: zod.string(),
    payload: zod.unknown(),
  })
  // 与 client.js:5641-5646 的 session/projection 分支同形。
  const projectionFrameSchema = zod.object({
    type: zod.literal('session/projection'),
    sessionId: zod.string(),
    key: zod.string(),
    value: zod.unknown(),
    seq: zod.number(),
  })
  const sample = {
    type: 'server-request',
    rpcId: 'r1',
    method: 'session/projection',
    payload: { type: 'session/projection', sessionId: 's-verify', key: 'k', value: 1, seq: 42 },
    seq: 7,
  }
  let envelopeOk = true
  let envelopeDetail = ''
  let payloadOk = true
  let payloadDetail = ''
  try {
    const parsed = serverRequestSchema.parse(sample)
    envelopeOk = parsed.seq === undefined
    envelopeDetail = `parse 后 seq=${String(parsed.seq)}`
  } catch (error) {
    envelopeOk = false
    envelopeDetail = String(error)
  }
  try {
    const parsed = projectionFrameSchema.parse(sample.payload)
    payloadOk = parsed.seq === 42
    payloadDetail = `payload.seq=${String(parsed.seq)}`
  } catch (error) {
    payloadOk = false
    payloadDetail = String(error)
  }
  check('T20 带外壳 seq 的帧仍能被客户端 serverRequestSchema 解析', envelopeOk, envelopeDetail)
  check('T21 外壳 seq 不会污染 payload.seq（投影水位仍为 42）', payloadOk, payloadDetail)
}

// --- 11. mux / host 交错发布不制造假断档 ------------------------------------
console.log('\n11) mux / host 交错发布的游标独立性')
const muxBeforeInterleave = eventBus.currentSeqOf('mux')
for (let i = 0; i < 12; i += 1) {
  eventBus.publishHost('host/session-status', { type: 'host/session-status', sessionId: 's-interleave', running: true })
}
eventBus.publishMux('session/event', eventFrame('after-interleave'))
const interleaved = await openWs(port, `/api/events.mux?since=${muxBeforeInterleave}`)
await waitForFrames(interleaved, 1)
await sleep(120)
check(
  'T22 邻流插帧后按本流游标续传不报假 gap',
  interleaved.frames.length === 1 &&
    interleaved.frames[0]?.method === 'session/event' &&
    interleaved.frames[0]?.payload?.event?.data?.tag === 'after-interleave',
  JSON.stringify(interleaved.frames.map((f) => [f.method, f.seq, f.payload?.event?.data?.tag])),
)
await closeWs(interleaved)

// --- 12. 客户端 ResumableWebApiClient 端到端续传 ----------------------------
console.log('\n12) 客户端 ResumableWebApiClient（?since= 续传 + event/gap 重建）')
const clientBundle = esbuild.buildSync({
  entryPoints: [path.join(REPO_ROOT, 'src/client/resumable-api-client.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  target: 'node20',
  logLevel: 'silent',
})
const { ResumableWebApiClient } = await import(
  `data:text/javascript;base64,${Buffer.from(clientBundle.outputFiles[0].text).toString('base64')}`
)
const tagOf = (frame) => frame?.payload?.event?.data?.tag ?? frame?.event?.data?.tag
const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    sleep(ms).then(() => {
      throw new Error(`timeout: ${label} (${ms}ms)`)
    }),
  ])
{
  const client = new ResumableWebApiClient(`http://127.0.0.1:${port}`)
  try {
    // 第一轮：等 socket open 后再发帧；收到后主动断线（return 触发 finally 关闭 socket）
    let open1
    const open1Promise = new Promise((resolve) => {
      open1 = resolve
    })
    const g1 = client.openMux({}, new AbortController().signal, open1)
    const open1Done = open1Promise
    // 让生成器开始迭代以建立连接
    const a1Promise = g1.next()
    await withTimeout(open1Done, 3000, 'open1')
    eventBus.publishMux('session/event', eventFrame('client-before-disconnect-1'))
    const a1 = await withTimeout(a1Promise, 3000, 'a1')
    check('T23 客户端首轮收到帧并解析出 payload', a1.done === false && a1.value.payload.event.data.tag === 'client-before-disconnect-1')
    await g1.return()
    await sleep(80)

    // 断线期间服务端发的两帧，重连时必须通过 ?since= 补齐且不重发旧帧
    eventBus.publishMux('session/event', eventFrame('client-missed-1'))
    eventBus.publishMux('session/event', eventFrame('client-missed-2'))
    const g2 = client.openMux({}, new AbortController().signal)
    const missed1 = await withTimeout(g2.next(), 3000, 'missed1')
    const missed2 = await withTimeout(g2.next(), 3000, 'missed2')
    check(
      'T24 客户端重连 URL 带 ?since=<最后交付 seq>',
      client.lastUrls.mux.at(-1).includes('?since='),
      client.lastUrls.mux.at(-1),
    )
    check(
      'T25 客户端补齐断线期 2 帧、不重复投递断线前旧帧',
      tagOf(missed1.value) === 'client-missed-1' && tagOf(missed2.value) === 'client-missed-2',
      JSON.stringify([tagOf(missed1.value), tagOf(missed2.value)]),
    )
    await g2.return()
    await sleep(80)

    // 制造断档（把游标挤出 2000 帧窗口）：客户端应识别 event/gap、清游标并结束流
    for (let i = 0; i < 2100; i += 1) eventBus.publishMux('session/event', eventFrame(`client-flood-${i}`))
    const g3 = client.openMux({}, new AbortController().signal)
    const gapResult = await withTimeout(g3.next(), 3000, 'gap')
    check(
      'T26 客户端收到 event/gap 后结束当前流并记录 gap 水位',
      gapResult.done === true && client.lastGap !== undefined && client.lastGap.stream === 'mux',
      JSON.stringify(client.lastGap),
    )
    await g3.return()

    // 再次连接：不应再带 since（走基线快照重建），实时帧正常
    let open4
    const open4Promise = new Promise((resolve) => {
      open4 = resolve
    })
    const g4 = client.openMux({}, new AbortController().signal, open4)
    const livePromise = g4.next()
    await withTimeout(open4Promise, 3000, 'open4')
    eventBus.publishMux('session/event', eventFrame('client-after-gap-live'))
    const live = await withTimeout(livePromise, 3000, 'live-after-gap')
    check(
      'T27 断档重建后重连不再带 ?since 且能正常收实时帧',
      live.done === false && tagOf(live.value) === 'client-after-gap-live' && client.lastUrls.mux.at(-1).endsWith('/api/events.mux'),
      String(client.lastUrls.mux.at(-1)),
    )
    await g4.return()
  } catch (error) {
    check('T23-T27 客户端续传流程无异常', false, String(error))
  }
}

// --------------------------------------------------------------------- 收尾
await closeWs(resumed)
await closeWs(noReplay)
await closeWs(fresh)
await closeWs(degraded)
await closeWs(muxOnly)
await closeWs(withBaseline)
for (const instance of [server, baselineServer]) {
  await new Promise((resolve) => instance.close(() => resolve()))
}

console.log(`\n${pass}/${pass + fail} 项通过`)
if (fail > 0) {
  console.log('\n失败项：')
  for (const item of failures) console.log(`  - ${item}`)
  process.exit(1)
}