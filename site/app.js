/**
 * 宣传页交互：特性 tab 切换 + GitHub Releases 动态数据。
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
    })
  })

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
