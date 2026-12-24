/**
 * P2 修复回归：read_file 行号、stat/move/delete、截断提示、wait_for_change pid、
 * apply_patch 审批 diff、job_output 增量、MCP 图片、git 清理未跟踪、子代理用量。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p2-fixes.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const moduleURL = (relative) => pathToFileURL(path.join(SERVER, relative)).href

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p2-fixes-'))
process.env.WEXORA_SERVER_DATA = dataDir
const workspace = path.join(dataDir, 'workspace')
fs.mkdirSync(workspace, { recursive: true })

const { ToolRegistry, runWithToolRoot } = await import(moduleURL('dist/tools/registry.js'))
const { normalizeMcpResult } = await import(moduleURL('dist/tools/registry.js'))
const { JobService } = await import(moduleURL('dist/services/jobs.js'))
const { SessionService } = await import(moduleURL('dist/services/sessions.js'))
const { SubagentService } = await import(moduleURL('dist/services/subagents.js'))
const { runWithAccessModeSession, setSessionAccessMode } = await import(
  moduleURL('dist/services/toolPermissions.js')
)
const gitService = await import(moduleURL('dist/services/git.js'))

let failures = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

const registry = new ToolRegistry()
setSessionAccessMode('p2', 'danger-full-access')
const run = (name, args) =>
  runWithAccessModeSession('p2', () => runWithToolRoot(workspace, () => registry.run(name, args)))

// ------------------------------------------------- read_file 行号（P2-28）

{
  fs.writeFileSync(path.join(workspace, 'lines.txt'), Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join('\n'), 'utf8')
  const result = await run('read_file', { path: 'lines.txt', start_line: 3, max_lines: 2 })
  check('read_file 行号模式返回行号', String(result.content).includes('3\tline-3') && String(result.content).includes('4\tline-4'), String(result.content).slice(0, 60))
  check('read_file 行号模式提示续读', String(result.content).includes('start_line=5'))
  const rest = await run('read_file', { path: 'lines.txt', start_line: 9, max_lines: 5 })
  check('read_file 续读不越界', String(rest.content).includes('9\tline-9') && String(rest.content).includes('10\tline-10'))
}

// ------------------------------------------------- stat / move / delete（P2-29）

{
  fs.writeFileSync(path.join(workspace, 'move-me.txt'), 'hello', 'utf8')
  const stat = await run('stat', { path: 'move-me.txt' })
  check('stat 返回文件类型与大小', stat.isError !== true && stat.output?.type === 'file' && stat.output?.size === 5, JSON.stringify(stat.output))
  const moved = await run('move_file', { from: 'move-me.txt', to: 'nested/moved.txt' })
  check('move_file 移动文件', moved.isError !== true && fs.existsSync(path.join(workspace, 'nested', 'moved.txt')))
  const deleted = await run('delete_file', { path: 'nested/moved.txt' })
  check('delete_file 删除文件', deleted.isError !== true && !fs.existsSync(path.join(workspace, 'nested', 'moved.txt')))
  const dir = await run('delete_file', { path: 'nested' })
  check('delete_file 目录需 recursive', dir.isError === true)
}

// ------------------------------------------------- 截断提示（P2-30）

{
  const result = await run('run_command', { command: 'echo a', max_output_bytes: 1 })
  check('run_command 截断有提示', String(result.content).includes('输出已截断'), String(result.content).slice(0, 80))
}

// ------------------------------------------------- wait_for_change pid（P2-31）

{
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 300)'], { stdio: 'ignore' })
  const result = await run('wait_for_change', { pid: child.pid, timeout_ms: 5_000, interval_ms: 50 })
  check('wait_for_change 等待进程退出', result.isError !== true, String(result.content).slice(0, 60))
}

// ------------------------------------------------- apply_patch 审批 diff（P2-32）

{
  fs.writeFileSync(path.join(workspace, 'patch-me.txt'), 'old\n', 'utf8')
  const preview = registry.dryRun('apply_patch', { edits: [{ path: 'patch-me.txt', old_string: 'old', new_string: 'new' }] })
  check('apply_patch dryRun 带 diff', typeof preview.diff === 'string' && preview.diff.includes('-old') && preview.diff.includes('+new'), String(preview.diff).slice(0, 80))
  check('apply_patch dryRun 不落盘', fs.readFileSync(path.join(workspace, 'patch-me.txt'), 'utf8') === 'old\n')
}

// ------------------------------------------------- job_output 增量（P2-33）

{
  const jobs = new JobService(2)
  const job = jobs.start('echo one && sleep 0.2 && echo two', workspace, { shell: process.platform === 'win32' ? 'cmd' : 'bash' })
  await new Promise((resolve) => setTimeout(resolve, 600))
  const first = jobs.output(job.id, 8000)
  const second = jobs.output(job.id, 8000, first.next_offset)
  check('job_output 支持 since_offset', typeof first.next_offset === 'number' && second.text.length < first.text.length, `first=${first.text.length} second=${second.text.length}`)
  jobs.stop(job.id, true)
}

// ------------------------------------------------- MCP 图片（P2-34）

{
  const normalized = normalizeMcpResult({
    content: [
      { type: 'text', text: '看图' },
      { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
    ],
  })
  check('MCP 图片块转图像', normalized.image?.mimeType === 'image/png' && normalized.image.data === 'aGVsbG8=', JSON.stringify(normalized.image))
}

// ------------------------------------------------- git 清理未跟踪（P2-36）

{
  const repo = path.join(dataDir, 'git-repo')
  fs.mkdirSync(repo, { recursive: true })
  const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
  try {
    git(['init'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'test'])
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n', 'utf8')
    git(['add', '.'])
    git(['commit', '-m', 'init'])
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v2\n', 'utf8')
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'junk\n', 'utf8')
    const result = await gitService.restore(repo, ['.'], 'HEAD', { cleanUntracked: true })
    check('git_restore 恢复已跟踪文件', fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8').trim() === 'v1')
    check('git_restore 清理未跟踪文件', !fs.existsSync(path.join(repo, 'untracked.txt')), `cleaned=${result.cleaned.length}`)
  } catch (error) {
    check('git_restore 清理未跟踪文件', false, String(error).slice(0, 100))
  }
}

// ------------------------------------------------- 子代理用量（P2-37）

{
  const service = new SessionService(
    {
      async *chatStream() {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '子任务完成' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '子任务完成' } }
        yield { type: 'usage', usage: { output_tokens: 42 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    {
      toolList: () => [],
      agentPreset: () => undefined,
      skillsPrompt: () => '',
      memoryPrompt: () => '',
      botPrompt: () => '',
      routeSelection: ({ primary }) => primary,
      tools: { run: async () => ({ content: 'ok', isError: false }) },
    },
  )
  const { sessionId: parent } = service.create({ title: 'parent' })
  const subagents = new SubagentService(service)
  const result = await subagents.runAndWait(parent, '任务', { selection: { provider: 'test', model: 'test' } })
  check('子代理回传 token 用量', result.tokens === 42, `tokens=${result.tokens}`)
  check('子代理回传成本字段', typeof result.cost === 'number', `cost=${result.cost}`)
  subagents.dispose()
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)