/**
 * 宣传页动态数据：从 GitHub Releases API 读取最新版本与发行说明。
 *
 * 只做只读展示，失败时保留静态兜底文案，不影响页面可用性。
 * 所有来自接口的文本都经 textContent / 转义后写入，杜绝 HTML 注入。
 */
(function () {
  'use strict'

  var API = 'https://api.github.com/repos/zhanghaonian/wexora/releases/latest'
  var REPO = 'https://github.com/zhanghaonian/wexora'
  var RELEASES = REPO + '/releases'
  var LATEST = REPO + '/releases/latest'

  function byId(id) { return document.getElementById(id) }

  function safeUrl(url) {
    return typeof url === 'string' && /^https:\/\//i.test(url) ? url : LATEST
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
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  /** 极简 Markdown 渲染：只处理标题 / 列表 / 代码块 / 行内强调，先转义再替换。 */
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
    }
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i]
      if (/^\s*```/.test(line)) {
        closeList()
        out.push(inCode ? '</code></pre>' : '<pre><code>')
        inCode = !inCode
        continue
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
    var downloadUrl = installer ? safeUrl(installer.browser_download_url) : safeUrl(data.html_url || LATEST)

    var heroVer = byId('hero-version')
    if (heroVer) heroVer.textContent = tag ? ('最新版本 ' + tag + (published ? ' · 发布于 ' + published : '') + ' · MIT 开源') : 'MIT 开源 · 免费使用'

    var dlVersion = byId('dl-version')
    if (dlVersion) dlVersion.textContent = tag ? '最新版本 ' + tag : '最新版本'

    var dlTitle = byId('dl-title')
    if (dlTitle) dlTitle.textContent = name

    var dlPrimary = byId('dl-primary')
    if (dlPrimary) {
      dlPrimary.href = downloadUrl
      dlPrimary.textContent = installer ? ('下载 ' + installer.name) : '前往 GitHub Releases 下载'
    }

    var heroDownload = byId('hero-download')
    if (heroDownload) heroDownload.href = downloadUrl

    var files = byId('dl-files')
    if (files) {
      files.textContent = ''
      var visible = assets.filter(function (a) { return /\.(exe|yml|blockmap)$/i.test(a.name || '') }).slice(0, 6)
      if (visible.length === 0) {
        var hint = document.createElement('p')
        hint.className = 'files-hint'
        hint.textContent = '请前往 GitHub Releases 页面下载安装包。'
        files.appendChild(hint)
      } else {
        visible.forEach(function (asset) {
          var row = document.createElement('div')
          row.className = 'file-row'
          var link = document.createElement('a')
          link.href = safeUrl(asset.browser_download_url)
          link.target = '_blank'
          link.rel = 'noopener noreferrer'
          link.textContent = asset.name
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
      if (body) {
        changelog.innerHTML = renderMarkdown(body)
      } else {
        changelog.innerHTML = ''
        var p = document.createElement('p')
        p.className = 'files-hint'
        p.textContent = '该版本暂无发行说明，可在 GitHub Releases 查看完整记录。'
        changelog.appendChild(p)
      }
    }
  }

  function applyFallback() {
    var heroVer = byId('hero-version')
    if (heroVer) heroVer.textContent = 'Windows 10 22H2+ · MIT 开源 · 免费使用'
    var dlVersion = byId('dl-version')
    if (dlVersion) dlVersion.textContent = '前往 Releases 获取最新版'
    var files = byId('dl-files')
    if (files) {
      files.innerHTML = ''
      var row = document.createElement('div')
      row.className = 'file-row'
      var link = document.createElement('a')
      link.href = RELEASES
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.textContent = '在 GitHub Releases 查看全部安装包'
      row.appendChild(link)
      files.appendChild(row)
    }
    var changelog = byId('changelog-body')
    if (changelog) {
      changelog.innerHTML = ''
      var p = document.createElement('p')
      p.className = 'files-hint'
      p.textContent = '暂时无法加载发行说明，请前往 GitHub Releases 查看。'
      changelog.appendChild(p)
    }
  }

  var controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  var timer = controller ? setTimeout(function () { controller.abort() }, 6000) : null
  fetch(API, {
    headers: { 'Accept': 'application/vnd.github+json' },
    signal: controller ? controller.signal : undefined,
  })
    .then(function (res) {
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
      applyFallback()
    })
})()
