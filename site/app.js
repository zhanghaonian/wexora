/**
 * Wexora 宣传页交互引擎
 *  - 站点主题（明 / 暗 / 跟随系统）
 *  - 与真实桌面客户端 1:1 对齐的可交互智能体演示：
 *      过程组 / 流式推理 / 工具行 / 参数级审批闸门 / 提问选项 / 交付物预览 /
 *      访问模式三档与风险确认 / Agent 预设 / 模板库 / 右侧面板 / 命令面板 /
 *      专注模式 / 多轮对话与中断
 *  - Bots 工作项看板交互
 *  - GitHub Releases 动态版本与安装包
 *
 * 所有动态文本均通过 textContent / DOM 写入，杜绝 HTML 注入。
 */
(function () {
  'use strict'

  var API = 'https://api.github.com/repos/zhanghaonian/wexora/releases/latest'
  var REPO = 'https://github.com/zhanghaonian/wexora'
  var RELEASES = REPO + '/releases'
  var ACTIONS = REPO + '/actions'
  var THEME_KEY = 'wexora-site-theme'
  var APP_THEME_KEY = 'wexora-site-app-theme'

  function byId(id) { return document.getElementById(id) }
  function safeUrl(url) { return typeof url === 'string' && /^https:\/\//i.test(url) ? url : RELEASES }
  function el(tag, cls, text) {
    var node = document.createElement(tag)
    if (cls) node.className = cls
    if (text !== undefined && text !== null) node.textContent = String(text)
    return node
  }
  function icon(id, cls) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('class', cls || 'wx-ic')
    svg.setAttribute('aria-hidden', 'true')
    var use = document.createElementNS('http://www.w3.org/2000/svg', 'use')
    use.setAttribute('href', '#' + id)
    svg.appendChild(use)
    return svg
  }
  function formatSize(bytes) {
    if (typeof bytes !== 'number' || bytes <= 0) return ''
    var units = ['B', 'KB', 'MB', 'GB'], value = bytes, i = 0
    while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1 }
    return value.toFixed(i === 0 ? 0 : 1) + ' ' + units[i]
  }
  function formatDate(text) {
    var d = new Date(text)
    return isNaN(d.getTime()) ? '' : d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
  }
  function storageGet(key, fallback) {
    try { return localStorage.getItem(key) || fallback } catch (e) { return fallback }
  }
  function storageSet(key, value) {
    try { localStorage.setItem(key, value) } catch (e) { /* 隐私模式忽略 */ }
  }

  /* ============================================================ 站点主题 */
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null
  var themeBtns = document.querySelectorAll('.theme-btn')
  function resolveTheme(mode) {
    return mode === 'dark' || (mode === 'system' && mq && mq.matches) ? 'dark' : 'light'
  }
  function applyTheme(mode, persist) {
    var resolved = resolveTheme(mode)
    document.documentElement.dataset.theme = resolved
    document.documentElement.dataset.themeMode = mode
    var meta = document.querySelector('meta[name="theme-color"]')
    if (meta) meta.setAttribute('content', resolved === 'dark' ? '#000000' : '#ffffff')
    themeBtns.forEach(function (btn) {
      btn.setAttribute('aria-pressed', btn.dataset.themeSet === mode ? 'true' : 'false')
    })
    if (persist) storageSet(THEME_KEY, mode)
  }
  applyTheme(storageGet(THEME_KEY, 'dark'), false)
  themeBtns.forEach(function (btn) {
    btn.addEventListener('click', function () { applyTheme(btn.dataset.themeSet, true) })
  })
  if (mq && mq.addEventListener) {
    mq.addEventListener('change', function () {
      if (document.documentElement.dataset.themeMode === 'system') applyTheme('system', false)
    })
  }

  /* ========================================================= 演示核心状态 */
  var appDemo = byId('app-demo')
  var chatBox = byId('app-chat')
  var input = byId('app-input')
  var rightBody = byId('app-right-body')
  var rightTabs = byId('app-right-tabs')
  var statusBar = byId('app-status')
  var templateDock = byId('wx-template-dock')
  var accessRoot = byId('wx-access-mode')
  var accessMenu = byId('access-menu')
  var sendBtn = byId('app-send')

  var ACCESS_MODES = [
    { value: 'read-only', label: '仅可查看', icon: 'wx-i-browse' },
    { value: 'workspace-write', label: '工作区内修改', icon: 'wx-i-edit' },
    { value: 'danger-full-access', label: '完全权限', icon: 'wx-i-shield' },
  ]
  var PRESETS = ['默认助手', '代码工程师', '研究分析', 'Scout Bot']
  var MODELS = [
    { name: 'DeepSeek V3.2', desc: 'DeepSeek · 推理与代码均衡' },
    { name: 'Claude Sonnet 4.5', desc: 'Anthropic · 长任务与代码工程' },
    { name: 'GPT-5.1', desc: 'OpenAI · Responses 协议' },
    { name: 'Qwen3-Max', desc: '阿里云 · 中文办公与工具调用' },
    { name: 'Ollama · Qwen3-32B', desc: '本地离线推理 · 数据完全不出本机', local: true },
  ]
  var TEMPLATES = [
    ['分析季度销售数据并导出 Excel', '读取表格 · 生成图表 · 交付物'],
    ['@Scout 分类本周退款邮件', '连接器 · 工作项 · 人工确认'],
    ['在隔离工作区运行全部测试', '命令执行 · 终端 · 回归报告'],
    ['巡检权限模式与审计链', '参数级审批 · 哈希链 · 本地凭据'],
  ]
  var TOOL_ICONS = {
    read: 'wx-i-browse', search: 'wx-i-search', edit: 'wx-i-edit', write: 'wx-i-edit',
    bash: 'wx-i-api', web: 'wx-i-globe', agent: 'wx-i-agent', question: 'wx-i-question',
    task: 'wx-i-checklist', build: 'wx-i-file',
  }

  var state = {
    scene: 'orchestrate',
    preset: '默认助手',
    model: storageGet('wexora-site-model', 'DeepSeek V3.2'),
    access: 'workspace-write',
    stickBottom: true,
    activeAnswer: null,
    panel: 'start',
    timers: [],
    runId: 0,
    running: false,
    stopRequested: false,
    pendingApproval: null,
    activeProc: null,
    activeToolRows: [],
    deliverables: [],
    sessions: {},
    lastQuestion: '',
    tourDismissed: storageGet('wexora-site-tour', '') === '1',
    terminalLines: [
      ['$ pytest -q', '27 passed in 1.8s'],
      ['$ git status --short', ' M src/tax/rules.ts'],
    ],
  }

  var FILES = [
    ['tax-rules.json', '2.1 KB', 'json'],
    ['promo-tests.spec.ts', '8.4 KB', 'code'],
    ['sales.csv', '182 行', 'csv'],
    ['notes.md', '1.2 KB', 'md'],
    ['WEXORA.md', '960 B', 'md'],
  ]
  var DEFAULT_DELIVERABLES = [
    { name: '季度分析报告.xlsx', detail: '5 张工作表 · 已核对', tag: 'XLSX', kind: 'xlsx' },
    { name: '销售汇总.md', detail: '已生成 · 12 个核心指标', tag: 'MD', kind: 'md' },
    { name: '竞品调研.pptx', detail: '12 页 · 可编辑', tag: 'PPTX', kind: 'pptx' },
  ]

  var CAPTIONS = {
    orchestrate: '多智能体编排、子任务与共享记忆，都在同一个窗口。试试输入「拆成 3 个 worker 并行跑」。',
    bots: '有身份的 Bots：在对话里 @ 它，或让邮件、定时任务把它叫醒；需要拍板时主动开口。',
    tools: '80+ 内置工具：每一步调用都摊在过程组里，写操作前还会弹出参数级审批闸门。',
    office: 'DOCX / XLSX / PPTX 读写与交付物预览，输出就落在右侧面板里。',
    security: '本地优先：127.0.0.1 监听、AES + DPAPI 加密凭据、三档权限与哈希链审计。',
  }
  var PROMPTS = {
    orchestrate: ['拆成 3 个 worker 并行处理', '生成季度报告并导出 Excel', '巡检权限与审计链', '@Scout 分类退款邮件'],
    bots: ['立即发送', '9 点发送', '@Scout 汇总本周退款邮件', '把工作项导出成 Markdown'],
    tools: ['允许一次', '读取 sales.csv 并生成报表', '在隔离工作区运行全部测试', '巡检权限与审计链'],
    office: ['生成 12 页竞品调研 PPT', '汇总销售数据并导出 Excel', '运行测试验证交付物', '巡检审计链'],
    security: ['巡检权限模式与审计链', '切换为仅可查看后再试写入', '运行测试验证沙箱', '分析季度销售数据'],
    new: ['分析季度销售数据并导出 Excel', '@Scout 分类本周退款邮件', '在隔离工作区运行全部测试', '巡检权限与审计链'],
  }

  /* ------------------------------------------------------------ 工具函数 */
  function setStatus(text) {
    if (!statusBar) return
    statusBar.textContent = text
    statusBar.dataset.active = state.running ? 'true' : 'false'
  }
  function dismissTour() {
    state.tourDismissed = true
    storageSet('wexora-site-tour', '1')
    var tour = byId('app-tour')
    if (tour) tour.hidden = true
  }
  function renderPromptBar(sceneKey) {
    var bar = byId('app-promptbar')
    if (!bar) return
    bar.textContent = ''
    bar.appendChild(el('span', 'app-promptbar__label', '试试：'))
    ;(PROMPTS[sceneKey] || PROMPTS.orchestrate).forEach(function (text) {
      var b = el('button')
      b.type = 'button'
      b.appendChild(icon('wx-i-spark', 'wx-ic'))
      b.appendChild(document.createTextNode(text))
      b.addEventListener('click', function () { sendDemo(text) })
      bar.appendChild(b)
    })
    var more = el('button')
    more.type = 'button'
    more.dataset.action = 'templates'
    more.appendChild(icon('wx-i-plus', 'wx-ic'))
    more.appendChild(document.createTextNode('更多模板'))
    bar.appendChild(more)
  }
  function clearTimers() {
    state.timers.forEach(function (t) { clearTimeout(t) })
    state.timers = []
  }
  function later(fn, ms) {
    var id = setTimeout(function () {
      state.timers = state.timers.filter(function (t) { return t !== id })
      fn()
    }, ms)
    state.timers.push(id)
    return id
  }
  var scrollBottomBtn = byId('app-scroll-bottom')
  function scrollChat(force) {
    if (!chatBox) return
    if (force) state.stickBottom = true
    if (!state.stickBottom) {
      if (scrollBottomBtn && state.running) scrollBottomBtn.hidden = false
      return
    }
    chatBox.scrollTop = chatBox.scrollHeight
    if (scrollBottomBtn) scrollBottomBtn.hidden = true
  }
  if (chatBox) {
    chatBox.addEventListener('scroll', function () {
      var dist = chatBox.scrollHeight - chatBox.scrollTop - chatBox.clientHeight
      state.stickBottom = dist < 48
      if (scrollBottomBtn) scrollBottomBtn.hidden = state.stickBottom || !state.running
    })
  }
  function modeLabel(value) {
    for (var i = 0; i < ACCESS_MODES.length; i += 1) if (ACCESS_MODES[i].value === value) return ACCESS_MODES[i].label
    return ACCESS_MODES[1].label
  }
  function modeIcon(value) {
    for (var i = 0; i < ACCESS_MODES.length; i += 1) if (ACCESS_MODES[i].value === value) return ACCESS_MODES[i].icon
    return 'wx-i-edit'
  }
  function addDeliverable(item) {
    state.deliverables = state.deliverables.filter(function (d) { return d.name !== item.name })
    state.deliverables.unshift(item)
    if (state.panel === 'deliverables') renderPanel('deliverables')
  }
  function setRunning(running) {
    state.running = running
    if (!sendBtn) return
    sendBtn.dataset.running = running ? 'true' : 'false'
    sendBtn.title = running ? '停止生成（Esc）' : '发送（Enter）'
    sendBtn.setAttribute('aria-label', running ? '停止生成' : '发送')
    sendBtn.textContent = ''
    sendBtn.appendChild(icon(running ? 'wx-i-stop' : 'wx-i-send'))
  }
  function interruptRunning() {
    if (!state.running && !state.activeAnswer) return
    clearTimers()
    state.stopRequested = true
    state.runId += 1
    if (state.activeProc) setGroupTitle(state.activeProc, '已中断 · ' + state.activeToolRows.length + ' 个工具', false)
    state.activeToolRows.forEach(function (r) {
      if (r.row.dataset.state === 'running') r.setState('denied')
    })
    if (state.activeAnswer && state.activeAnswer.stop) state.activeAnswer.stop()
    state.activeAnswer = null
    if (state.activePlan) state.activePlan.halt()
    setRunning(false)
    setStatus('已中断当前回合 · 子任务与本机进程已停止')
  }

  /* ======================================================== 通用组件构造 */
  function userBubble(text) {
    var node = el('div', 'app-msg-user', text)
    chatBox.appendChild(node)
    scrollChat()
    return node
  }

  function createProcessGroup(title, running) {
    var group = el('div', 'wx-process-group')
    group.dataset.running = running ? 'true' : 'false'
    var header = el('button', 'wx-process-group__header')
    header.type = 'button'
    header.dataset.action = 'toggle-process'
    header.setAttribute('aria-expanded', 'true')
    header.appendChild(icon('wx-i-think', 'wx-ic'))
    var chev = el('span', 'wx-process-group__chevron')
    chev.appendChild(icon('wx-i-chevron-up', 'wx-ic wx-ic-xs'))
    header.appendChild(chev)
    var titleEl = el('span', 'wx-process-group__title', title)
    if (running) titleEl.dataset.running = 'true'
    header.appendChild(titleEl)
    group.appendChild(header)
    var body = el('div', 'wx-process-group__body')
    group.appendChild(body)
    chatBox.appendChild(group)
    scrollChat()
    return { group: group, header: header, title: titleEl, chev: chev, body: body }
  }

  function setGroupTitle(proc, title, running) {
    if (!proc) return
    proc.title.textContent = title
    if (running) proc.title.dataset.running = 'true'
    else delete proc.title.dataset.running
    proc.group.dataset.running = running ? 'true' : 'false'
    proc.chev.textContent = ''
    proc.chev.appendChild(icon(proc.group.dataset.open === 'false' ? 'wx-i-chevron-down' : 'wx-i-chevron-up', 'wx-ic wx-ic-xs'))
    proc.header.setAttribute('aria-expanded', proc.group.dataset.open === 'false' ? 'false' : 'true')
  }

  function addReasoning(proc, text, running) {
    var wrap = el('div', 'wx-group-reasoning')
    var row = el('div', 'wx-group-reasoning__row')
    row.dataset.action = 'toggle-reasoning'
    row.appendChild(icon('wx-i-think', 'wx-ic'))
    var summary = el('span', 'wx-group-reasoning__summary', running ? text.slice(-36) : text.split('\n')[0])
    row.appendChild(summary)
    wrap.appendChild(row)
    var body = el('div', 'wx-group-reasoning__body', text.trim())
    body.hidden = true
    wrap.appendChild(body)
    proc.body.appendChild(wrap)
    scrollChat()
    return {
      update: function (next) {
        summary.textContent = running ? next.slice(-36) : next.split('\n')[0]
        body.textContent = next.trim()
      },
      settle: function (final) { summary.textContent = nextFirstLine(final || text) },
    }
  }
  function nextFirstLine(text) {
    var lines = String(text).split('\n')
    for (var i = 0; i < lines.length; i += 1) if (lines[i].trim()) return lines[i].trim()
    return text
  }

  function addProgress(proc, text) {
    var row = el('div', 'wx-process-group__text')
    row.appendChild(el('span', 'wx-process-group__textLabel', '进度'))
    row.appendChild(document.createTextNode(text))
    proc.body.appendChild(row)
    scrollChat()
    return row
  }

  function toolDetailText(tool, label, next) {
    var result = next === 'denied' ? '已拒绝：权限策略拦截，未产生副作用'
      : next === 'running' ? '执行中… 等待本机返回结果'
        : '完成 · 本机返回，耗时 ' + (18 + (tool.length * 7) % 90) + 'ms'
    return 'tool: ' + tool + '\nargs: ' + (label || '—') + '\nresult: ' + result
  }

  function addToolRow(proc, tool, label, stateName) {
    var item = el('div', 'wx-tool-item')
    var row = el('button', 'wx-tool-row')
    row.type = 'button'
    row.dataset.action = 'toggle-tool'
    row.dataset.state = stateName || 'done'
    row.title = '点击查看工具入参与返回结果'
    var ic = el('span', 'wx-tool-row__icon')
    ic.appendChild(icon(TOOL_ICONS[tool] || 'wx-i-api', 'wx-ic'))
    row.appendChild(ic)
    row.appendChild(el('span', 'wx-tool-row__name', tool))
    if (label) row.appendChild(el('span', 'wx-tool-row__arg', label))
    var statusText = { pending: '等待', running: '执行中', done: '完成', denied: '已拒绝' }
    var status = el('span', 'wx-tool-row__status', statusText[row.dataset.state])
    row.appendChild(status)
    var chev = el('span', 'wx-tool-row__chev')
    chev.appendChild(icon('wx-i-chevron-down', 'wx-ic wx-ic-xs'))
    row.appendChild(chev)
    var detail = el('div', 'wx-tool-detail', toolDetailText(tool, label, row.dataset.state))
    detail.hidden = true
    item.appendChild(row)
    item.appendChild(detail)
    proc.body.appendChild(item)
    scrollChat()
    return {
      row: row,
      setState: function (next) {
        row.dataset.state = next
        status.textContent = statusText[next] || next
        detail.textContent = toolDetailText(tool, label, next)
        scrollChat()
      },
    }
  }

  /* 安全富文本：仅支持 **加粗**、`行内代码` 与 `- 要点列表`，全程 DOM 节点拼接 */
  function appendInline(parent, text) {
    var parts = String(text).split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
    parts.forEach(function (part) {
      if (!part) return
      if (part.indexOf('**') === 0 && part.slice(-2) === '**' && part.length > 4) {
        parent.appendChild(el('strong', '', part.slice(2, -2)))
      } else if (part.charAt(0) === '`' && part.slice(-1) === '`' && part.length > 2) {
        parent.appendChild(el('code', '', part.slice(1, -1)))
      } else {
        parent.appendChild(document.createTextNode(part))
      }
    })
  }
  function renderRichText(container, text) {
    container.textContent = ''
    var lines = String(text).split('\n')
    var list = null
    lines.forEach(function (line) {
      var trimmed = line.trim()
      if (!trimmed) { list = null; return }
      if (trimmed.indexOf('- ') === 0) {
        if (!list) { list = el('ul'); container.appendChild(list) }
        var li = el('li')
        appendInline(li, trimmed.slice(2))
        list.appendChild(li)
      } else {
        list = null
        var p = el('p')
        appendInline(p, trimmed)
        container.appendChild(p)
      }
    })
  }

  function addPlan(proc, steps) {
    var wrap = el('div', 'wx-plan')
    wrap.appendChild(el('div', 'wx-plan__title', '任务计划'))
    var items = steps.map(function (label, idx) {
      var row = el('div', 'wx-plan-item')
      row.dataset.state = idx === 0 ? 'running' : 'pending'
      row.appendChild(icon(row.dataset.state === 'running' ? 'wx-i-spark' : 'wx-i-checklist', 'wx-ic'))
      row.appendChild(el('span', '', label))
      wrap.appendChild(row)
      return row
    })
    proc.body.appendChild(wrap)
    function paint(row, stateName) {
      row.dataset.state = stateName
      var svg = row.querySelector('svg')
      var use = svg && svg.querySelector('use')
      if (use) use.setAttribute('href', stateName === 'done' ? '#i-check' : stateName === 'running' ? '#wx-i-spark' : '#wx-i-checklist')
    }
    var api = {
      advance: function (idx) {
        items.forEach(function (row, i) {
          if (i < idx) paint(row, 'done')
          else if (i === idx) paint(row, 'running')
          else paint(row, 'pending')
        })
      },
      completeAll: function () { items.forEach(function (row) { paint(row, 'done') }) },
      halt: function () {
        items.forEach(function (row) { if (row.dataset.state === 'running') paint(row, 'pending') })
      },
    }
    return api
  }

  function addAnswer(paragraphs, opts) {
    opts = opts || {}
    var box = el('div', 'wx-answer')
    var content = el('div', 'wx-answer-content')
    box.appendChild(content)
    var meta = el('div', 'wx-answer-meta')
    meta.hidden = !opts.stream
    meta.appendChild(el('span', 'wx-answer-model-tag', state.model))
    meta.appendChild(el('span', '', opts.note || '本地完成 · 未上传会话数据'))
    var copyBtn = el('button', '', '复制')
    copyBtn.type = 'button'
    copyBtn.dataset.action = 'copy-answer'
    copyBtn.title = '复制回答'
    meta.appendChild(copyBtn)
    var regenBtn = el('button', '', '重新生成')
    regenBtn.type = 'button'
    regenBtn.dataset.action = 'regenerate'
    regenBtn.title = '重新生成本轮回复'
    meta.appendChild(regenBtn)
    box.appendChild(meta)
    chatBox.appendChild(box)

    var fullText = (Array.isArray(paragraphs) ? paragraphs.join('\n') : String(paragraphs || '')).replace(/\s+$/, '')
    var runId = state.runId
    var cursor = 0
    var timerId = null
    var finished = false

    function complete(text, stopped) {
      if (finished) return
      finished = true
      if (timerId) clearTimeout(timerId)
      renderRichText(content, text)
      if (stopped) {
        var tip = el('p')
        tip.style.color = 'var(--wx-label-caption)'
        tip.textContent = '已手动停止生成'
        content.appendChild(tip)
      }
      meta.hidden = false
      if (state.activeAnswer && state.activeAnswer.box === box) state.activeAnswer = null
      scrollChat()
      if (opts.onDone) opts.onDone(stopped)
    }

    if (!opts.stream) {
      complete(fullText, false)
      scrollChat()
      return box
    }

    function step() {
      if (finished) return
      if (state.runId !== runId || state.stopRequested) { complete(fullText.slice(0, cursor), true); return }
      cursor = Math.min(fullText.length, cursor + 5)
      renderRichText(content, fullText.slice(0, cursor))
      content.appendChild(el('span', 'wx-answer-cursor'))
      scrollChat()
      if (cursor < fullText.length) timerId = later(step, 22)
      else complete(fullText, false)
    }
    var handle = { box: box, stop: function () { complete(fullText.slice(0, cursor), true) } }
    state.activeAnswer = handle
    step()
    return box
  }

  function addApproval(spec, onResolve) {
    var card = el('div', 'wx-approval')
    card.dataset.state = 'pending'
    var head = el('div', 'wx-approval__head')
    head.appendChild(icon('wx-i-shield', 'wx-ic'))
    head.appendChild(el('span', '', spec.title || '参数级审批 · 需要你确认'))
    var keys = el('span', 'wx-approval__keys')
    keys.appendChild(el('kbd', '', '1'))
    keys.appendChild(document.createTextNode('允许'))
    keys.appendChild(el('kbd', '', '2'))
    keys.appendChild(document.createTextNode('拒绝'))
    head.appendChild(keys)
    card.appendChild(head)
    card.appendChild(el('div', 'wx-approval__desc', spec.desc))
    if (spec.args) card.appendChild(el('pre', 'wx-approval__args', spec.args))
    var actions = el('div', 'wx-approval__actions')
    var allowText = spec.allowText || '允许一次'
    var denyText = spec.denyText || '拒绝'
    var allowBtn = el('button', 'primary', allowText)
    allowBtn.type = 'button'
    var denyBtn = el('button', 'danger', denyText)
    denyBtn.type = 'button'
    actions.appendChild(allowBtn)
    if (spec.altText) {
      var altBtn = el('button', '', spec.altText)
      altBtn.type = 'button'
      altBtn.addEventListener('click', function () {
        resolve('alt')
      })
      actions.appendChild(altBtn)
    }
    actions.appendChild(denyBtn)
    card.appendChild(actions)
    chatBox.appendChild(card)
    scrollChat()
    card.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    function resolve(choice) {
      if (card.dataset.state !== 'pending') return
      card.dataset.state = choice
      card.dataset.resolved = choice === 'deny' ? 'deny' : 'allow'
      actions.textContent = ''
      actions.appendChild(el('span', '', choice === 'allow' ? '✓ 已授权一次，继续执行' : choice === 'alt' ? '✓ 已按你的选择安排' : '✕ 已拒绝该调用'))
      allowBtn.disabled = denyBtn.disabled = true
      if (onResolve) onResolve(choice)
    }
    allowBtn.addEventListener('click', function () { resolve('allow') })
    denyBtn.addEventListener('click', function () { resolve('deny') })
    return { card: card, resolve: resolve }
  }

  function addDeliverables(items) {
    if (!items || !items.length) return
    var wrap = el('div', 'wx-deliverables')
    var head = el('div', 'wx-deliverables__head')
    var ic = el('span', 'wx-deliverables__icon')
    ic.appendChild(icon('wx-i-checklist', 'wx-ic'))
    head.appendChild(ic)
    head.appendChild(el('span', 'wx-deliverables__title', '最终交付物'))
    head.appendChild(el('span', 'wx-deliverables__count', items.length + ' 个文件'))
    var more = el('button', 'wx-deliverables__more', '查看全部')
    more.type = 'button'
    more.dataset.action = 'open-deliverables'
    head.appendChild(more)
    wrap.appendChild(head)
    var list = el('div', 'wx-deliverables__list')
    items.forEach(function (item) {
      addDeliverable(item)
      var card = el('div', 'wx-deliverable')
      var thumb = el('span', 'wx-deliverable__thumb', item.tag || 'FILE')
      card.appendChild(thumb)
      var text = el('div', 'wx-deliverable__text')
      text.appendChild(el('div', 'wx-deliverable__title', item.name))
      text.appendChild(el('div', 'wx-deliverable__detail', item.detail))
      card.appendChild(text)
      var open = el('button', 'wx-deliverable__open', '查看')
      open.type = 'button'
      open.dataset.action = 'preview-file'
      open.dataset.file = item.name
      card.appendChild(open)
      list.appendChild(card)
    })
    wrap.appendChild(list)
    chatBox.appendChild(wrap)
    scrollChat()
  }

  function addQuickChips() {
    var q = el('div', 'app-quick')
    ;['分析季度销售数据并导出 Excel', '巡检权限与审计链', '@Scout 分类本周退款邮件'].forEach(function (text) {
      var b = el('button', '', text)
      b.type = 'button'
      b.addEventListener('click', function () { sendDemo(text) })
      q.appendChild(b)
    })
    chatBox.appendChild(q)
  }

  /* ======================================================== 右侧面板渲染 */
  function renderPanel(key) {
    state.panel = key || 'start'
    if (rightTabs) {
      rightTabs.querySelectorAll('button').forEach(function (b) {
        b.classList.toggle('on', b.dataset.panel === state.panel)
      })
    }
    if (!rightBody) return
    rightBody.textContent = ''
    if (state.panel === 'start') {
      rightBody.appendChild(el('div', 'wxrp-title', '开始'))
      ;[['files', 'wx-i-file', '工作区文件'], ['deliverables', 'wx-i-checklist', '交付物'],
        ['terminal', 'wx-i-terminal', '新建终端'], ['browser', 'wx-i-globe', '浏览器']].forEach(function (item) {
        var b = el('button', 'wxrp-guide')
        b.type = 'button'
        b.dataset.panelGo = item[0]
        b.appendChild(icon(item[1], 'wx-ic'))
        b.appendChild(el('span', '', item[2]))
        rightBody.appendChild(b)
      })
      rightBody.appendChild(el('div', 'wxrp-title', '快捷动作'))
      var cmdBtn = el('button', 'wxrp-guide')
      cmdBtn.type = 'button'
      cmdBtn.dataset.action = 'command'
      cmdBtn.appendChild(icon('wx-i-search', 'wx-ic'))
      cmdBtn.appendChild(el('span', '', '打开命令面板'))
      rightBody.appendChild(cmdBtn)
      return
    }
    if (state.panel === 'files') {
      rightBody.appendChild(el('div', 'wxrp-title', '工作区文件 · 本机'))
      FILES.forEach(function (row) {
        var b = el('button', 'wxrp-row')
        b.type = 'button'
        b.dataset.action = 'preview-file'
        b.dataset.file = row[0]
        b.appendChild(icon(row[2] === 'md' ? 'wx-i-file' : 'wx-i-browse', 'wx-ic'))
        var t = el('div')
        t.appendChild(el('strong', '', row[0]))
        b.appendChild(t)
        b.appendChild(el('em', '', row[1]))
        rightBody.appendChild(b)
      })
      return
    }
    if (state.panel === 'deliverables') {
      rightBody.appendChild(el('div', 'wxrp-title', '交付物 · 仅保存在本机'))
      var items = state.deliverables.length ? state.deliverables : DEFAULT_DELIVERABLES
      items.forEach(function (item) {
        var b = el('button', 'wxrp-row')
        b.type = 'button'
        b.dataset.action = 'preview-file'
        b.dataset.file = item.name
        b.appendChild(icon('wx-i-file', 'wx-ic'))
        var t = el('div')
        t.appendChild(el('strong', '', item.name))
        t.appendChild(document.createTextNode(item.detail))
        b.appendChild(t)
        b.appendChild(el('em', '', item.tag || 'FILE'))
        rightBody.appendChild(b)
      })
      return
    }
    if (state.panel === 'terminal') {
      rightBody.appendChild(el('div', 'wxrp-title', '终端 · powershell（node-pty）'))
      var term = el('div', 'wxrp-term')
      state.terminalLines.forEach(function (line) {
        var d = el('div')
        d.appendChild(el('b', '', line[0]))
        d.appendChild(document.createTextNode('  ' + line[1]))
        term.appendChild(d)
      })
      rightBody.appendChild(term)
      var run = el('button', 'wxrp-guide')
      run.type = 'button'
      run.dataset.action = 'run-terminal'
      run.appendChild(icon('wx-i-terminal', 'wx-ic'))
      run.appendChild(el('span', '', '运行 pytest -q'))
      rightBody.appendChild(run)
      return
    }
    if (state.panel === 'browser') {
      rightBody.appendChild(el('div', 'wxrp-title', '浏览器 · 本地预览'))
      ;[['127.0.0.1:4173', '工作区预览'], ['127.0.0.1:6900', '后端服务（仅本机）']].forEach(function (row) {
        var b = el('button', 'wxrp-row')
        b.type = 'button'
        b.dataset.action = 'localhost-note'
        b.appendChild(icon('wx-i-globe', 'wx-ic'))
        var t = el('div')
        t.appendChild(el('strong', '', row[0]))
        t.appendChild(document.createTextNode(row[1]))
        b.appendChild(t)
        rightBody.appendChild(b)
      })
    }
  }

  /* ============================================================ 场景脚本 */
  function saveSession() {
    if (!chatBox) return
    var frag = document.createDocumentFragment()
    while (chatBox.firstChild) frag.appendChild(chatBox.firstChild)
    state.sessions[state.scene] = frag
  }
  function switchScene(key) {
    if (!SCENES[key] || key === state.scene) return
    interruptRunning()
    saveSession()
    state.scene = key
    var cached = state.sessions[key]
    var scene = SCENES[key]
    var title = byId('app-session-title')
    var modeChip = byId('app-preset-chip')
    if (title) title.textContent = scene.title
    if (modeChip) {
      state.preset = scene.preset || '默认助手'
      modeChip.querySelector('span').textContent = state.preset
    }
    clearTimers()
    state.pendingApproval = null
    state.activeAnswer = null
    state.activePlan = null
    state.activeProc = null
    state.activeToolRows = []
    state.running = false
    state.stickBottom = true
    setRunning(false)
    renderPanel(scene.panel || 'start')
    renderPromptBar(key)
    document.querySelectorAll('.app-side-item, .app-side-foot').forEach(function (b) {
      b.classList.toggle('active', b.dataset.scene === key)
    })
    if (cached) {
      chatBox.textContent = ''
      chatBox.appendChild(cached)
      scrollChat()
      setStatus('已回到「' + scene.title + '」 · 上一轮对话与审批记录仍在')
    } else {
      renderScene(key)
    }
  }
  function renderScene(key, silent) {
    var scene = SCENES[key]
    if (!scene) return
    clearTimers()
    state.runId += 1
    state.running = false
    state.stopRequested = false
    state.pendingApproval = null
    state.activeAnswer = null
    state.activePlan = null
    state.activeProc = null
    state.activeToolRows = []
    state.stickBottom = true
    delete state.sessions[key]
    state.scene = key
    setRunning(false)
    if (!silent) state.deliverables = []

    var title = byId('app-session-title')
    var modeChip = byId('app-preset-chip')
    if (title) title.textContent = scene.title
    if (modeChip) {
      state.preset = scene.preset || '默认助手'
      modeChip.querySelector('span').textContent = state.preset
    }
    chatBox.textContent = ''
    if (scene.empty) {
      addQuickChips()
      state.deliverables = DEFAULT_DELIVERABLES.slice()
    } else {
      userBubble(scene.user)
      var proc = createProcessGroup('已完成 · ' + scene.tools.length + ' 个工具', false)
      addReasoning(proc, scene.reasoning, false)
      scene.items.forEach(function (item) {
        if (item.kind === 'progress') addProgress(proc, item.text)
        else addToolRow(proc, item.tool, item.label, item.state || 'done')
      })
      if (scene.question) {
        var qCard = addApproval({
          title: scene.question.title,
          desc: scene.question.desc,
          args: scene.question.args,
          allowText: scene.question.allowText || '允许一次',
          altText: scene.question.altText,
          denyText: scene.question.denyText || '拒绝',
        }, function (choice) {
          var extra = choice === 'allow' ? '已按授权发送，工作项 #42 已更新为 Done。'
            : choice === 'alt' ? '已安排到 9:00 发送，工作项 #42 保持跟踪。'
              : '已取消发送，Scout 已把草稿留在工作项 #42 等待你修改。'
          state.pendingApproval = null
          addAnswer([extra])
          addDeliverables([{ name: '退款回复草稿.md', detail: '已归档 · 本地保存', tag: 'MD', kind: 'md' }])
        })
        state.pendingApproval = qCard
      }
      if (scene.answer) addAnswer(scene.answer)
      if (scene.files && scene.files.length) addDeliverables(scene.files)
      // 默认展开过程组，让推理与工具行一眼可见，用户可点标题手动折叠
      setGroupTitle(proc, '已完成 · ' + scene.tools.length + ' 个工具', false)
    }
    renderPanel(scene.panel || 'start')
    renderPromptBar(key)
    var tour = byId('app-tour')
    if (tour) tour.hidden = state.tourDismissed
    document.querySelectorAll('.app-side-item, .app-side-foot').forEach(function (b) {
      b.classList.toggle('active', b.dataset.scene === key)
    })
    if (!silent) setStatus('已进入「' + scene.title + '」 · 点下方快捷提问或输入任意指令')
  }

  var SCENES = {
    orchestrate: {
      title: 'Fix ACME-412: EU promo tax', preset: '默认助手', panel: 'start',
      user: '把 EU 促销税则拆成两个 worker 并行处理，完成后汇总。',
      reasoning: '先读取工作区里的税则与测试文件，确认两个 worker 的能力交集与预算边界，再并行执行并汇总交付物。',
      tools: ['read', 'agent', 'bash'],
      items: [
        { kind: 'progress', text: '读取工作区上下文与权限配置' },
        { tool: 'read', label: 'tax-rules.json' },
        { tool: 'agent', label: 'worker: tax-rules' },
        { tool: 'agent', label: 'worker: promo-tests' },
        { tool: 'bash', label: 'pytest -q' },
      ],
      answer: ['两个 worker 已在独立工作区完成，27 个回归测试全部通过。过程、预算与产物都留在当前会话里。'],
      files: [{ name: '季度分析报告.xlsx', detail: '5 张工作表 · 已核对', tag: 'XLSX', kind: 'xlsx' }],
    },
    bots: {
      title: 'Scout · 工作项看板', preset: 'Scout Bot', panel: 'deliverables',
      user: '@Scout 把本周退款邮件分类，需要我拍板的先列出来。',
      reasoning: '通过本机连接器读取邮件，按规则分类并草拟回复；涉及退款承诺的内容不自行发送，挂人工审批闸门。',
      tools: ['read', 'task', 'question'],
      items: [
        { tool: 'read', label: 'connector: imap /week' },
        { tool: 'task', label: 'todo_write · 18 项' },
        { tool: 'question', label: '#42 Refund reply for Dana' },
      ],
      question: {
        title: 'Scout 需要你拍板 · #42',
        desc: 'Dana 的退款回复已草拟完成。是否现在发送？',
        args: 'To: dana@example.com\nSubject: Your refund\n"Hi Dana, your refund is on its way…"',
        allowText: '立即发送',
        altText: '9 点发送',
        denyText: '我来改',
      },
      answer: ['已处理 18 封邮件，其中 1 封需要你确认；其余已写入工作项看板。Bot 的记忆与工作项独立持久在本机。'],
      files: [{ name: '退款回复草稿.md', detail: '1 项待确认', tag: 'MD', kind: 'md' }],
    },
    tools: {
      title: 'MCP 与技能 · 80+ 工具', preset: '默认助手', panel: 'files',
      user: '读取 sales.csv，生成带自动筛选的 Excel 报表并校验。',
      reasoning: '先解析 CSV 列结构，调用 build_xlsx 生成带筛选与汇总的表格；写入前按参数级规则发起审批。',
      tools: ['read', 'build', 'bash'],
      items: [
        { tool: 'read', label: 'sales.csv (182 行)' },
        { tool: 'build', label: 'build_xlsx · 4 sheets' },
        { tool: 'bash', label: 'verify_report.py' },
      ],
      answer: ['全部工具调用都在本机完成；写文件与命令执行经过参数级审批，过程组完整记录了入参与结果。'],
      files: [{ name: 'sales_report.xlsx', detail: '4 张工作表 · 已回读校验', tag: 'XLSX', kind: 'xlsx' }],
    },
    office: {
      title: '竞品调研与 PPT', preset: '研究分析', panel: 'deliverables',
      user: '整理竞品调研结果，输出一份 12 页的演示文稿与数据摘要。',
      reasoning: '汇总工作区笔记与网页摘录，先编排大纲与图表数据，再分别写入可编辑 PPTX 与 Markdown 摘要。',
      tools: ['search', 'write', 'build'],
      items: [
        { tool: 'search', label: '工作区笔记 + 网页摘录' },
        { tool: 'write', label: 'outline.md · 12 页' },
        { tool: 'build', label: 'write_pptx · 10 套配色' },
      ],
      answer: ['已生成可编辑的演示文稿与数据摘要，点右侧「查看」即可预览；真实客户端支持 Word / Excel / PPT / PDF 富预览。'],
      files: [
        { name: '竞品调研.pptx', detail: '12 页 · 可编辑', tag: 'PPTX', kind: 'pptx' },
        { name: '数据摘要.md', detail: '12 个核心指标', tag: 'MD', kind: 'md' },
      ],
    },
    security: {
      title: '权限与安全巡检', preset: '默认助手', panel: 'terminal',
      user: '检查当前权限模式、凭据加密与审计链完整性。',
      reasoning: '读取权限配置与授权账本，校验哈希链审计日志，并确认服务只监听 127.0.0.1。',
      tools: ['read', 'bash', 'task'],
      items: [
        { tool: 'read', label: 'session.accessMode.get' },
        { tool: 'bash', label: 'audit.verify --chain' },
        { tool: 'task', label: '凭据 AES + DPAPI 检查' },
      ],
      answer: ['当前为「' + modeLabel(state.access) + '」，凭据以 AES + DPAPI 加密，审计哈希链完整，后端仅监听 127.0.0.1。'],
      files: [{ name: 'audit-2026-12.jsonl', detail: '哈希链校验通过', tag: 'LOG', kind: 'log' }],
    },
    new: { title: '新会话', preset: '默认助手', panel: 'start', empty: true },
  }

  /* ======================================================== 模拟智能体运行 */
  function classify(text) {
    if (/^(允许|批准|同意|确认|发送|立即发送|ok|yes|allow|approve|send)/i.test(text) && state.pendingApproval) return 'approval-allow'
    if (/^(拒绝|不要|取消|别发|deny|no|reject)/i.test(text) && state.pendingApproval) return 'approval-deny'
    if (/@scout|邮件|退款|bot|机器人|连接器/i.test(text)) return 'bots'
    if (/报告|报表|excel|ppt|表格|分析|汇总|竞品|季度/i.test(text)) return 'office'
    if (/测试|终端|运行|构建|pytest|git|脚本/i.test(text)) return 'dev'
    if (/权限|安全|审计|凭据|沙箱|模式|巡检/i.test(text)) return 'security'
    if (/并行|worker|子智能体|编排|拆分|任务/i.test(text)) return 'orchestrate'
    return 'general'
  }

  var FLOWS = {
    orchestrate: {
      reasoning: '根据目标拆分子任务，核对各 worker 的能力交集与预算继承，在独立工作区并行执行后汇总。',
      plan: ['拆解目标与能力边界', '并行派发两个子智能体', '汇总结果并跑回归测试', '登记编排交付摘要'],
      tools: [['read', '读取工作区上下文'], ['agent', 'dispatch worker A'], ['agent', 'dispatch worker B'], ['bash', '汇总并运行回归测试']],
      answer: '已并行完成 **2 个子任务** 并汇总校验，全部推理与工具记录可在上方过程组展开回看。\n- **worker A**：负责 `tax-rules.json` 税率规则解析，12 项断言通过\n- **worker B**：负责跨境促销叠加逻辑与边界用例\n- **汇总产物** 已登记到右侧「交付物」，可直接预览或回滚检查点',
      file: { name: 'orchestration-summary.md', detail: '2 个 worker · 已汇总', tag: 'MD', kind: 'md' },
      writes: true,
    },
    bots: {
      reasoning: '调用本机 Bot 连接器检索邮件与工作项，先分类并草拟回复，涉及对外发送的操作留给人来拍板。',
      plan: ['拉取连接器未读邮件', '按意图分类与排优先级', '草拟回复并挂人工闸门'],
      tools: [['read', 'connector: imap'], ['task', 'todo_write · 分类'], ['question', '需要人工确认 #42']],
      answer: '已分类 **18 封邮件**，其中 **2 封退款邮件** 需要你拍板：\n- **#42 Dana**：建议全额退款，回复草稿已拟好\n- **#43 Lee**：疑似重复申请，建议合并工单\n- 审批结果会同步写进工作项看板与哈希链审计日志',
      file: { name: '退款回复草稿.md', detail: '1 项待确认', tag: 'MD', kind: 'md' },
      writes: true,
      approval: {
        title: '参数级审批 · 对外发送邮件',
        desc: 'Scout 准备向 Dana 发送退款回复。真实客户端会在发送前弹出审批闸门。',
        args: 'tool: connector.send\nargs: { to: "dana@example.com", confirm: true }',
      },
    },
    office: {
      reasoning: '解析工作区数据源，计算核心指标与异常波动，生成带筛选的 Excel 并把产物登记到交付物面板。',
      plan: ['读取并清洗数据源', '计算指标与异常波动', '生成 5 工作表 Excel', '回读校验并交付'],
      tools: [['read', 'sales.csv'], ['build', 'build_xlsx · 5 sheets'], ['bash', '回读校验']],
      answer: '报告已生成并通过 `回读校验`，点下方交付物卡片的「查看」可直接预览表格。\n- 包含 **5 张工作表**：总览 / 区域 / 渠道 / 异常明细 / 同比\n- 检出 **2 处环比异常** 已在明细表自动标黄\n- 文件只写入当前工作区，未上传任何数据',
      file: { name: '季度分析报告.xlsx', detail: '5 张工作表 · 已核对', tag: 'XLSX', kind: 'xlsx' },
      writes: true,
      approval: {
        title: '参数级审批 · 写入工作区文件',
        desc: '当前命中 allow/ask/deny 规则中的 ask：写入 Excel 文件前需要你确认。',
        args: 'tool: write_file\npath: ./workspace/季度分析报告.xlsx\nmode: workspace-write',
      },
    },
    dev: {
      reasoning: '在隔离工作区运行回归测试，收集标准输出与退出码，把结果写入终端面板与交付物。',
      plan: ['沙箱内执行测试套件', '检查工作区变更范围', '核对退出码与测试报告'],
      tools: [['bash', 'pytest -q'], ['read', 'git status --short'], ['bash', 'verify exit code']],
      answer: '**27 个测试全部通过**（耗时 `1.8s`），改动严格限定在当前隔离工作区。\n- 右侧「终端」面板已同步完整命令输出\n- 由 **Rust Job Object 沙箱** 承载执行，工作区外写入默认拦截\n- 退出码 `0` 已核对，测试报告已生成',
      file: { name: 'test-results.txt', detail: '27 passed · 1.8s', tag: 'TXT', kind: 'txt' },
      writes: false,
      approval: {
        title: '参数级审批 · 执行命令',
        desc: '命令执行命中 ask 规则，审批后由 Rust 沙箱辅助进程拉起。',
        args: 'tool: run_command\ncmd: pytest -q\nsandbox: job-object',
      },
    },
    security: {
      reasoning: '读取会话访问模式与授权账本，逐条校验审计哈希链，并核对监听地址与凭据加密状态。',
      plan: ['读取访问模式与授权账本', '校验审计哈希链完整性', '核对监听地址与凭据加密'],
      tools: [['read', 'session.accessMode.get'], ['bash', 'audit.verify --chain'], ['task', 'credential: AES + DPAPI']],
      answer: function () { return '安全巡检全部通过，当前处于「**' + modeLabel(state.access) + '**」模式。\n- 后端仅监听 `127.0.0.1`，RPC 令牌鉴权开启\n- **哈希链审计** 校验连续无断裂，凭据 AES + DPAPI 加密\n- 工作区外写入与未授权命令均会被策略拦截'; },
      file: { name: 'audit-2026-12.jsonl', detail: '哈希链校验通过', tag: 'LOG', kind: 'log' },
      writes: false,
    },
    general: {
      reasoning: '先检索工作区上下文与三作用域记忆，匹配可用工具，按当前权限模式生成结果并交付。',
      plan: ['检索上下文与本地记忆', '匹配工具与权限策略', '执行并生成交付摘要'],
      tools: [['read', '工作区上下文'], ['search', '匹配工具与权限'], ['build', '汇总并生成产物']],
      answer: function () { return '已按「**' + modeLabel(state.access) + '**」完成本轮处理。\n- 当前模型：`' + state.model + '`（演示环境为模拟推理）\n- 全部工具参数、返回结果与产物仅保存在本机\n- 可在底部切换 **模型 / 访问模式 / Agent 预设** 再试一轮' },
      file: { name: '工作区变更摘要.md', detail: '仅保存在本机', tag: 'MD', kind: 'md' },
      writes: true,
    },
  }

  function sendDemo(raw) {
    var question = (raw || '').trim()
    if (!question || !chatBox) return
    var kind = classify(question)

    if (state.pendingApproval && (kind === 'approval-allow' || kind === 'approval-deny')) {
      addAnswer(['已收到你的指令：' + (kind === 'approval-allow' ? '批准本次操作。' : '拒绝本次操作。')])
      state.pendingApproval.resolve(kind === 'approval-allow' ? 'allow' : 'deny')
      state.pendingApproval = null
      return
    }
    if (state.running) interruptRunning()

    var runId = state.runId + 1
    state.runId = runId
    state.stopRequested = false
    state.stopRequested = false
    state.pendingApproval = null
    chatBox.querySelectorAll('.app-quick').forEach(function (n) { n.remove() })
    dismissTour()
    state.lastQuestion = question
    userBubble(question)
    if (input) input.value = ''
    state.stickBottom = true
    scrollChat(true)
    setRunning(true)
    var turnStart = Date.now()
    setStatus('思考中… 过程组实时展示推理与工具调用，可随时点击停止或按 Esc')

    var flow = FLOWS[kind === 'approval-allow' || kind === 'approval-deny' ? 'general' : kind] || FLOWS.general
    var proc = createProcessGroup('思考中…', true)
    var reasoning = addReasoning(proc, '', true)
    var plan = addPlan(proc, flow.plan)
    state.activePlan = plan
    var toolRows = []
    state.activeProc = proc
    state.activeToolRows = toolRows

    function elapsedText() { return ((Date.now() - turnStart) / 1000).toFixed(1) + 's' }
    function stopped() { return state.stopRequested || runId !== state.runId }
    function finish(title) {
      plan.completeAll()
      setGroupTitle(proc, (title || '已完成 · ' + toolRows.length + ' 个工具') + ' · ' + elapsedText(), false)
      setRunning(false)
      state.activePlan = null
    }

    // 1) 流式推理
    var chunks = [flow.reasoning.slice(0, 10), flow.reasoning.slice(0, 24), flow.reasoning.slice(0, 42), flow.reasoning]
    chunks.forEach(function (chunk, i) {
      later(function () {
        if (stopped()) return
        reasoning.update(chunk)
      }, 80 + i * 110)
    })

    // 2) 逐个执行工具
    var toolBase = 330
    flow.tools.forEach(function (tool, i) {
      var delay = toolBase + i * 300
      later(function () {
        if (stopped()) return
        var row = addToolRow(proc, tool[0], tool[1], 'running')
        toolRows.push(row)
        plan.advance(Math.min(flow.plan.length - 1, i))
        setGroupTitle(proc, '正在处理 · ' + toolRows.length + ' 个工具 · ' + elapsedText(), true)
        later(function () {
          if (stopped()) { row.setState('denied'); return }
          row.setState('done')
          plan.advance(Math.min(flow.plan.length, i + 1))
          if (tool[0] === 'bash' || tool[0] === 'write' || tool[0] === 'build') {
            state.terminalLines.push(['$ ' + tool[1], 'ok · 本机执行完成'])
            if (state.terminalLines.length > 8) state.terminalLines.shift()
            if (state.panel === 'terminal') renderPanel('terminal')
          }
        }, 190)
      }, delay)
    })

    // 3) 权限判定：只读模式拒绝写入；ask 规则触发审批闸门（只有真实交互后才继续）
    var afterTools = toolBase + flow.tools.length * 300 + 160
    later(function () {
      if (stopped()) return
      reasoning.settle(flow.reasoning)
      if (state.access === 'read-only' && flow.writes) {
        addToolRow(proc, 'write', '写入被权限策略拦截', 'denied').setState('denied')
        finish('已中断 · 仅可查看')
        addAnswer(['当前访问模式为「仅可查看」，写文件与生成交付物被参数级策略拒绝。切换回「工作区内修改」后再试一次。'])
        setStatus('已按「仅可查看」策略拒绝写入 · 可在左下角切换访问模式')
        return
      }
      var needsApproval = flow.approval && state.access !== 'danger-full-access'
      if (needsApproval) {
        setGroupTitle(proc, '等待审批 · ' + toolRows.length + ' 个工具', false)
        setRunning(false)
        setStatus('参数级审批闸门已弹出 · 点「允许一次」「拒绝」或直接输入「批准 / 拒绝」')
        var approval = addApproval(flow.approval, function (choice) {
          state.pendingApproval = null
          if (choice === 'allow') {
            renderAnswer()
          } else {
            finish('已中断 · ' + toolRows.length + ' 个工具')
            addAnswer(['已拒绝该调用，未产生任何文件变更。审批记录仍会写进本机哈希链审计日志。'])
            setStatus('调用已拒绝 · 无文件变更')
          }
        })
        state.pendingApproval = approval
        return
      }
      if (state.access === 'danger-full-access') {
        addProgress(proc, '完全权限：跳过本次工具审批')
      }
      renderAnswer()
    }, afterTools)

    function renderAnswer() {
      if (stopped()) return
      var prefix = state.preset === 'Scout Bot' ? '【Scout】' : state.preset === '研究分析' ? '【研究分析】' : ''
      finish('已完成 · ' + toolRows.length + ' 个工具')
      var answerText = typeof flow.answer === 'function' ? flow.answer() : flow.answer
      var tail = state.access === 'danger-full-access' ? '\n- 本次为**完全权限**，已按设置跳过工具审批' : ''
      var isLocal = MODELS.some(function (m) { return m.name === state.model && m.local })
      addAnswer(prefix + answerText + tail, {
        stream: true,
        note: isLocal ? '本地模型推理 · 数据完全未出本机' : '本地完成 · 会话数据未上传',
        onDone: function (wasStopped) {
          if (wasStopped) return
          addDeliverables([flow.file])
          setStatus('回合完成 · 过程组可折叠回看，点击交付物「查看」预览，「重新生成」可换模型重跑')
        },
      })
    }
  }

  /* ============================================================ 浮层控制 */
  function openModal(id) { var m = byId(id); if (m) m.hidden = false }
  function closeModal(id) { var m = byId(id); if (m) m.hidden = true }
  function closeMenus() {
    if (accessMenu) accessMenu.hidden = true
    var modelMenu = byId('model-menu')
    if (modelMenu) modelMenu.hidden = true
    var modelBtn = appDemo && appDemo.querySelector('[data-action="model-menu"]')
    if (modelBtn) modelBtn.setAttribute('aria-expanded', 'false')
    var presetMenu = byId('preset-menu')
    if (presetMenu) presetMenu.remove()
    var chip = byId('app-preset-chip')
    if (chip) chip.setAttribute('aria-expanded', 'false')
    var trigger = accessRoot && accessRoot.querySelector('.wx-access-mode__trigger')
    if (trigger) trigger.setAttribute('aria-expanded', 'false')
  }
  function closeAllModals() {
    ;['wx-preview', 'wx-risk', 'wx-cmdpal'].forEach(closeModal)
    closeMenus()
    var chip = byId('app-preset-chip')
    if (chip) chip.setAttribute('aria-expanded', 'false')
    var trigger = accessRoot && accessRoot.querySelector('.wx-access-mode__trigger')
    if (trigger) trigger.setAttribute('aria-expanded', 'false')
  }

  function previewFile(name) {
    var title = byId('preview-title')
    var sub = byId('preview-sub')
    var body = byId('preview-body')
    if (!body) return
    title.textContent = name || '文件预览'
    sub.textContent = '演示数据 · 真实客户端支持 DOCX / XLSX / PPTX / PDF / 图片 / 音视频'
    body.textContent = ''

    function table(headers, rows) {
      var t = el('table', 'wx-preview-table')
      var thead = el('thead'), tr = el('tr')
      headers.forEach(function (h) { tr.appendChild(el('th', '', h)) })
      thead.appendChild(tr); t.appendChild(thead)
      var tbody = el('tbody')
      rows.forEach(function (r) {
        var line = el('tr')
        r.forEach(function (c) { line.appendChild(el('td', '', c)) })
        tbody.appendChild(line)
      })
      t.appendChild(tbody)
      body.appendChild(t)
    }
    function pre(text) { body.appendChild(el('pre', 'wx-preview-pre', text)) }
    function note(text) { body.appendChild(el('p', 'wx-preview-note', text)) }

    if (/xlsx|csv|销售|季度|报告/i.test(name)) {
      table(['区域', '本季收入', '环比', '异常标记'], [
        ['华东', '¥ 4,820,000', '+12.4%', '—'],
        ['华南', '¥ 3,610,000', '+8.1%', '—'],
        ['欧洲（EU 促销）', '¥ 2,940,000', '+31.7%', '税则复核通过'],
        ['北美', '¥ 1,880,000', '-4.2%', '需关注'],
      ])
      note('5 张工作表 · 自动筛选已启用 · 数据仅保存在本机工作区')
    } else if (/pptx|竞品/i.test(name)) {
      table(['页码', '标题', '内容要点'], [
        ['01', '封面与结论', '本地优先智能体的三条边界'],
        ['02–04', '能力矩阵', '工具 / 模型 / 编排 / 治理'],
        ['05–09', '场景拆解', '研发、办公、Bots 协作'],
        ['10–12', '安全与成本', '权限审批、审计链、模型自由'],
      ])
      note('12 页可编辑演示文稿 · 10 套配色 × 8 种版式模板')
    } else if (/audit|jsonl|日志/i.test(name)) {
      pre('{"seq":1041,"ts":"2026-12-25T09:12:04Z","tool":"write_file","mode":"workspace-write","hash":"a91f...7c2"}\n' +
          '{"seq":1042,"ts":"2026-12-25T09:12:07Z","tool":"run_command","approved":true,"prev":"a91f...7c2","hash":"3d80...1b9"}\n' +
          '✓ 哈希链校验通过 · 字段级脱敏已启用 · 可一键导出')
    } else if (/test|txt/i.test(name)) {
      pre('$ pytest -q\n...........................  [100%]\n27 passed in 1.8s\n\n工作区变更：3 files, +128 -41')
    } else if (/md|草稿|摘要/i.test(name)) {
      pre('# 摘要\n\n- 所有写入均落在当前工作区，未触达工作区外路径\n' +
          '- 涉及对外发送、命令执行与写文件的调用经过参数级审批\n' +
          '- 会话、记忆、凭据与交付物全部保存在本机')
    } else {
      pre('演示预览 · ' + name + '\n\n这是宣传页中的交互示例。安装 Wexora 后，可在右侧面板直接打开真实文件。')
    }
    openModal('wx-preview')
    renderPanel('deliverables')
  }

  /* ------------------------------------------------ 访问模式 / 风险确认 */
  function applyAccessMode(value) {
    state.access = value
    if (accessRoot) accessRoot.dataset.accessMode = value
    var trigger = accessRoot && accessRoot.querySelector('.wx-access-mode__trigger')
    if (trigger) {
      var label = trigger.querySelector('.wx-access-mode__label')
      var ic = trigger.querySelector('.wx-access-mode__icon')
      if (label) label.textContent = modeLabel(value)
      if (ic) { ic.textContent = ''; ic.appendChild(icon(modeIcon(value), 'wx-ic')) }
      trigger.setAttribute('aria-label', '访问模式，当前：' + modeLabel(value))
    }
    if (accessMenu) {
      accessMenu.querySelectorAll('button').forEach(function (b) {
        b.querySelector('em').textContent = b.dataset.mode === value ? '✓' : ''
      })
    }
    setStatus('访问模式已切换为「' + modeLabel(value) + '」 · 后续工具调用将按该策略执行')
  }
  function openRiskModal() {
    var ack = byId('risk-ack')
    var confirm = byId('risk-confirm')
    if (ack) ack.checked = false
    if (confirm) confirm.disabled = true
    openModal('wx-risk')
  }

  /* ---------------------------------------------------------- 命令面板 */
  var COMMANDS = [
    { label: '场景：多智能体编排', hint: 'Orchestrate', run: function () { selectTab('orchestrate') } },
    { label: '场景：Bots 协作', hint: 'Bots', run: function () { selectTab('bots') } },
    { label: '场景：工具与审批', hint: 'Tools', run: function () { selectTab('tools') } },
    { label: '场景：办公交付物', hint: 'Office', run: function () { selectTab('office') } },
    { label: '场景：权限与审计', hint: 'Security', run: function () { selectTab('security') } },
    { label: '新建会话', hint: 'New session', run: function () { renderScene('new'); if (input) input.focus() } },
    { label: '切换访问模式：仅可查看', hint: 'Read-only', run: function () { applyAccessMode('read-only') } },
    { label: '切换访问模式：工作区内修改', hint: 'Workspace-write', run: function () { applyAccessMode('workspace-write') } },
    { label: '切换访问模式：完全权限', hint: 'Risk confirm', run: openRiskModal },
  ].concat(MODELS.map(function (m) {
    return { label: '切换模型：' + m.name, hint: m.local ? 'Ollama · 本地离线' : 'Model', run: function () { applyModel(m.name) } }
  })).concat([
    { label: '切换应用预览明暗主题', hint: 'Theme', run: function () { toggleAppTheme() } },
    { label: '切换专注模式', hint: 'Focus', run: function () { toggleFocus() } },
    { label: '打开模板库', hint: 'Templates', run: function () { if (templateDock) templateDock.hidden = !templateDock.hidden } },
    { label: '打开交付物面板', hint: 'Right panel', run: function () { renderPanel('deliverables') } },
    { label: '打开终端面板', hint: 'Terminal', run: function () { renderPanel('terminal') } },
  ])
  function renderCommands(filter) {
    var list = byId('cmdpal-list')
    if (!list) return
    list.textContent = ''
    var q = (filter || '').trim().toLowerCase()
    var matched = COMMANDS.filter(function (c) { return !q || c.label.toLowerCase().indexOf(q) >= 0 || c.hint.toLowerCase().indexOf(q) >= 0 })
    if (!matched.length) { list.appendChild(el('div', 'wxrp-title', '没有匹配的命令')); return }
    matched.forEach(function (cmd, idx) {
      var b = el('button', idx === 0 ? 'on' : '')
      b.type = 'button'
      b.appendChild(document.createTextNode(cmd.label))
      b.appendChild(el('span', '', cmd.hint))
      b.addEventListener('click', function () { closeModal('wx-cmdpal'); cmd.run() })
      list.appendChild(b)
    })
  }
  function openCommandPalette() {
    renderCommands('')
    openModal('wx-cmdpal')
    var inp = byId('cmdpal-input')
    if (inp) { inp.value = ''; inp.focus() }
  }

  /* -------------------------------------------------------- 顶部场景 tab */
  function selectTab(key) {
    var tabs = document.querySelectorAll('.tab')
    tabs.forEach(function (t) {
      var on = t.dataset.tab === key
      t.classList.toggle('on', on)
      t.setAttribute('aria-selected', on ? 'true' : 'false')
    })
    var caption = byId('stage-caption')
    if (caption) caption.textContent = CAPTIONS[key] || ''
    if (SCENES[key]) switchScene(key)
  }
  document.querySelectorAll('.tab').forEach(function (tab) {
    tab.addEventListener('click', function () { selectTab(tab.dataset.tab) })
  })

  /* ------------------------------------------------------------ 应用主题 */
  function toggleAppTheme() {
    if (!appDemo) return
    var next = appDemo.dataset.appTheme === 'dark' ? 'light' : 'dark'
    appDemo.dataset.appTheme = next
    storageSet(APP_THEME_KEY, next)
    var use = appDemo.querySelector('.app-theme-btn use')
    if (use) use.setAttribute('href', next === 'dark' ? '#i-sun' : '#i-moon')
    setStatus('应用预览已切换到' + (next === 'dark' ? '深色' : '浅色') + '主题（独立记忆，与真实客户端明暗一致）')
  }
  if (appDemo) {
    var savedAppTheme = storageGet(APP_THEME_KEY, 'light')
    appDemo.dataset.appTheme = savedAppTheme
    var appUse = appDemo.querySelector('.app-theme-btn use')
    if (appUse) appUse.setAttribute('href', savedAppTheme === 'dark' ? '#i-sun' : '#i-moon')
  }

  function toggleFocus() {
    if (!appDemo) return
    var on = !appDemo.hasAttribute('data-focus')
    if (on) appDemo.setAttribute('data-focus', '')
    else appDemo.removeAttribute('data-focus')
    var btn = appDemo.querySelector('[data-action="focus"]')
    if (btn) btn.dataset.active = on ? 'true' : 'false'
    setStatus(on ? '专注模式：隐藏左右两栏，对话列占满窗口' : '已退出专注模式')
  }

  /* ------------------------------------------------------------ 模型选择 */
  function renderModelMenu() {
    var menu = byId('model-menu')
    if (!menu) return
    menu.textContent = ''
    MODELS.forEach(function (m) {
      var b = el('button')
      b.type = 'button'
      b.dataset.model = m.name
      b.setAttribute('role', 'menuitemradio')
      b.setAttribute('aria-checked', m.name === state.model ? 'true' : 'false')
      b.appendChild(el('strong', '', m.name))
      b.appendChild(el('small', '', m.desc))
      b.appendChild(el('em', '', m.name === state.model ? '✓' : ''))
      menu.appendChild(b)
    })
  }
  function applyModel(name, silent) {
    var found = null
    MODELS.forEach(function (m) { if (m.name === name) found = m })
    if (!found) { found = MODELS[0] }
    state.model = found.name
    if (!silent) storageSet('wexora-site-model', state.model)
    var label = byId('app-model-label')
    if (label) label.textContent = state.model
    renderModelMenu()
    if (!silent) setStatus('已切换模型为「' + state.model + '」' + (found.local ? ' · 本地 Ollama 推理，零云端请求' : ' · 后续回答与「重新生成」立即生效'))
  }

  /* ------------------------------------------------------------ 演示委托 */
  function renderTemplates() {
    var list = byId('wx-template-list')
    if (!list) return
    list.textContent = ''
    TEMPLATES.forEach(function (t) {
      var b = el('button', 'wx-template-card')
      b.type = 'button'
      b.appendChild(el('strong', '', t[0]))
      b.appendChild(el('span', '', t[1]))
      b.addEventListener('click', function () {
        if (templateDock) templateDock.hidden = true
        sendDemo(t[0])
      })
      list.appendChild(b)
    })
  }

  function renderPresetMenu(anchor) {
    var old = byId('preset-menu')
    if (old) old.remove()
    var menu = el('div', 'wx-popmenu')
    menu.id = 'preset-menu'
    menu.setAttribute('role', 'menu')
    menu.style.top = '30px'
    menu.style.bottom = 'auto'
    menu.style.right = '0'
    menu.style.left = 'auto'
    PRESETS.forEach(function (preset) {
      var b = el('button', '', null)
      b.type = 'button'
      b.setAttribute('role', 'menuitemradio')
      b.appendChild(icon('wx-i-spark', 'wx-ic'))
      b.appendChild(el('span', '', preset))
      b.appendChild(el('em', '', preset === state.preset ? '✓' : ''))
      b.addEventListener('click', function () {
        state.preset = preset
        anchor.querySelector('span').textContent = preset
        menu.remove()
        anchor.setAttribute('aria-expanded', 'false')
        setStatus('已切换 Agent 预设为「' + preset + '」 · 系统提示、模型与权限将随之复用')
      })
      menu.appendChild(b)
    })
    anchor.parentNode.appendChild(menu)
  }

  if (appDemo) {
    renderTemplates()
    renderModelMenu()
    applyModel(state.model, true)
    appDemo.addEventListener('click', function (e) {
      var target = e.target.closest('button, [data-action], [data-panel], [data-panel-go], [data-scene], [data-mode], [data-model], [data-close-modal]')
      if (!target) return
      var action = target.dataset.action

      if (action === 'scroll-bottom') { state.stickBottom = true; scrollChat(true); return }
      if (action === 'model-menu') {
        var mMenu = byId('model-menu')
        var wasOpen = mMenu && !mMenu.hidden
        closeAllModals()
        if (mMenu && !wasOpen) { renderModelMenu(); mMenu.hidden = false }
        target.setAttribute('aria-expanded', wasOpen ? 'false' : 'true')
        return
      }
      if (target.dataset.model) { closeAllModals(); applyModel(target.dataset.model); return }
      if (action === 'app-theme') { toggleAppTheme(); return }
      if (action === 'dismiss-tour') { dismissTour(); return }
      if (action === 'toggle-tool') {
        var item = target.closest('.wx-tool-item')
        if (item) {
          var detail = item.querySelector('.wx-tool-detail')
          var open = !item.hasAttribute('data-open')
          if (open) item.setAttribute('data-open', '')
          else item.removeAttribute('data-open')
          if (detail) detail.hidden = !open
        }
        return
      }
      if (action === 'regenerate') {
        if (state.lastQuestion) sendDemo(state.lastQuestion)
        return
      }
      if (action === 'new') { renderScene('new'); if (input) input.focus(); return }
      if (action === 'reset') { renderScene(state.scene, true); setStatus('已重演当前场景'); return }
      if (action === 'open-settings') { selectTab('security'); return }
      if (action === 'focus') { toggleFocus(); return }
      if (action === 'toggle-sidebar') {
        var hideSide = !appDemo.hasAttribute('data-sidebar-hidden')
        if (hideSide) appDemo.setAttribute('data-sidebar-hidden', '')
        else appDemo.removeAttribute('data-sidebar-hidden')
        return
      }
      if (action === 'toggle-right') {
        if (window.innerWidth <= 900) {
          var opened = !appDemo.hasAttribute('data-right-open')
          if (opened) appDemo.setAttribute('data-right-open', '')
          else appDemo.removeAttribute('data-right-open')
          if (opened) renderPanel(state.panel)
        } else {
          var hideRight = !appDemo.hasAttribute('data-right-hidden')
          if (hideRight) appDemo.setAttribute('data-right-hidden', '')
          else appDemo.removeAttribute('data-right-hidden')
          if (!hideRight) renderPanel(state.panel)
        }
        return
      }
      if (action === 'preset-menu') {
        var existing = byId('preset-menu')
        var wasOpen = !!existing && !existing.hidden
        closeAllModals()
        if (!wasOpen) {
          renderPresetMenu(target)
          target.setAttribute('aria-expanded', 'true')
        }
        return
      }
      if (action === 'access') {
        var was = accessMenu && !accessMenu.hidden
        closeAllModals()
        if (accessMenu) accessMenu.hidden = was
        target.setAttribute('aria-expanded', was ? 'false' : 'true')
        return
      }
      if (target.dataset.mode) {
        closeAllModals()
        if (target.dataset.mode === 'danger-full-access') openRiskModal()
        else applyAccessMode(target.dataset.mode)
        return
      }
      if (action === 'send') {
        if (state.running) interruptRunning()
        else sendDemo(input ? input.value : '')
        return
      }
      if (action === 'templates') {
        if (templateDock) templateDock.hidden = !templateDock.hidden
        return
      }
      if (action === 'command') { openCommandPalette(); return }
      if (action === 'toggle-process') {
        var proc = target.closest('.wx-process-group')
        if (proc) {
          var willOpen = proc.dataset.open === 'false'
          proc.dataset.open = willOpen ? 'true' : 'false'
          proc.body.hidden = !willOpen
          var ch = proc.querySelector('.wx-process-group__chevron')
          if (ch) { ch.textContent = ''; ch.appendChild(icon(willOpen ? 'wx-i-chevron-up' : 'wx-i-chevron-down', 'wx-ic wx-ic-xs')) }
          target.setAttribute('aria-expanded', willOpen ? 'true' : 'false')
        }
        return
      }
      if (action === 'toggle-reasoning') {
        var wrap = target.closest('.wx-group-reasoning')
        if (wrap) {
          var b = wrap.querySelector('.wx-group-reasoning__body')
          if (b) b.hidden = !b.hidden
        }
        return
      }
      if (action === 'copy-answer') {
        var ans = target.closest('.wx-answer')
        var bodyEl = ans && ans.querySelector('.wx-answer-content')
        if (bodyEl && navigator.clipboard) {
          var rawText = Array.prototype.map.call(bodyEl.children, function (node) {
            return node.tagName === 'UL' ? Array.prototype.map.call(node.children, function (li) { return '- ' + li.textContent }).join('\n') : node.textContent
          }).join('\n')
          navigator.clipboard.writeText(rawText.trim()).then(function () {
            target.textContent = '已复制'
            later(function () { target.textContent = '复制' }, 1200)
          }).catch(function () { /* 权限受限忽略 */ })
        }
        return
      }
      if (action === 'open-deliverables' || target.dataset.action === 'preview-file') {
        renderPanel('deliverables')
        if (target.dataset.file) previewFile(target.dataset.file)
        return
      }
      if (action === 'run-terminal') {
        state.terminalLines.push(['$ pytest -q', '27 passed in 1.8s'])
        if (state.terminalLines.length > 8) state.terminalLines.shift()
        renderPanel('terminal')
        return
      }
      if (action === 'localhost-note') {
        setStatus('127.0.0.1 为真实客户端的本机服务地址，仅监听本机，宣传页不发起连接')
        return
      }
      var panel = target.dataset.panelGo || (target.dataset.panel && target.closest('#app-right-tabs') ? target.dataset.panel : null)
      if (panel) { renderPanel(panel); return }
      var scene = target.dataset.scene
      if (scene) { selectTab(scene); if (input) input.focus() }
    })

    if (input) {
      input.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            if (state.running) interruptRunning()
            else sendDemo(input.value)
          }
      })
    }
    renderPanel('start')
  }

  /* ------------------------------------------------------------ 全局浮层 */
  document.addEventListener('click', function (e) {
    var closer = e.target.closest('[data-close-modal]')
    if (closer) { closeModal(closer.dataset.closeModal); return }
    if (!e.target.closest('#wx-access-mode, #app-preset-chip, #preset-menu, #wx-model-select')) {
      closeMenus()
    }
  })
  var ack = byId('risk-ack'), riskConfirm = byId('risk-confirm')
  if (ack && riskConfirm) {
    ack.addEventListener('change', function () { riskConfirm.disabled = !ack.checked })
    riskConfirm.addEventListener('click', function () {
      closeModal('wx-risk')
      applyAccessMode('danger-full-access')
    })
  }
  var cmdpalInput = byId('cmdpal-input')
  if (cmdpalInput) {
    cmdpalInput.addEventListener('input', function () { renderCommands(cmdpalInput.value) })
    cmdpalInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        var first = byId('cmdpal-list') && byId('cmdpal-list').querySelector('button')
        if (first) first.click()
      }
    })
  }
  document.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault(); openCommandPalette(); return
    }
    if (e.key === 'Escape') {
      closeAllModals()
      if (state.running) interruptRunning()
      return
    }
    if (state.pendingApproval && !e.ctrlKey && !e.metaKey && !e.altKey) {
      var tag = e.target && e.target.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return
      if (e.key === '1') { e.preventDefault(); state.pendingApproval.resolve('allow'); return }
      if (e.key === '2') { e.preventDefault(); state.pendingApproval.resolve('deny'); return }
    }
  })

  /* ======================================================== Bots 看板交互 */
  var BOT_ITEMS = [
    { id: '#42', title: 'Refund reply for Dana', group: 'needs', age: '2m',
      thread: [
        ['Scout', '我已按你的退款政策草拟回复：“Hi Dana, your refund is on its way. It lands in 3 to 5 days.”'],
        ['Scout', '这条回复涉及对外发送，需要你确认后再执行。'],
      ],
      question: 'Send this reply to Dana?',
      opts: ['Send it now', 'Send it at 9 AM', 'Other…'] },
    { id: '#40', title: 'Stale search results', group: 'progress', age: '18m',
      thread: [
        ['Scout', '检索索引里有 14 条超过 30 天的过期结果，已在隔离工作区重建索引。'],
      ], question: '重建完成后要同步到团队知识库吗？', opts: ['同步并归档', '只更新本机'] },
    { id: '#39', title: 'Weekly metrics report', group: 'progress', age: '41m',
      thread: [
        ['Scout', '本周指标已汇总：活跃会话 +18%，工具调用成功率 99.2%。'],
      ], question: '要把周报生成为可编辑 Excel 吗？', opts: ['生成 Excel', '生成 Markdown'] },
  ]
  var activeBot = '#42'
  function renderBotBoard() {
    var needs = byId('bb-needs'), progress = byId('bb-progress')
    if (!needs || !progress) return
    needs.textContent = ''; progress.textContent = ''
    var needsCount = BOT_ITEMS.filter(function (i) { return i.group === 'needs' }).length
    var badge = byId('bb-count')
    if (badge) badge.textContent = needsCount ? needsCount + ' needs you' : 'All clear'
    BOT_ITEMS.forEach(function (item) {
      var b = el('button', 'bb-row' + (item.id === activeBot ? ' on' : ''))
      b.type = 'button'
      b.appendChild(el('span', '', item.id))
      b.appendChild(document.createTextNode(item.title))
      b.appendChild(el('em', '', item.age))
      b.addEventListener('click', function () { activeBot = item.id; renderBotBoard() })
      if (item.group === 'needs') needs.appendChild(b)
      else progress.appendChild(b)
    })
    var item = BOT_ITEMS.find(function (i) { return i.id === activeBot }) || BOT_ITEMS[0]
    var title = byId('bb-thread-title')
    if (title) {
      title.textContent = ''
      title.appendChild(document.createTextNode(item.id + ' ' + item.title + ' '))
      var tag = el('span', 'bb-tag', item.group === 'needs' ? 'Needs you' : item.done ? 'Done' : 'In progress')
      title.appendChild(tag)
    }
    var stream = byId('bb-stream'), opts = byId('bb-opts')
    if (!stream || !opts) return
    stream.textContent = ''
    item.thread.forEach(function (m) {
      var p = el('div', 'bb-msg')
      p.appendChild(el('strong', '', m[0]))
      p.appendChild(document.createTextNode('“' + m[1] + '”'))
      stream.appendChild(p)
    })
    if (item.question && !item.done) {
      stream.appendChild(el('div', 'bb-msg bb-q', item.question))
      opts.textContent = ''
      item.opts.forEach(function (opt, idx) {
        var b = el('button')
        b.type = 'button'
        b.appendChild(el('i', '', String(idx + 1)))
        b.appendChild(document.createTextNode(opt))
        b.addEventListener('click', function () {
          item.done = true
          item.group = 'progress'
          item.thread.push(['你', opt])
          item.thread.push(['Scout', '收到，已写入工作项与本机审计日志。后续可随时在会话里继续派活。'])
          item.question = ''
          renderBotBoard()
        })
        opts.appendChild(b)
      })
    } else {
      opts.textContent = ''
      var done = el('div', 'bb-msg', '✓ 已处理完毕 · 工作项与产物保留在本机')
      opts.appendChild(done)
    }
  }
  renderBotBoard()

  /* ============================================================ 下载数据 */
  function setButton(link, text, withIcon) {
    link.textContent = ''
    if (withIcon) link.appendChild(icon('i-download', 'ic'))
    link.appendChild(document.createTextNode(text))
  }
  function renderAssets(assets) {
    var box = byId('dl-files')
    if (!box) return
    box.textContent = ''
    assets.filter(function (a) { return /\.(exe|yml|blockmap)$/i.test(a.name || '') }).slice(0, 6).forEach(function (asset) {
      var link = document.createElement('a')
      link.href = safeUrl(asset.browser_download_url)
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.appendChild(document.createTextNode(asset.name))
      link.appendChild(el('em', '', formatSize(asset.size)))
      box.appendChild(link)
    })
  }
  function applyRelease(data) {
    var tag = data.tag_name || ''
    var published = formatDate(data.published_at || data.created_at)
    var assets = Array.isArray(data.assets) ? data.assets : []
    var installer = assets.find(function (a) { return /\.exe$/i.test(a.name || '') && !/blockmap/i.test(a.name || '') && /setup/i.test(a.name || '') })
      || assets.find(function (a) { return /\.exe$/i.test(a.name || '') && !/blockmap/i.test(a.name || '') })

    var heroPill = byId('hero-pill-text')
    if (heroPill) heroPill.textContent = tag ? ('最新正式版 ' + tag + (published ? ' · ' + published : '') + ' · MIT 开源 · 无需账号') : 'MIT 开源 · 本地优先 · 无需账号'
    var dlVersion = byId('dl-version')
    if (dlVersion) dlVersion.textContent = tag ? ('版本 ' + tag + (published ? ' · 发布于 ' + published : '') + ' · Windows 10 22H2+ x64') : 'Windows 10 22H2+ · x64'
    var hero = byId('hero-download'), primary = byId('dl-primary'), status = byId('dl-status')
    if (installer) {
      var url = safeUrl(installer.browser_download_url)
      if (hero) { hero.href = url; setButton(hero, '下载 Windows 安装包', true) }
      if (primary) { primary.href = url; setButton(primary, '下载 ' + installer.name, true) }
      if (status) status.textContent = '直接下载安装包（' + formatSize(installer.size) + '），双击安装即用；首次若出现 SmartScreen，选「更多信息 → 仍要运行」。'
      renderAssets(assets)
    } else {
      if (hero) { hero.href = '#download'; setButton(hero, '下载 Windows 安装包', true) }
      if (primary) { primary.href = RELEASES; primary.target = '_blank'; primary.rel = 'noopener noreferrer'; setButton(primary, '前往 Releases 查看', false) }
      if (status) status.textContent = '该版本暂未附带安装包，请前往 Releases 确认。'
    }
  }
  function applyNoRelease() {
    var dlVersion = byId('dl-version')
    if (dlVersion) dlVersion.textContent = '尚无正式发布版本 · 可先在 GitHub Actions 查看打包进度'
    var primary = byId('dl-primary')
    if (primary) { primary.href = RELEASES; primary.target = '_blank'; primary.rel = 'noopener noreferrer'; setButton(primary, '前往 Releases 查看', false) }
    var status = byId('dl-status')
    if (status) status.textContent = '首个正式版发布后，这里会自动出现安装包直链。'
    var box = byId('dl-files')
    if (box) {
      box.textContent = ''
      ;[['Releases', RELEASES], ['Actions', ACTIONS]].forEach(function (pair) {
        var a = document.createElement('a')
        a.href = pair[1]; a.target = '_blank'; a.rel = 'noopener noreferrer'
        a.appendChild(document.createTextNode(pair[0]))
        box.appendChild(a)
      })
    }
  }

  var controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  var timer = controller ? setTimeout(function () { controller.abort() }, 6000) : null
  fetch(API, { headers: { 'Accept': 'application/vnd.github+json' }, signal: controller ? controller.signal : undefined })
    .then(function (res) {
      if (res.status === 404) throw new Error('no-release')
      if (!res.ok) throw new Error('HTTP ' + res.status)
      return res.json()
    })
    .then(function (data) {
      if (timer) clearTimeout(timer)
      if (!data || typeof data !== 'object' || !data.tag_name) throw new Error('invalid release')
      applyRelease(data)
    })
    .catch(function () {
      if (timer) clearTimeout(timer)
      applyNoRelease()
    })

  /* ------------------------------------------------------------ 初始场景 */
  renderScene('orchestrate', true)
})()
