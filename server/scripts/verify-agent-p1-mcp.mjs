/**
 * P1-8 回归：Skills 预设覆盖 + MCP 交互式 OAuth（PKCE / device flow / refresh）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-agent-p1-mcp.mjs
 *
 * 覆盖：
 *   - 预设 skills.include / exclude / allowedTools
 *   - authorizationCode + PKCE（loopback 回调 + code_verifier 交换）
 *   - device flow（authorization_pending → access_token）
 *   - refresh_token 自动续期 + token 落盘 / 撤销
 *   - mcpToolPrefix / matchesToolPattern
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const moduleURL = (relative) => pathToFileURL(path.join(SERVER, relative)).href

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-agent-p1-mcp-'))
process.env.WEXORA_SERVER_DATA = dataDir

let failures = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  check(name, a === b, `期望 ${b}，实际 ${a}`)
}

// ---------------------------------------------------------------- Skills
const skillFile = path.join(dataDir, 'skills.json')
fs.writeFileSync(
  skillFile,
  JSON.stringify({
    skills: [
      {
        id: 'user:alpha',
        name: 'alpha',
        description: 'Alpha skill',
        triggers: ['alpha'],
        instruction: 'do alpha',
        allowed_tools: ['fs.read', 'shell'],
        enabled: true,
        priority: 0,
        note: '',
        category: '',
        tags: [],
        version: '',
        dependencies: [],
        permissions: [],
        hit_count: 0,
        last_used_at: 0,
        source: 'user',
        path: '',
        editable: true,
        created_at: 0,
        updated_at: 0,
      },
      {
        id: 'user:beta',
        name: 'beta',
        description: 'Beta skill',
        triggers: ['beta'],
        instruction: 'do beta',
        allowed_tools: ['shell'],
        enabled: true,
        priority: 0,
        note: '',
        category: '',
        tags: [],
        version: '',
        dependencies: [],
        permissions: [],
        hit_count: 0,
        last_used_at: 0,
        source: 'user',
        path: '',
        editable: true,
        created_at: 0,
        updated_at: 0,
      },
    ],
  }),
  'utf8',
)

const { SkillService } = await import(moduleURL('dist/services/skills.js'))
const skills = new SkillService()

eq('未设置预设时命中 alpha', skills.resolveFor('alpha').map((item) => item.name), ['alpha'])
eq(
  'include 强制纳入 beta',
  skills.selectFor('alpha', undefined, { include: ['beta'] }).map((item) => item.name).sort(),
  ['alpha', 'beta'],
)
eq(
  'exclude 排除 beta',
  skills.selectFor('alpha beta', undefined, { exclude: ['beta'] }).map((item) => item.name),
  ['alpha'],
)
eq(
  'include + exclude 同时存在时 exclude 优先',
  skills
    .selectFor('alpha', undefined, { include: ['beta'], exclude: ['beta'] })
    .map((item) => item.name),
  ['alpha'],
)
eq(
  '技能 allowed_tools 交集',
  skills.allowedToolsFor('alpha beta'),
  {
    constrained: true,
    allowed: ['shell'],
    declared: [
      { name: 'alpha', tools: ['fs.read', 'shell'] },
      { name: 'beta', tools: ['shell'] },
    ],
  },
)
eq(
  '预设 allowedTools 进一步收缩',
  skills.allowedToolsFor('alpha', undefined, { allowedTools: ['fs.read'] }).allowed,
  ['fs.read'],
)
eq(
  '预设 allowedTools 与技能无交集时硬拒绝',
  skills.allowedToolsFor('alpha', undefined, { allowedTools: ['net'] }).allowed,
  [],
)
check(
  '预设 include 的技能进入提示词',
  skills.buildPrompt('alpha', undefined, { include: ['beta'] }).includes('## 技能：beta'),
)

// ---------------------------------------------------------------- MCP OAuth
const { McpService } = await import(moduleURL('dist/services/mcp.js'))
const { mcpToolPrefix } = await import(moduleURL('dist/tools/registry.js'))
const { matchesToolPattern } = await import(moduleURL('dist/services/toolPermissions.js'))

const calls = []
let devicePolls = 0
async function mockFetch(input, init = {}) {
  const url = String(input)
  const body = String(init.body ?? '')
  calls.push({ url, body })
  if (url.includes('/device_authorization')) {
    return new Response(
      JSON.stringify({
        device_code: 'DEV1',
        user_code: 'ABCD-1234',
        verification_uri: 'https://auth.example/device',
        expires_in: 600,
        interval: 1,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  if (url.includes('/token')) {
    if (body.includes('device_code=DEV1')) {
      devicePolls += 1
      if (devicePolls === 1) {
        return new Response(JSON.stringify({ error: 'authorization_pending' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({ access_token: 'DEV-AT', refresh_token: 'DEV-RT', expires_in: 3600, scope: 'read write' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (body.includes('grant_type=refresh_token')) {
      return new Response(
        JSON.stringify({ access_token: 'REFRESHED-AT', expires_in: 3600, scope: 'read' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(
      JSON.stringify({ access_token: 'CODE-AT', refresh_token: 'CODE-RT', expires_in: 3600, scope: 'read' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  return new Response('not found', { status: 404 })
}

const mcp = new McpService(undefined, undefined, { fetch: mockFetch })

// authorizationCode + PKCE
const codeServer = mcp.create({
  name: 'oauth-code',
  transport: 'http',
  url: 'http://127.0.0.1:9/mcp',
  auth: {
    type: 'authorizationCode',
    authorizationUrl: 'https://auth.example/authorize',
    tokenUrl: 'https://auth.example/token',
    clientId: 'client-1',
    scopes: ['read'],
  },
})
const start = await mcp.beginAuth(codeServer.id)
check('beginAuth 返回 authorizationCode', start.type === 'authorizationCode')
const authUrl = new URL(start.authUrl)
eq('state 与回调一致', authUrl.searchParams.get('state'), start.state)
eq('PKCE 使用 S256', authUrl.searchParams.get('code_challenge_method'), 'S256')
check(
  'PKCE challenge 为 43 位 base64url',
  /^[A-Za-z0-9_-]{43}$/.test(authUrl.searchParams.get('code_challenge') ?? ''),
)
eq('scope 透传', authUrl.searchParams.get('scope'), 'read')

const callback = await fetch(`${start.redirectUri}?code=CODE-1&state=${start.state}`)
eq('loopback 回调返回 200', callback.status, 200)
const completed = await mcp.completeAuth(codeServer.id, { state: start.state })
check('completeAuth 交换成功', completed.ok === true)
check('authStatus 已授权', mcp.authStatus(codeServer.id).authorized === true)
const codeCall = calls.find((item) => item.body.includes('code=CODE-1'))
check('token 请求携带 code_verifier', codeCall !== undefined && codeCall.body.includes('code_verifier='))
check('token 请求携带 redirect_uri', codeCall !== undefined && codeCall.body.includes('redirect_uri='))

// device flow
const deviceServer = mcp.create({
  name: 'oauth-device',
  transport: 'http',
  url: 'http://127.0.0.1:9/mcp',
  auth: {
    type: 'device',
    tokenUrl: 'https://auth.example/token',
    deviceAuthorizationUrl: 'https://auth.example/device_authorization',
    clientId: 'client-2',
    scopes: ['read', 'write'],
  },
})
const deviceStart = await mcp.beginAuth(deviceServer.id)
eq('beginAuth 返回 device', deviceStart.type, 'device')
eq('device user_code', deviceStart.userCode, 'ABCD-1234')
eq('device verification_uri', deviceStart.verificationUri, 'https://auth.example/device')
const deviceDone = await mcp.completeAuth(deviceServer.id, {
  deviceCode: deviceStart.deviceCode,
  intervalMs: 1_000,
  expiresIn: 30,
})
check('device flow 轮询后授权成功', deviceDone.ok === true)
eq('device scope', mcp.authStatus(deviceServer.id).scope, 'read write')
check('device flow 至少轮询两次', devicePolls >= 2)

// refresh token
const tokenFile = path.join(dataDir, 'mcp-oauth-tokens.json')
check('token 落盘', fs.existsSync(tokenFile))
const stored = JSON.parse(fs.readFileSync(tokenFile, 'utf8'))
stored.tokens[codeServer.id] = {
  accessToken: 'EXPIRED-AT',
  refreshToken: 'CODE-RT',
  expiresAt: Date.now() - 1_000,
}
fs.writeFileSync(tokenFile, JSON.stringify(stored), 'utf8')

const mcp2 = new McpService(undefined, undefined, { fetch: mockFetch })
await mcp2.test(codeServer.id).catch(() => undefined)
check('refresh_token 自动续期', mcp2.authStatus(codeServer.id).authorized === true)
check(
  'refresh 请求使用 refresh_token grant',
  calls.some((item) => item.body.includes('grant_type=refresh_token')),
)
check('撤销授权', mcp2.revokeAuth(codeServer.id).revoked === true)
check('撤销后未授权', mcp2.authStatus(codeServer.id).authorized === false)

// 工具名 / 审批模式
eq('mcpToolPrefix 与注册名一致', mcpToolPrefix('GitHub Server'), 'mcp__GitHub_Server__')
check('matchesToolPattern 精确匹配', matchesToolPattern('fs.read', 'fs.read') === true)
check('matchesToolPattern 通配符', matchesToolPattern('fs.read', 'fs.*') === true)
check('matchesToolPattern 不匹配', matchesToolPattern('shell', 'fs.*') === false)

await mcp.closeAll()
await mcp2.closeAll()

console.log(`\n${failures === 0 ? '全部通过' : `${failures} 项失败`}`)
process.exit(failures === 0 ? 0 : 1)