/**
 * 宣传页交互：主题切换 + 可交互桌面版演示 + GitHub Releases 动态数据。
 *
 * 下载策略：
 *   - Release 存在且含 Windows .exe 资产 → 按钮与 Hero 直链该资产
 *   - 否则 → 明确提示「暂无正式安装包」，跳到 Releases / Actions
 * 所有接口文本经 textContent / DOM 写入，杜绝 HTML 注入。
 */
(function () {
  'use strict'

  var API = 'https://api.github.com/repos/zhanghaonian/wexora/releases/latest'
  var REPO = 'https://github.com/zhanghaonian/wexora'
  var RELEASES = REPO + '/releases'
  var ACTIONS = REPO + '/actions'

  function byId(id) { return document.getElementById(id) }
  function safeUrl(url) { return typeof url === 'string' && /^https:\/\//i.test(url) ? url : RELEASES }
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
  function el(tag, cls, text) {
    var node = document.createElement(tag)
    if (cls) node.className = cls
    if (text !== undefined) node.textContent = text
    return node
  }

  /* ------------------------------------------------------------ 主题切换 */
  var THEME_KEY = 'wexora-site-theme'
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
    if (persist) {
      try { localStorage.setItem(THEME_KEY, mode) } catch (e) { /* 隐私模式忽略 */ }
    }
  }
  var savedMode = 'dark'
  try { savedMode = localStorage.getItem(THEME_KEY) || 'dark' } catch (e) { /* 忽略 */ }
  applyTheme(savedMode, false)
  themeBtns.forEach(function (btn) {
    btn.addEventListener('click', function () { applyTheme(btn.dataset.themeSet, true) })
  })
  if (mq && mq.addEventListener) {
    mq.addEventListener('change', function () {
      if (document.documentElement.dataset.themeMode === 'system') applyTheme('system', false)
    })
  }

  /* ------------------------------------------------------------ 特性 tab */
  var CAPTIONS = {
    orchestrate: '多智能体编排、子任务与共享记忆，都在同一个窗口。',
    bots: '有身份的 Bots：在对话里 @ 它，或让邮件、定时任务把它叫醒。',
    tools: '80+ 内置工具：文件、命令、Git、办公文档、OCR、浏览器与更多。',
    preview: '右侧面板：工作区文件、交付物、终端、浏览器，支持分屏与全屏。',
    local: '本地优先：127.0.0.1 监听、DPAPI 加密凭据、三档权限与哈希链审计。',
  }
  var tabs = document.querySelectorAll('.tab')
  var caption = byId('stage-caption')
  tabs.forEach(function (tab) {
    tab.addEventListener('click', function () {
      tabs.forEach(function (t) { t.classList.remove('on'); t.setAttribute('aria-selected', 'false') })
      tab.classList.add('on')
      tab.setAttribute('aria-selected', 'true')
      if (caption) caption.textContent = CAPTIONS[tab.dataset.tab] || ''
      if (SCENES[tab.dataset.tab]) renderScene(tab.dataset.tab)
    })
  })

  /* -------------------------------------------------- 可交互桌面版演示 */
  var SCENES = {
    orchestrate: {
      title: 'Fix ACME-412: EU promo tax', chip: '默认助手', panel: 'start',
      user: '把 EU 促销税则拆成两个 worker 并行处理，完成后汇总。',
      steps: ['读取工作区文件', '拆分 tax-rules / promo-tests', '汇总结果与交付物'],
      answer: '两个 worker 已在独立工作区完成，27 个回归测试全部通过：',
      file: ['季度分析报告.xlsx', '交付物 · 5 张工作表'],
    },
    bots: {
      title: 'Scout · 工作项看板', chip: 'Scout Bot', panel: 'deliverables',
      user: '@Scout 把本周退款邮件分类，需要我拍板的先列出来。',
      steps: ['读取连接器里的邮件', '按规则分类并草拟回复', '汇总需要人工确认的项'],
      answer: '已处理 18 封邮件，其中 1 封需要你确认；其余已写入工作项看板。',
      file: ['退款回复草稿.md', '交付物 · 1 项待确认'],
    },
    tools: {
      title: 'MCP 与技能 · 80+ 工具', chip: '工具编排', panel: 'files',
      user: '读取 sales.csv，生成带自动筛选的 Excel 报表并校验。',
      steps: ['匹配内置工具 parse_file', '调用 build_xlsx（参数级审批）', '回读校验并交付'],
      answer: '全部工具调用都在本机完成，参数经审批后执行：',
      file: ['sales_report.xlsx', '交付物 · 4 张工作表'],
    },
    preview: {
      title: '竞品调研与 PPT', chip: '默认助手', panel: 'deliverables',
      user: '整理竞品调研结果，输出一份 12 页的演示文稿。',
      steps: ['汇总工作区笔记与网页摘录', '编排大纲与图表', '写入 PPTX 并预览'],
      answer: '已生成可编辑的演示文稿，右侧「交付物」可直接打开：',
      file: ['竞品调研.pptx', '交付物 · 12 页'],
    },
    local: {
      title: '设置 · 权限与安全', chip: '本地优先', panel: 'start',
      user: '检查当前权限模式、凭据加密与审计链。',
      steps: ['读取权限配置与账本', '校验哈希链审计日志', '确认仅监听 127.0.0.1'],
      answer: '当前为「工作区内修改」，凭据以 AES + DPAPI 加密，审计链完整。',
      file: ['audit-2026-12.jsonl', '交付物 · 哈希链校验通过'],
    },
    report: {
      title: '季度分析报告', chip: '默认助手', panel: 'deliverables',
      user: '按季度汇总销售数据，标注异常波动并导出表格。',
      steps: ['解析 3 个月明细', '计算环比与异常点', '生成带筛选的 Excel'],
      answer: '已定位 2 处异常波动，明细与汇总已写入交付物：',
      file: ['季度分析报告.xlsx', '交付物 · 5 张工作表'],
    },
    pipeline: {
      title: '数据管道重构', chip: '默认助手', panel: 'terminal',
      user: '在隔离工作区重构 ETL 脚本并运行全部测试。',
      steps: ['读取现有脚本与测试', '在独立工作区改写', '终端运行回归测试'],
      answer: '重构完成，27 个测试全部通过，改动仅落在当前工作区：',
      file: ['pipeline.diff', '交付物 · 3 个文件变更'],
    },
    new: { title: '新会话', chip: '默认助手', panel: 'start', empty: true },
  }

  var PANELS = {
    start: {
      title: '开始',
      links: [['files', '▤', '工作区文件'], ['deliverables', '▣', '交付物'], ['terminal', '>_', '新建终端'], ['browser', '◉', '浏览器']],
    },
    files: { title: '工作区文件', rows: [['tax-rules.json', '2.1 KB'], ['promo-tests.spec.ts', '8.4 KB'], ['sales.csv', '182 行'], ['notes.md', '1.2 KB']] },
    deliverables: { title: '交付物', rows: [['季度分析报告.xlsx', '5 张工作表'], ['销售汇总.md', '已核对'], ['竞品调研.pptx', '12 页']] },
    terminal: { title: '终端 · powershell', code: [['$ pytest -q', '27 passed in 1.8s'], ['$ git status --short', ' M src/tax/rules.ts']] },
    browser: { title: '浏览器', rows: [['127.0.0.1:4173', '本地预览'], ['127.0.0.1:6900', '后端服务（仅本机）']] },
  }

  var ACCESS_MODES = ['工作区内修改', '仅可查看', '完全权限']
  var accessIndex = 0
  var appDemo = byId('app-demo')
  var chatBox = byId('app-chat')
  var sessionTitle = byId('app-session-title')
  var modeChip = byId('app-mode-chip')
  var input = byId('app-input')
  var accessBtn = byId('app-access')
  var rightBody = byId('app-right-body')
  var rightTabs = byId('app-right-tabs')
  var timers = []

  function clearTimers() {
    timers.forEach(function (t) { clearTimeout(t) })
    timers = []
  }

  function renderPanel(key) {
    var data = PANELS[key] || PANELS.start
    if (rightTabs) {
      rightTabs.querySelectorAll('button').forEach(function (b) {
        b.classList.toggle('on', b.dataset.panel === key)
      })
    }
    if (!rightBody) return
    rightBody.textContent = ''
    rightBody.appendChild(el('div', 'app-guide-title', data.title))
    if (data.links) {
      data.links.forEach(function (item) {
        var b = el('button', 'app-guide-item')
        b.type = 'button'
        b.dataset.panelGo = item[0]
        b.appendChild(el('span', '', item[1]))
        b.appendChild(el('span', '', item[2]))
        rightBody.appendChild(b)
      })
    }
    if (data.rows) {
      data.rows.forEach(function (row) {
        var d = el('div', 'app-file-row')
        d.appendChild(el('strong', '', row[0]))
        d.appendChild(el('span', '', row[1]))
        rightBody.appendChild(d)
      })
    }
    if (data.code) {
      data.code.forEach(function (line) {
        var d = el('div', 'app-term-line')
        d.appendChild(el('b', '', line[0]))
        d.appendChild(document.createTextNode('  ' + line[1]))
        rightBody.appendChild(d)
      })
    }
  }

  function addQuickChips() {
    var q = el('div', 'app-quick')
    ;['分析工作区文件', '生成季度报告', '检查并运行测试'].forEach(function (text) {
      var b = el('button', '', text)
      b.type = 'button'
      b.addEventListener('click', function () {
        if (input) { input.value = text; sendDemo(text) }
      })
      q.appendChild(b)
    })
    chatBox.appendChild(q)
  }

  function renderScene(key) {
    var scene = SCENES[key]
    if (!scene || !chatBox) return
    clearTimers()
    if (sessionTitle) sessionTitle.textContent = scene.title
    if (modeChip) modeChip.textContent = scene.chip
    chatBox.textContent = ''
    if (scene.empty) {
      addQuickChips()
    } else {
      chatBox.appendChild(el('div', 'app-msg-user', scene.user))
      var proc = el('div', 'app-process')
      var head = el('div', 'app-process-head')
      head.dataset.action = 'toggle-process'
      head.appendChild(el('span', '', '✦'))
      head.appendChild(el('span', '', '思考'))
      head.appendChild(el('em', '', '已完成 · ' + scene.steps.length + ' 项'))
      proc.appendChild(head)
      var body = el('div', 'app-process-body')
      scene.steps.forEach(function (step) {
        var row = el('div')
        row.appendChild(el('span', 'app-step-dot done'))
        row.appendChild(document.createTextNode(step))
        row.appendChild(el('em', '', '完成'))
        body.appendChild(row)
      })
      proc.appendChild(body)
      chatBox.appendChild(proc)
      chatBox.appendChild(el('div', 'app-answer', scene.answer))
      var deliv = el('div', 'app-deliverable')
      deliv.appendChild(el('span', '', '▤'))
      var info = el('div')
      info.appendChild(el('strong', '', scene.file[0]))
      info.appendChild(el('span', '', scene.file[1]))
      deliv.appendChild(info)
      var view = el('em', '', '查看')
      view.dataset.action = 'open-deliverables'
      deliv.appendChild(view)
      chatBox.appendChild(deliv)
    }
    renderPanel(scene.panel || 'start')
    document.querySelectorAll('.app-side-item, .app-side-foot').forEach(function (b) {
      b.classList.toggle('active', b.dataset.scene === key)
    })
  }

  function sendDemo(text) {
    var question = (text || '').trim()
    if (!question || !chatBox) return
    clearTimers()
    chatBox.querySelectorAll('.app-quick').forEach(function (n) { n.remove() })
    chatBox.appendChild(el('div', 'app-msg-user', question))
    var proc = el('div', 'app-process')
    var head = el('div', 'app-process-head')
    head.dataset.action = 'toggle-process'
    head.appendChild(el('span', '', '✦'))
    head.appendChild(el('span', '', '思考'))
    var status = el('em', '', '进行中…')
    head.appendChild(status)
    proc.appendChild(head)
    var body = el('div', 'app-process-body')
    var steps = ['读取工作区上下文', '匹配工具与权限', '汇总并生成交付物']
    var rows = steps.map(function (label) {
      var row = el('div')
      row.appendChild(el('span', 'app-step-dot pending'))
      row.appendChild(document.createTextNode(label))
      var em = el('em', '', '等待')
      row.appendChild(em)
      body.appendChild(row)
      return { dot: row.querySelector('.app-step-dot'), em: em }
    })
    proc.appendChild(body)
    chatBox.appendChild(proc)
    chatBox.scrollTop = chatBox.scrollHeight
    if (input) input.value = ''

    rows.forEach(function (r, i) {
      timers.push(setTimeout(function () {
        r.dot.className = 'app-step-dot running'
        r.em.textContent = '执行中'
        chatBox.scrollTop = chatBox.scrollHeight
      }, 180 + i * 420))
      timers.push(setTimeout(function () {
        r.dot.className = 'app-step-dot done'
        r.em.textContent = '完成'
      }, 520 + i * 420))
    })
    timers.push(setTimeout(function () {
      status.textContent = '已完成 · 3 项'
      var isReport = /报告|报表|表格|excel|ppt|分析/i.test(question)
      var isTest = /测试|终端|运行|构建/i.test(question)
      var answer = isTest
        ? '已在隔离工作区执行，测试全部通过；权限模式为「' + ACCESS_MODES[accessIndex] + '」，全程仅本地运行。'
        : isReport
          ? '已按当前工作区数据完成整理与校验，交付物已生成，可在右侧「交付物」中查看：'
          : '已按「' + ACCESS_MODES[accessIndex] + '」完成处理，全部工具调用与记忆都留在本机：'
      chatBox.appendChild(el('div', 'app-answer', answer))
      var deliv = el('div', 'app-deliverable')
      deliv.appendChild(el('span', '', '▤'))
      var info = el('div')
      info.appendChild(el('strong', '', isTest ? 'test-results.txt' : isReport ? '报告.xlsx' : '工作区变更摘要.md'))
      info.appendChild(el('span', '', '交付物 · 仅保存在本机'))
      deliv.appendChild(info)
      var view = el('em', '', '查看')
      view.dataset.action = 'open-deliverables'
      deliv.appendChild(view)
      chatBox.appendChild(deliv)
      chatBox.scrollTop = chatBox.scrollHeight
    }, 520 + rows.length * 420))
  }

  if (appDemo) {
    appDemo.addEventListener('click', function (e) {
      var target = e.target.closest('button, [data-action], [data-panel-go]')
      if (!target) return
      var action = target.dataset.action
      if (action === 'app-theme') {
        var dark = appDemo.dataset.appTheme === 'dark'
        appDemo.dataset.appTheme = dark ? 'light' : 'dark'
        var use = appDemo.querySelector('.app-theme-btn use')
        if (use) use.setAttribute('href', dark ? '#i-moon' : '#i-sun')
        return
      }
      if (action === 'new') { renderScene('new'); if (input) input.focus(); return }
      if (action === 'access') {
        accessIndex = (accessIndex + 1) % ACCESS_MODES.length
        var label = accessBtn && accessBtn.querySelectorAll('span')[1]
        if (label) label.textContent = ACCESS_MODES[accessIndex]
        return
      }
      if (action === 'send') { sendDemo(input ? input.value : ''); return }
      if (action === 'toggle-process') {
        var proc = target.closest('.app-process')
        if (proc) proc.classList.toggle('collapsed')
        return
      }
      if (action === 'open-deliverables') { renderPanel('deliverables'); return }
      var panel = target.dataset.panelGo || (target.dataset.panel && target.closest('#app-right-tabs') ? target.dataset.panel : null)
      if (panel) { renderPanel(panel); return }
      var scene = target.dataset.scene
      if (scene) { renderScene(scene); if (input) input.focus() }
    })
    if (input) {
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); sendDemo(input.value) }
      })
    }
    renderPanel('start')
  }

  /* ------------------------------------------------------------ 下载按钮 */
  function setButton(link, text, withIcon) {
    link.textContent = ''
    if (withIcon) {
      var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      svg.setAttribute('class', 'ic')
      var use = document.createElementNS('http://www.w3.org/2000/svg', 'use')
      use.setAttribute('href', '#i-download')
      svg.appendChild(use)
      link.appendChild(svg)
    }
    link.appendChild(document.createTextNode(text))
  }

  function renderAssets(assets) {
    var box = byId('dl-files')
    if (!box) return
    box.textContent = ''
    var visible = assets.filter(function (a) { return /\.(exe|yml|blockmap)$/i.test(a.name || '') }).slice(0, 6)
    visible.forEach(function (asset) {
      var link = document.createElement('a')
      link.href = safeUrl(asset.browser_download_url)
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.appendChild(document.createTextNode(asset.name))
      var em = document.createElement('em')
      em.textContent = formatSize(asset.size)
      link.appendChild(em)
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
    if (dlVersion) dlVersion.textContent = tag ? ('版本 ' + tag + (published ? ' · 发布于 ' + published : '')) : 'Windows 10 22H2+ · x64'
    var hero = byId('hero-download')
    var primary = byId('dl-primary')
    var status = byId('dl-status')

    if (installer) {
      var url = safeUrl(installer.browser_download_url)
      if (hero) { hero.href = url; setButton(hero, '下载 Windows 安装包', true) }
      if (primary) { primary.href = url; setButton(primary, '下载 ' + installer.name, true) }
      if (status) status.textContent = '直接下载安装包（' + formatSize(installer.size) + '），双击安装即可。'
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
  fetch(API, {
    headers: { 'Accept': 'application/vnd.github+json' },
    signal: controller ? controller.signal : undefined,
  })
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
})()
