/**
 * 五大核心能力端到端验证（构建后运行）：
 *   npm run build:server && node server/scripts/verify-capabilities.mjs
 *
 * 覆盖：
 *   - 工具注册、分组、权限、超时；
 *   - design_render 模板/自定义 HTML/溢出检测/PDF；
 *   - browser_cdp 真实 Chrome/Edge：snapshot ref、fill、select、click、wait、upload、console、多标签、screenshot、pdf；
 *   - office_write docx/xlsx/pptx/pdf 与 chart_svg（Python 独立校验 ZIP CRC、全部 XML 语法与内部 rels 目标）；
 *   - computer_use 截图与 UIAutomation 独立测试窗口 setValue + invoke；
 *   - image_generate 自动凭据解析、多图补齐、参考图 edits、预览回传。
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-cap-e2e-'))
const workspace = path.join(tmpRoot, 'workspace')
fs.mkdirSync(workspace, { recursive: true })
process.env['WEXORA_SERVER_DATA'] = path.join(tmpRoot, 'data')
process.env['WEXORA_SKIP_MARKET_WARMUP'] = '1'

const dist = (...parts) => pathToFileURL(path.join(SERVER_ROOT, 'dist', ...parts)).href
const { ToolRegistry } = await import(dist('tools', 'registry.js'))
const { registerEnhancedCapabilityTools } = await import(dist('tools', 'capabilityTools.js'))
const { runWithAccessModeSession, setSessionAccessMode } = await import(dist('services', 'toolPermissions.js'))
const { closeBrowser, findBrowserExecutable } = await import(dist('services', 'browserCdp.js'))
const { buildCapabilityGuidance } = await import(dist('services', 'capabilityGuidance.js'))

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${String(detail).slice(0, 600)}`}`)
}

const SESSION_ID = 'cap-e2e-session'
setSessionAccessMode(SESSION_ID, 'danger-full-access')

// ------------------------------------------------------------------ 测试网页服务

const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const webServer = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Wexora 自动化测试页</title></head>
<body style="font-family:sans-serif;padding:30px">
<h1>自动化测试表单</h1>
<label for="nameInput">姓名输入</label><input id="nameInput" name="username" aria-label="姓名输入" placeholder="请输入姓名" style="display:block;margin:12px 0;padding:8px;width:260px">
<select id="colorSelect" aria-label="颜色选择" style="display:block;margin:12px 0;padding:6px;width:280px"><option value="red">红色</option><option value="blue">蓝色</option></select>
<input type="file" id="fileInput" aria-label="文件上传" style="display:block;margin:12px 0">
<button id="submitBtn" style="padding:10px 20px">提交信息</button>
<p id="result" style="margin-top:20px;font-size:18px">尚未提交</p>
<a href="/second" style="display:block;margin-top:20px">前往第二页</a>
<script>
document.getElementById('submitBtn').addEventListener('click', () => {
  console.log('form-submitted-event');
  const v = document.getElementById('nameInput').value;
  const c = document.getElementById('colorSelect').value;
  setTimeout(() => { document.getElementById('result').textContent = '欢迎 ' + v + ' 选择 ' + c; }, 350);
});
</script>
</body></html>`)
    return
  }
  if (url.pathname === '/second') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><meta charset="utf-8"><title>第二页</title></head><body><h1>第二页已到达</h1></body></html>')
    return
  }
  res.writeHead(404)
  res.end('not found')
})

let imageRequestCount = 0
const imageServer = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    if (req.url === '/cdn/generated.png') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(PIXEL_PNG)
      return
    }
    imageRequestCount += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url && req.url.includes(':generateContent')) {
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: PIXEL_PNG.toString('base64') } }] } }] }))
      return
    }
    if (req.url && req.url.includes('/images/edits')) {
      res.end(JSON.stringify({ data: [{ b64_json: PIXEL_PNG.toString('base64'), revised_prompt: 'edited via reference' }] }))
      return
    }
    if (req.url && req.url.includes('url-mode')) {
      res.end(JSON.stringify({ data: [{ url: `http://127.0.0.1:${imageServer.address().port}/cdn/generated.png` }] }))
      return
    }
    // 故意每次只返回 1 张，验证工具对 count=2 的自动补齐。
    res.end(JSON.stringify({ data: [{ b64_json: PIXEL_PNG.toString('base64'), revised_prompt: 'mock prompt' }] }))
    void body
  })
})

let testWinProc = null
const cleanup = async () => {
  try { closeBrowser() } catch {}
  if (testWinProc !== null) {
    try { testWinProc.kill() } catch {}
    if (testWinProc.pid !== undefined) {
      try { spawn('taskkill', ['/pid', String(testWinProc.pid), '/T', '/F'], { stdio: 'ignore' }).unref() } catch {}
    }
  }
  await new Promise((resolve) => webServer.close(resolve))
  await new Promise((resolve) => imageServer.close(resolve))
  try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 }) } catch {}
}
process.on('exit', () => {
  if (testWinProc !== null && testWinProc.pid !== undefined) {
    try { spawn('taskkill', ['/pid', String(testWinProc.pid), '/T', '/F'], { stdio: 'ignore' }).unref() } catch {}
  }
})

try {
  await new Promise((resolve) => webServer.listen(0, '127.0.0.1', resolve))
  await new Promise((resolve) => imageServer.listen(0, '127.0.0.1', resolve))
  const webBase = `http://127.0.0.1:${webServer.address().port}`
  const imgBase = `http://127.0.0.1:${imageServer.address().port}`

  const registry = new ToolRegistry({}, {}, {}, {}, { root: workspace })
  registerEnhancedCapabilityTools({
    registry,
    llm: {
      resolveRoute: (provider) => ({
        api: provider === 'gemini' ? 'gemini-generateContent' : 'openai-completions',
        baseURL: provider === 'gemini' ? `${imgBase}/v1beta` : `${imgBase}/v1`,
        apiKey: `${provider}-mock-key`,
        models: [{ id: provider === 'gemini' ? 'gemini-2.5-flash-image' : 'gpt-image-1' }],
      }),
    },
    credentials: { resolve: () => undefined },
    settingsValue: (ns) => (ns === 'llm-pi-ai' ? { providers: { openai: { models: [{ id: 'gpt-image-1' }] } } } : {}),
  })

  const runTool = (name, args) =>
    runWithAccessModeSession(SESSION_ID, () => registry.run(name, args, { sessionId: SESSION_ID }))

  // ------------------------------------------------------------ 1. 工具面与权限

  const names = registry.list().map((t) => t.name)
  check('新工具 design_render / computer_use 已注册', names.includes('design_render') && names.includes('computer_use'))
  const officeTool = registry.list().find((t) => t.name === 'office_write')
  const officeFormats = officeTool?.inputSchema?.properties?.format?.enum ?? []
  check('office_write format 覆盖 pdf', officeFormats.includes('pdf'), JSON.stringify(officeFormats))
  const perms = registry.listWithPermissions()
  const designPerm = perms.find((p) => p.name === 'design_render')
  const compPerm = perms.find((p) => p.name === 'computer_use')
  check('新工具权限正确登记（write / exec 且需审批）', designPerm?.category === 'write' && designPerm?.approval === 'always' && compPerm?.category === 'exec' && compPerm?.approval === 'always')
  const groups = registry.groups().map((g) => g.group)
  check('工具分组包含 design / browser / computer / office', ['design', 'browser', 'computer', 'office'].every((g) => groups.includes(g)), groups.join(','))
  const guidance = buildCapabilityGuidance(registry.list())
  check('会话能力指引覆盖五项能力', ['视觉设计与图片创作', '文件与办公交付物', '浏览器自动化', '电脑桌面操作'].every((s) => guidance.includes(s)))

  // ------------------------------------------------------------ 2. 设计渲染

  const poster = await runTool('design_render', {
    path: 'output/poster.png',
    template: 'poster',
    theme: 'gradient',
    badge: 'WEXORA 2027',
    title: '春季新品发布会',
    subtitle: '把复杂留给系统，把灵感交给你',
    body: '全新智能设计引擎正式发布，让每一张海报、每一份演示文稿都清晰动人。',
    footer: '线上直播 · 预约开启',
    items: [
      { value: '6 套', label: '视觉主题' },
      { value: 'AI 驱动', label: '智能排版自检' },
      { value: '一键', label: '导出高清大图' },
    ],
  })
  const posterPath = path.join(workspace, 'output', 'poster.png')
  check('design_render 模板海报生成 PNG + HTML + 预览图', poster.isError !== true && fs.existsSync(posterPath) && fs.existsSync(posterPath.replace(/\.png$/, '.html')) && poster.image?.mimeType === 'image/jpeg' && poster.output?.width === 2160, JSON.stringify(poster).slice(0, 300))

  const overflow = await runTool('design_render', {
    path: 'output/overflow-test.png',
    width: 500,
    height: 400,
    html: '<div style="width:80px;overflow:hidden;white-space:nowrap;font-size:24px">这是一段非常非常长一定会被截断的中文标题文本</div>',
  })
  check('design_render 自动检测文字截断并给出 warnings', overflow.isError !== true && Array.isArray(overflow.output?.warnings) && overflow.output.warnings.length > 0, JSON.stringify(overflow.output))

  const pdfDesign = await runTool('design_render', {
    path: 'output/poster-print.pdf',
    format: 'pdf',
    page_size: 'A4',
    title: '发布会海报',
    subtitle: '正式 PDF 输出验证',
  })
  const pdfDesignPath = path.join(workspace, 'output', 'poster-print.pdf')
  check('design_render 导出 PDF 带预览', pdfDesign.isError !== true && fs.existsSync(pdfDesignPath) && fs.readFileSync(pdfDesignPath).subarray(0, 5).toString() === '%PDF-' && pdfDesign.image !== undefined, JSON.stringify(pdfDesign).slice(0, 300))

  // ------------------------------------------------------------ 3. 浏览器自动化

  const browserPath = findBrowserExecutable()
  check('找到本机 Chrome / Edge 浏览器可执行文件', browserPath !== undefined, String(browserPath))

  if (browserPath !== undefined) {
    const opened = await runTool('browser_cdp', { action: 'open', url: webBase, headless: true })
    check('browser_cdp open 打开本地测试页', opened.isError !== true, opened.content)

    const snap = await runTool('browser_cdp', { action: 'snapshot' })
    const elements = snap.output?.elements ?? []
    const inputEl = elements.find((e) => e.tag === 'input' && e.type !== 'file')
    const selectEl = elements.find((e) => e.tag === 'select')
    const btnEl = elements.find((e) => e.text === '提交信息')
    check('snapshot 返回表单元素 ref 与 label', inputEl?.ref !== undefined && selectEl?.ref !== undefined && btnEl?.ref !== undefined, JSON.stringify(snap.output?.elements))

    const fill = await runTool('browser_cdp', { action: 'fill', ref: inputEl?.ref, value: '测试用户爸爸' })
    const sel = await runTool('browser_cdp', { action: 'select', ref: selectEl?.ref, value: 'blue' })
    check('browser_cdp 按 ref 填充文本与下拉选择', fill.isError !== true && sel.isError !== true, `${fill.content} / ${sel.content}`)

    const click = await runTool('browser_cdp', { action: 'click', ref: btnEl?.ref })
    const waited = await runTool('browser_cdp', { action: 'wait', text: '欢迎 测试用户爸爸 选择 blue', timeout_ms: 5_000 })
    const textAfter = await runTool('browser_cdp', { action: 'text', selector: '#result' })
    check('点击提交后异步渲染结果可被 wait 捕获', click.isError !== true && waited.isError !== true && textAfter.output?.text === '欢迎 测试用户爸爸 选择 blue', textAfter.content)

    fs.writeFileSync(path.join(workspace, 'upload-sample.txt'), 'hello upload')
    const up = await runTool('browser_cdp', { action: 'upload', selector: '#fileInput', files: ['upload-sample.txt'] })
    const fileCount = await runTool('browser_cdp', { action: 'eval', expression: 'document.getElementById("fileInput").files.length' })
    check('upload 通过 DOM.setFileInputFiles 设置本地文件', up.isError !== true && fileCount.output?.value === 1, `${up.content} / ${JSON.stringify(fileCount.output)}`)

    const logs = await runTool('browser_cdp', { action: 'console' })
    check('console 捕获页面 console.log 事件', Array.isArray(logs.output) && logs.output.some((l) => l.includes('form-submitted-event')), JSON.stringify(logs.output))

    const tabsBefore = await runTool('browser_cdp', { action: 'tabs' })
    const newTab = await runTool('browser_cdp', { action: 'new_tab', url: `${webBase}/second` })
    const tabsAfter = await runTool('browser_cdp', { action: 'tabs' })
    const closeTab = await runTool('browser_cdp', { action: 'close_tab' })
    check('多标签页 new / list / close 正常', tabsAfter.output?.length >= (tabsBefore.output?.length ?? 1) + 1 && newTab.isError !== true && tabsAfter.output.some((t) => t.title === '第二页' && t.active) && closeTab.isError !== true, JSON.stringify(tabsAfter.output))

    const bShot = await runTool('browser_cdp', { action: 'screenshot', path: 'output/web-shot.png', full_page: true })
    const bPdf = await runTool('browser_cdp', { action: 'pdf', path: 'output/web-page.pdf' })
    check('browser_cdp screenshot / pdf 落盘并回传图像', bShot.isError !== true && bShot.image?.mimeType === 'image/png' && fs.existsSync(path.join(workspace, 'output', 'web-shot.png')) && fs.readFileSync(path.join(workspace, 'output', 'web-page.pdf')).subarray(0, 5).toString() === '%PDF-')

    const blocked = await runTool('browser_cdp', { action: 'open', url: 'http://169.254.169.254/latest/meta-data/' })
    check('browser_cdp 拒绝云元数据内网地址（SSRF 防护）', blocked.isError === true, blocked.content)

    await runTool('browser_cdp', { action: 'close' })
  }

  // ------------------------------------------------------------ 4. Office 与图表

  const docx = await runTool('office_write', {
    path: 'output/report.docx',
    format: 'docx',
    title: '智能设计能力验证报告',
    author: 'Wexora 测试',
    paragraphs: [
      { level: 1, text: '一、设计能力概览' },
      { text: '本报告由增强后的 office_write 自动生成，包含标题层级、引用、提示框、表格与嵌入图片。' },
      { type: 'quote', text: '设计的本质是信息的清晰传递。' },
      { type: 'callout', text: '注意：XLSX 中的公式在 Excel 打开时会自动重算。' },
      { level: 2, text: '1.1 数据汇总表' },
      { type: 'table', headers: ['模块', '状态', '评分'], rows: [['视觉设计', '已验证', 9.5], ['文件生成', '已验证', 9.8]] },
      { type: 'image', image_path: 'output/poster.png', width_cm: 12 },
      { type: 'code', text: 'const poster = await render({ template: "poster" });\nconsole.log(poster);' },
      { type: 'pagebreak' },
      { level: 3, text: '附录：第二页说明' },
    ],
  })
  check('office_write 生成图文 DOCX', docx.isError !== true && fs.existsSync(path.join(workspace, 'output', 'report.docx')), docx.content)

  const xlsx = await runTool('office_write', {
    path: 'output/data.xlsx',
    format: 'xlsx',
    sheets: [
      {
        name: '季度营收',
        title: '2027 年季度营收与达成率',
        headers: ['季度', '营收（元）', '达成率', '是否达标'],
        rows: [
          ['Q1', 120000, 0.86, true],
          ['Q2', 156000, 1.04, true],
          ['Q3', 98000, 0.72, false],
          ['合计', '=SUM(B3:B5)', { formula: 'AVERAGE(C3:C5)', format: 'percent' }, ''],
        ],
        columnFormats: ['text', 'currency', 'percent', 'text'],
        tabColor: '2F6BFF',
      },
    ],
  })
  check('office_write 生成带公式 XLSX', xlsx.isError !== true && xlsx.output?.formulas >= 2, xlsx.content)

  const pptx = await runTool('office_write', {
    path: 'output/deck.pptx',
    format: 'pptx',
    theme: 'minimal',
    preset: 'pitch',
    footer_text: 'Wexora 内部评审',
    slides: [
      { title: '智能设计新范式', subtitle: '从创意到交付的一站式智能体', notes: '开场介绍整体愿景' },
      { title: '核心能力指标', layout: 'metrics', metrics: [{ value: '5 大', label: '核心能力域' }, { value: '12+', label: 'PPT 版式' }, { value: '100%', label: '本地可验证' }] },
      { title: '视觉稿展示', image: 'output/poster.png', bullets: ['精准中文排版', '自动生成高清图', '预览自检闭环'], image_caption: '春季新品海报初稿', notes: '展示海报效果' },
      { title: '增长趋势', layout: 'chart', chart: { type: 'line', labels: ['1月', '2月', '3月', '4月'], values: [12, 19, 28, 45] } },
      { title: '对比分析', layout: 'compare', leftTitle: '旧方式', left: ['手动排版慢', '文案易溢出'], rightTitle: '新方式', right: ['模板自动布局', '警告自动提示'] },
      { title: '谢谢观看', subtitle: '欢迎反馈', layout: 'closing' },
    ],
  })
  check('office_write 生成多版式 PPTX（配图/指标/图表/备注）', pptx.isError !== true && fs.existsSync(path.join(workspace, 'output', 'deck.pptx')), pptx.content)

  const officePdf = await runTool('office_write', {
    path: 'output/brief.pdf',
    format: 'pdf',
    title: '一页纸交付简报',
    page_size: 'A4',
    paragraphs: [{ level: 1, text: '核心结论' }, { text: '五项能力增强已完成并接入工具链。' }, { type: 'table', headers: ['能力', '状态'], rows: [['设计', '可用'], ['生图', '可用']] }],
  })
  check('office_write format=pdf 生成 PDF', officePdf.isError !== true && officePdf.image !== undefined, officePdf.content)

  const chart = await runTool('chart_svg', {
    path: 'output/chart.svg',
    type: 'bar',
    title: '多系列含负值对比',
    labels: ['Q1', 'Q2'],
    series: [{ name: '本期', values: [120, -30] }, { name: '上期', values: [90, 45] }],
  })
  check('chart_svg 多系列负值图表生成', chart.isError !== true && fs.existsSync(path.join(workspace, 'output', 'chart.svg')))

  // Python 独立校验 ZIP CRC + XML 语法 + 内部关系目标
  const pyScript = String.raw`
import sys, os, zipfile, posixpath
import xml.etree.ElementTree as ET

root = sys.argv[1]
office_files = []
for dp, _, fns in os.walk(root):
    for fn in fns:
        if fn.endswith(('.docx', '.xlsx', '.pptx')):
            office_files.append(os.path.join(dp, fn))
if len(office_files) < 3:
    print('expected >=3 office files, got', len(office_files)); sys.exit(1)

for f in office_files:
    z = zipfile.ZipFile(f)
    bad = z.testzip()
    if bad is not None:
        print('CRC mismatch', f, bad); sys.exit(2)
    names = set(z.namelist())
    for n in names:
        if n.endswith('.xml') or n.endswith('.rels'):
            ET.fromstring(z.read(n))
    for n in names:
        if not n.endswith('.rels'): continue
        rels_dir = posixpath.dirname(n)
        # _rels/.rels 的基准目录是包根；dir/_rels/file.rels 的基准目录是 dir
        if posixpath.basename(rels_dir) == '_rels':
            base_dir = posixpath.dirname(rels_dir)
        else:
            base_dir = ''
        for rel in ET.fromstring(z.read(n)):
            if rel.attrib.get('TargetMode') == 'External': continue
            target = rel.attrib.get('Target', '')
            resolved = posixpath.normpath(posixpath.join(base_dir, target.lstrip('/'))) if not target.startswith('/') else target.lstrip('/')
            if resolved not in names:
                print('missing rel target', f, n, target, '->', resolved); sys.exit(3)
print('OOXML_VALIDATED', len(office_files))
`
  const py = spawnSync('python', ['-c', pyScript, path.join(workspace, 'output')], { encoding: 'utf8', timeout: 30_000 })
  check('Python 独立校验 Office CRC / XML / rels 全部通过', py.status === 0 && py.stdout.includes('OOXML_VALIDATED 3'), `${py.stdout}\n${py.stderr}`)

  // ------------------------------------------------------------ 5. 图像生成（mock API 经真实 ToolRegistry）

  const img1 = await runTool('image_generate', {
    prompt: '一只戴宇航员头盔的橘猫，电影感布光，干净背景',
    path: 'assets/cat.png',
    count: 2,
    size: '1536x1024',
    negative_prompt: 'text, watermark',
  })
  check('image_generate 自动解析 LLM 凭据并补齐 count=2 且回传预览', img1.isError !== true && img1.output?.paths?.length === 2 && img1.image?.mimeType === 'image/png' && fs.existsSync(path.join(workspace, 'assets', 'cat.png')) && fs.existsSync(path.join(workspace, 'assets', 'cat-2.png')), img1.content)

  const refRes = await runTool('image_generate', {
    prompt: '保持主体，把背景换成星空',
    path: 'assets/cat-edit.png',
    reference_paths: ['assets/cat.png'],
  })
  check('image_generate reference_paths 触发图像编辑并返回优化后提示词', refRes.isError !== true && refRes.output?.paths?.length === 1 && /edited via reference/.test(String(refRes.content)), refRes.content)

  // ------------------------------------------------------------ 6. 电脑操作（非破坏性，独立测试窗口）

  if (process.platform === 'win32') {
    const shot = await runTool('computer_use', { action: 'observe', grid: true, path: 'output/desktop.png' })
    check('computer_use observe 截取桌面（含坐标网格与预览图）', shot.isError !== true && shot.image?.mimeType === 'image/jpeg' && typeof shot.output?.width === 'number' && fs.existsSync(path.join(workspace, 'output', 'desktop.png')), shot.content)

    const wins = await runTool('window_list', {})
    check('window_list 枚举窗口 JSON 结构正常', wins.isError !== true && Array.isArray(wins.output?.windows), wins.content?.slice(0, 200))

    const markerPath = path.join(tmpRoot, 'uia-marker.txt')
    const ps1Path = path.join(tmpRoot, 'winforms-test.ps1')
    const ps1 = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Wexora 自动化测试窗口'
$form.Width = 380
$form.Height = 240
$form.TopMost = $true
$tb = New-Object System.Windows.Forms.TextBox
$form.Location = New-Object System.Drawing.Point(60, 60)
$tb.Name = 'InputBox'
$tb.AccessibleName = '测试输入框'
$tb.Location = New-Object System.Drawing.Point(20, 20)
$tb.Width = 320
$form.Controls.Add($tb)
$btn = New-Object System.Windows.Forms.Button
$btn.Name = 'RunButton'
$btn.Text = '执行测试'
$btn.Location = New-Object System.Drawing.Point(20, 70)
$btn.Width = 150
$btn.Add_Click({
  [System.IO.File]::WriteAllText('${markerPath.replace(/'/g, "''")}', $tb.Text, [System.Text.Encoding]::UTF8)
  $btn.Text = '已触发完成'
})
$form.Controls.Add($btn)
$form.Show()
Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c);' -Name Sw -Namespace U -ErrorAction SilentlyContinue
[U.Sw]::ShowWindow($form.Handle, 5) | Out-Null
$form.Visible = $true
$form.Activate()
Write-Output ('WINDOW_SHOWN visible=' + $form.Visible + ' rect=' + $form.Bounds.ToString())
[System.Windows.Forms.Application]::DoEvents()
$deadline = [DateTime]::Now.AddSeconds(45)
while ([DateTime]::Now -lt $deadline -and -not $form.IsDisposed) {
  [System.Windows.Forms.Application]::DoEvents()
  Start-Sleep -Milliseconds 50
}
$form.Close()
`
    fs.writeFileSync(ps1Path, `﻿${ps1}`, 'utf8')
    testWinProc = spawn('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1Path], {
      windowsHide: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let winLog = ''
    testWinProc.stdout.on('data', (d) => { winLog += d.toString('utf8') })
    testWinProc.stderr.on('data', (d) => { winLog += d.toString('utf8') })

    let tree = null
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await new Promise((r) => setTimeout(r, 300))
      const t = await runTool('computer_use', { action: 'ui_tree', window_title: 'Wexora 自动化测试窗口', max_items: 20 })
      if (t.isError !== true && (t.output?.elements?.length ?? 0) > 0) {
        tree = t
        break
      }
    }
    check('ui_tree 找到独立测试窗口的中文控件（无乱码）', tree !== null && tree.output.elements.some((e) => e.name.includes('执行测试')), `${JSON.stringify(tree?.output ?? tree)} | winLog=${winLog}`)

    const inputUi = tree?.output?.elements?.find((e) => e.controlType === 'Edit' || String(e.className ?? '').includes('EDIT'))
    const setVal = inputUi !== undefined
      ? await runTool('computer_use', { action: 'ui_action', ui_mode: 'setValue', window_title: 'Wexora 自动化测试窗口', ...(inputUi.automationId !== undefined ? { automation_id: inputUi.automationId } : {}), ...(inputUi.name !== undefined && inputUi.name !== '' ? { name: inputUi.name } : {}), value: '你好桌面UIA' })
      : { isError: true, content: 'ui_tree 未找到输入框元素' }
    const invoke = await runTool('computer_use', { action: 'ui_action', ui_mode: 'invoke', window_title: 'Wexora 自动化测试窗口', name: '执行测试' })
    await new Promise((r) => setTimeout(r, 500))
    const markerText = (fs.existsSync(markerPath) ? fs.readFileSync(markerPath, 'utf8') : '').replace(/^﻿/, '')
    check('ui_action ValuePattern.SetValue + InvokePattern.Invoke 真实生效', setVal.isError !== true && invoke.isError !== true && markerText === '你好桌面UIA', `${setVal.content} / ${invoke.content} / marker=${markerText}`)

    if (testWinProc !== null) {
      try { testWinProc.kill() } catch {}
      testWinProc = null
    }
  }
} catch (error) {
  check('端到端脚本无未捕获异常', false, error instanceof Error ? (error.stack ?? error.message) : String(error))
} finally {
  await cleanup()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 项通过`)
process.exit(failed.length > 0 ? 1 : 0)
