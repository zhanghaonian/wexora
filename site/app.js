/**
 * 宣传页交互：主题切换、滚动渐入、GitHub Releases 动态数据。
 *
 * 下载策略：
 *   - Release 存在且含 Windows .exe 资产 → 按钮直链该资产的 browser_download_url
 *   - 否则 → 明确提示「暂无正式安装包」，跳转到 Releases / Actions，不假装能下载
 * 所有接口文本经 textContent / 转义写入，杜绝 HTML 注入。
 */
(function () {
  'use strict'

  var API = 'https://api.github.com/repos/zhanghaonian/wexora/releases/latest'
  var REPO = 'https://github.com/zhanghaonian/wexora'
  var RELEASES = REPO + '/releases'
  var LATEST = REPO + '/releases/latest'
  var ACTIONS = REPO + '/actions'

  function byId(id) { return document.getElementById(id) }
  function icon(id) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('class', 'ic')
    var use = document.createElementNS('http://www.w3.org/2000/svg', 'use')
    use.setAttribute('href', '#' + id)
    svg.appendChild(use)
    return svg
  }
  function safeUrl(url) {
    return typeof url === 'string' && /^https:\/\//i.test(url) ? url : RELEASES
  }
  function formatSize(bytes) {
    if (typeof bytes !== 'number' || bytes <= 0) return ''
    var units = ['B', 'KB', 'MB', 'GB']
    var value = bytes
    var i = 0
    while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1 }
    return value.toFixed(i === 0 ? 0 : 1) + ' ' + units[i]
  }
  function formatDate(text) {
    var d = new Date(text)
    if (isNaN(d.getTime())) return ''
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
  }
  function escapeHtml(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  }

  /* ------------------------------------------------------------ 主题切换 */
  var themeKey = 'wexora-site-theme'
  function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme)
    try { localStorage.setItem(themeKey, theme) } catch (e) { /* ignore */ }
  }
  (function initTheme() {
    var saved = null
    try { saved = localStorage.getItem(themeKey) } catch (e) { /* ignore */ }
    if (saved === 'light' || saved === 'dark') { setTheme(saved); return }
    var prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches
    setTheme(prefersLight ? 'light' : 'dark')
  })()
  var toggle = byId('theme-toggle')
  if (toggle) {
    toggle.addEventListener('click', function () {
      var cur = document.documentElement.getAttribute('data-theme')
      setTheme(cur === 'dark' ? 'light' : 'dark')
    })
  }

  /* ------------------------------------------------------------ 滚动渐入 */
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target) }
      })
    }, { threshold: .1, rootMargin: '0px 0px -30px 0px' })
    document.querySelectorAll('.reveal').forEach(function (el) { io.observe(el) })
  } else {
    document.querySelectorAll('.reveal').forEach(function (el) { el.classList.add('in') })
  }

  /* -------------------------------------------------------- 极简 Markdown */
  function renderMarkdown(source) {
    var lines = String(source || '').replace(/\r\n/g, '\n').split('\n')
    var out = []
    var inCode = false
    var inList = false
    function closeList() { if (inList) { out.push('</ul>'); inList = false } }
    function inline(text) {
      return escapeHtml(text)
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\[([^\]]+)\]\((https:\/\/[^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    }
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i]
      if (/^\s*```/.test(line)) {
        closeList(); out.push(inCode ? '</code></pre>' : '<pre><code>'); inCode = !inCode; continue
      }
      if (inCode) { out.push(escapeHtml(line) + '\n'); continue }
      var heading = /^(#{1,3})\s+(.*)$/.exec(line)
      if (heading) {
        closeList()
        var level = heading[1].length
        out.push('<h' + level + '>' + inline(heading[2]) + '</h' + level + '>')
        continue
      }
      var bullet = /^\s*[-*]\s+(.*)$/.exec(line)
      if (bullet) {
        if (!inList) { out.push('<ul>'); inList = true }
        out.push('<li>' + inline(bullet[1]) + '</li>')
        continue
      }
      closeList()
      if (line.trim() === '') continue
      out.push('<p>' + inline(line) + '</p>')
    }
    closeList()
    if (inCode) out.push('</code></pre>')
    return out.join('')
  }

  /* ---------------------------------------------------------- 渲染发布态 */
  function setButton(link, label, withIcon) {
    link.textContent = ''
    if (withIcon) link.appendChild(icon('i-download'))
    link.appendChild(document.createTextNode(label))
  }

  function applyRelease(data) {
    var tag = typeof data.tag_name === 'string' ? data.tag_name : ''
    var name = typeof data.name === 'string' && data.name.trim() ? data.name : ('Wexora ' + (tag || '最新版'))
    var published = formatDate(data.published_at || data.created_at)
    var assets = Array.isArray(data.assets) ? data.assets : []
    var installer = assets.find(function (a) {
      return /\.exe$/i.test(a.name || '') && !/blockmap/i.test(a.name || '') && /setup/i.test(a.name || '')
    }) || assets.find(function (a) {
      return /\.exe$/i.test(a.name || '') && !/blockmap/i.test(a.name || '')
    })

    var heroPill = byId('hero-pill-text')
    if (heroPill) heroPill.textContent = tag ? ('最新正式版 ' + tag + (published ? ' · ' + published : '')) : '本地优先 · Windows 桌面 · MIT 开源'

    var dlVersion = byId('dl-version')
    if (dlVersion) dlVersion.textContent = tag ? ('版本 ' + tag + (published ? ' · 发布于 ' + published : '')) : '最新版本'
    var dlTitle = byId('dl-title')
    if (dlTitle) dlTitle.textContent = name

    if (installer) {
      var url = safeUrl(installer.browser_download_url)
      var primary = byId('dl-primary')
      if (primary) { primary.href = url; setButton(primary, '下载 ' + installer.name, true) }
      var hero = byId('hero-download')
      if (hero) { hero.href = url; setButton(hero, '下载 Windows 安装包', true) }
      var status = byId('dl-status')
      if (status) status.textContent = '直接下载安装包（' + formatSize(installer.size) + '），双击安装即可。'
    } else {
      // 有 Release 但没有 .exe 资产：诚实告知
      var primary2 = byId('dl-primary')
      if (primary2) { primary2.href = RELEASES; setButton(primary2, '前往 Releases 查看', false) }
      var status2 = byId('dl-status')
      if (status2) status2.textContent = '该版本暂未附带 Windows 安装包，请前往 Releases 页确认。'
    }

    var files = byId('dl-files')
    if (files) {
      files.textContent = ''
      var visible = assets.filter(function (a) { return /\.(exe|yml|blockmap)$/i.test(a.name || '') }).slice(0, 8)
      if (visible.length === 0) {
        var hint = document.createElement('p')
        hint.className = 'files-hint'
        hint.textContent = '该 Release 暂未上传安装包资产。'
        files.appendChild(hint)
      } else {
        visible.forEach(function (asset) {
          var row = document.createElement('div')
          row.className = 'file-row'
          var link = document.createElement('a')
          link.href = safeUrl(asset.browser_download_url)
          link.target = '_blank'
          link.rel = 'noopener noreferrer'
          link.appendChild(icon('i-download'))
          link.appendChild(document.createTextNode(asset.name))
          var size = document.createElement('span')
          size.textContent = formatSize(asset.size)
          row.appendChild(link)
          row.appendChild(size)
          files.appendChild(row)
        })
      }
    }

    var changelog = byId('changelog-body')
    if (changelog) {
      var body = typeof data.body === 'string' ? data.body.trim() : ''
      if (body) changelog.innerHTML = renderMarkdown(body)
      else changelog.innerHTML = '<p class="files-hint">该版本暂无发行说明，可在 GitHub Releases 查看完整记录。</p>'
    }
  }

  function applyNoRelease() {
    var dlVersion = byId('dl-version')
    if (dlVersion) dlVersion.textContent = '尚无正式发布版本'
    var primary = byId('dl-primary')
    if (primary) { primary.href = RELEASES; primary.target = '_blank'; primary.rel = 'noopener noreferrer'; setButton(primary, '前往 Releases 查看', false) }
    var hero = byId('hero-download')
    if (hero) { hero.href = '#download'; hero.removeAttribute('target'); setButton(hero, '查看下载说明', true) }
    var status = byId('dl-status')
    if (status) status.textContent = '当前仓库还没有已发布的正式安装包。可先在 GitHub Actions 查看打包进度，或在 Releases 页获取最新动态。'
    var files = byId('dl-files')
    if (files) {
      files.textContent = ''
      ;[['前往 Releases', RELEASES], ['查看打包状态', ACTIONS]].forEach(function (pair) {
        var row = document.createElement('div')
        row.className = 'file-row'
        var link = document.createElement('a')
        link.href = pair[1]
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
        link.appendChild(icon('i-external'))
        link.appendChild(document.createTextNode(pair[0]))
        row.appendChild(link)
        files.appendChild(row)
      })
    }
    var changelog = byId('changelog-body')
    if (changelog) changelog.innerHTML = '<p class="files-hint">暂无发行说明。首个正式版发布后，这里会自动展示更新日志与下载链接。</p>'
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
