/*
 * 小智聊天记录导出 · Chrome 扩展（Manifest V3）
 * 作者：bingohuang
 * 仓库：https://github.com/bingohuang/xiaozhi-export-extension
 * 协议：MIT，详见仓库根目录的 LICENSE
 */

(function () {
  'use strict';

  var els = {
    notice: document.getElementById('notice'),
    noticeText: document.getElementById('noticeText'),
    openConsole: document.getElementById('openConsole'),
    openConsoleTop: document.getElementById('openConsoleTop'),
    retry: document.getElementById('retry'),
    agentsPanel: document.getElementById('agentsPanel'),
    agentList: document.getElementById('agentList'),
    selectAll: document.getElementById('selectAll'),
    summary: document.getElementById('summary'),
    includeTools: document.getElementById('includeTools'),
    mergeOption: document.getElementById('mergeOption'),
    mergeExport: document.getElementById('mergeExport'),
    exportHint: document.getElementById('exportHint'),
    exportSelected: document.getElementById('exportSelected'),
    exportAll: document.getElementById('exportAll'),
    progressPanel: document.getElementById('progressPanel'),
    progressTitle: document.getElementById('progressTitle'),
    progressDetail: document.getElementById('progressDetail'),
    meterFill: document.getElementById('meterFill'),
    cancel: document.getElementById('cancel'),
    resultPanel: document.getElementById('resultPanel'),
    resultTitle: document.getElementById('resultTitle'),
    fileList: document.getElementById('fileList'),
    renameHint: document.getElementById('renameHint'),
    again: document.getElementById('again')
  };

  var agents = [];
  var pollTimer = null;
  /* 提示文字跟着鼠标停在哪个按钮上走：停在「导出全部」上就按全部智能体算，否则按勾选的算。 */
  var hintScope = 'selected';

  function send(msg) {
    return new Promise(function (resolve) {
      chrome.runtime.sendMessage(msg, function (response) {
        if (chrome.runtime.lastError) {
          resolve({ error: 'ERROR', message: chrome.runtime.lastError.message });
          return;
        }
        resolve(response || { error: 'ERROR', message: '后台没有响应' });
      });
    });
  }

  function show(panel) {
    [els.notice, els.agentsPanel, els.progressPanel, els.resultPanel].forEach(function (p) {
      p.hidden = (p !== panel);
    });
  }

  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  /* ---------- 智能体列表 ---------- */

  function renderAgents() {
    els.agentList.textContent = '';
    agents.forEach(function (agent) {
      var li = document.createElement('li');
      var label = document.createElement('label');

      var box = document.createElement('input');
      box.type = 'checkbox';
      box.value = String(agent.id);
      box.className = 'agent-check';
      box.addEventListener('change', syncSelectAll);

      var name = document.createElement('span');
      name.className = 'name';
      name.textContent = agent.name;

      var meta = document.createElement('span');
      meta.className = 'meta';
      var parts = [];
      if (agent.chatCount != null) parts.push(agent.chatCount + ' 个会话');
      if (agent.model) parts.push(agent.model);
      meta.textContent = parts.join(' · ');

      label.appendChild(box);
      label.appendChild(name);
      label.appendChild(meta);
      li.appendChild(label);
      els.agentList.appendChild(li);
    });
    /* 只有 1 个智能体时没有「合不合并」这回事，选项不出现。 */
    els.mergeOption.hidden = agents.length < 2;
    syncSelectAll();
  }

  function checks() {
    return Array.prototype.slice.call(document.querySelectorAll('.agent-check'));
  }

  function syncSelectAll() {
    var boxes = checks();
    var picked = boxes.filter(function (b) { return b.checked; }).length;
    els.selectAll.checked = boxes.length > 0 && picked === boxes.length;
    els.selectAll.indeterminate = picked > 0 && picked < boxes.length;
    els.exportSelected.disabled = picked === 0;
    els.summary.textContent = '共 ' + agents.length + ' 个智能体';
    renderHint();
  }

  function hintCount() {
    if (hintScope === 'all') return agents.length;
    return checks().filter(function (b) { return b.checked; }).length;
  }

  /* 提示只说当前这一下会导出几个文件：没选、选 1 个、合并多个、还是各导各的。 */
  function renderHint() {
    var count = hintCount();
    var suffix = '，文件名是智能体名加导出时间。';
    if (count <= 0) {
      els.exportHint.textContent = '请勾选智能体，导出为 Markdown 文件' + suffix;
      return;
    }
    if (count === 1) {
      els.exportHint.textContent = '导出 1 个智能体，导出为一个 Markdown 文件' + suffix;
      return;
    }
    els.exportHint.textContent = els.mergeExport.checked
      ? '导出 ' + count + ' 个智能体，合并导出为一个 Markdown 文件' + suffix
      : '导出 ' + count + ' 个智能体，每个智能体各导出一个 Markdown 文件，共 ' + count + ' 个。';
  }

  function selectedIds() {
    return checks().filter(function (b) { return b.checked; }).map(function (b) { return Number(b.value); });
  }

  async function loadAgents() {
    stopPolling();
    var res = await send({ type: 'GET_AGENTS' });
    if (!res || res.error) {
      if (res && (res.error === 'NO_TAB' || res.error === 'AUTH')) {
        els.noticeText.textContent = loginNotice({ state: res.error });
        startLoginPolling();
      } else {
        els.noticeText.textContent = (res && res.message) || '无法读取智能体列表';
      }
      show(els.notice);
      return;
    }
    agents = res.agents || [];
    if (!agents.length) {
      els.noticeText.textContent = '这个账号下还没有智能体。';
      show(els.notice);
      return;
    }
    renderAgents();
    show(els.agentsPanel);
  }

  /* ---------- 登录检测与自动跳转 ---------- */

  var LOGIN_POLL_MS = 2000;

  function loginNotice(res) {
    var state = res && res.state;
    if (state === 'NO_TAB') return '还没打开小智控制台，登录后才能拿到聊天记录。点「打开小智控制台」过去登录，登录完回来点「重新检测」。';
    if (state === 'AUTH') return '小智控制台还没登录，所以拿不到你的聊天记录。点「打开小智控制台」去登录，登录完回来点「重新检测」。';
    if (state === 'PENDING') return '控制台页面还在加载，稍等会自动重新检测；也可以点「重新检测」。';
    return (res && res.message) || '检测登录状态失败，请点「重新检测」重试。';
  }

  /* 弹窗开着时每两秒看一眼：登录好了就自动出列表，不用手动点。 */
  function startLoginPolling() {
    stopPolling();
    pollTimer = setInterval(async function () {
      var res = await send({ type: 'CHECK_LOGIN' });
      if (res && res.loggedIn) { stopPolling(); loadAgents(); }
    }, LOGIN_POLL_MS);
  }

  /* 点开图标就走这一条路：已登录直接出列表；没登录就停在提示上，等用户自己点按钮跳转。
     这里不能替用户跳：切走标签页会把弹窗顶掉，用户就来不及看提示、点按钮了。 */
  async function checkLoginThenLoad() {
    stopPolling();
    els.noticeText.textContent = '正在检测小智控制台的登录状态…';
    show(els.notice);

    var res = await send({ type: 'CHECK_LOGIN' });
    if (res && res.loggedIn) { await loadAgents(); return; }

    els.noticeText.textContent = loginNotice(res);
    startLoginPolling();
  }

  /* ---------- 导出与进度 ---------- */

  function startExport(ids) {
    if (!ids.length) return;
    send({
      type: 'START_EXPORT',
      agentIds: ids,
      options: { includeTools: els.includeTools.checked, merge: els.mergeExport.checked }
    }).then(function () {
      show(els.progressPanel);
      renderProgress({ status: 'running', done: 0, total: ids.length, agentName: '', chatIndex: 0, chatTotal: 0, messages: 0 });
      startPolling();
    });
  }

  function formatElapsed(startedAt) {
    if (!startedAt) return '';
    return Math.max(0, Math.round((Date.now() - startedAt) / 1000)) + ' 秒';
  }

  function renderProgress(state) {
    var writing = state.step === '写入文件' || state.step === '等待文件写入完成';
    els.progressTitle.textContent = writing
      ? (state.fileTotal > 1
        ? '正在写入第 ' + (state.fileIndex || 0) + ' / ' + state.fileTotal + ' 个文件…'
        : '正在写入文件…')
      : (state.agentName ? '正在导出：' + state.agentName : '正在准备导出…');
    var detail = '智能体 ' + (state.done || 0) + ' / ' + (state.total || 0);
    if (state.chatTotal) detail += ' · 会话 ' + state.chatIndex + ' / ' + state.chatTotal;
    if (state.messages) detail += ' · 已取 ' + state.messages + ' 条消息';
    if (state.fileTotal > 1) detail += ' · 文件 ' + (state.fileIndex || 0) + ' / ' + state.fileTotal;
    if (state.step) detail += ' · ' + state.step;
    var elapsed = formatElapsed(state.startedAt);
    if (elapsed) detail += ' · 已用 ' + elapsed;
    els.progressDetail.textContent = detail;

    var pct = 0;
    if (state.total) {
      var perAgent = state.chatTotal ? (state.chatIndex / state.chatTotal) : 0;
      pct = Math.round(((state.done + (state.status === 'running' ? perAgent : 0)) / state.total) * 100);
    }
    els.meterFill.style.width = Math.max(0, Math.min(100, pct)) + '%';
  }

  function statusLabel(status) {
    if (status === 'complete') return '已保存';
    if (status === 'interrupted') return '写入中断';
    return '仍在写入';
  }

  function renderResult(state) {
    if (state.status === 'error') {
      els.noticeText.textContent = '导出失败：' + (state.error || '未知错误');
      show(els.notice);
      return;
    }
    var saved = state.files.filter(function (f) { return f.status === 'complete'; }).length;
    if (state.status === 'cancelled') {
      els.resultTitle.textContent = state.files.length
        ? '已取消，已保存 ' + saved + ' 个文件'
        : '已取消，没有导出文件';
    } else {
      els.resultTitle.textContent = '导出完成，已保存 ' + saved + ' / ' + state.files.length + ' 个文件';
    }
    els.fileList.textContent = '';
    var renamed = false;
    state.files.forEach(function (file) {
      var li = document.createElement('li');
      var text = file.name + ' · ' + statusLabel(file.status);
      if (file.renamed) {
        renamed = true;
        text += '（浏览器实际存成：' + String(file.actualName).split(/[\\/]/).pop() + '）';
      }
      if (file.note) text += ' — ' + file.note;
      li.textContent = text;
      els.fileList.appendChild(li);
    });
    els.renameHint.hidden = !renamed;
    show(els.resultPanel);
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(async function () {
      var state = await send({ type: 'GET_STATE' });
      if (!state || state.error) return;
      if (state.status === 'running') {
        renderProgress(state);
        return;
      }
      stopPolling();
      if (state.status === 'idle') { loadAgents(); return; }
      renderResult(state);
    }, 500);
  }

  /* ---------- 事件绑定 ---------- */

  els.selectAll.addEventListener('change', function () {
    checks().forEach(function (b) { b.checked = els.selectAll.checked; });
    syncSelectAll();
  });
  els.exportSelected.addEventListener('click', function () { startExport(selectedIds()); });
  els.exportAll.addEventListener('click', function () {
    startExport(agents.map(function (a) { return a.id; }));
  });
  els.mergeExport.addEventListener('change', renderHint);

  /* 两个按钮导出的范围不一样，提示文字跟着换，免得说反。 */
  function watchScope(button, scope) {
    button.addEventListener('mouseenter', function () { hintScope = scope; renderHint(); });
    button.addEventListener('focus', function () { hintScope = scope; renderHint(); });
    button.addEventListener('mouseleave', function () { hintScope = 'selected'; renderHint(); });
    button.addEventListener('blur', function () { hintScope = 'selected'; renderHint(); });
  }
  watchScope(els.exportSelected, 'selected');
  watchScope(els.exportAll, 'all');
  els.cancel.addEventListener('click', function () { send({ type: 'CANCEL_EXPORT' }); });
  els.again.addEventListener('click', loadAgents);
  els.retry.addEventListener('click', checkLoginThenLoad);
  els.openConsole.addEventListener('click', function () { send({ type: 'OPEN_CONSOLE' }); });
  els.openConsoleTop.addEventListener('click', function () { send({ type: 'OPEN_CONSOLE' }); });

  /* 打开弹窗时如果后台还在跑，直接显示进度，不要打断。 */
  send({ type: 'GET_STATE' }).then(function (state) {
    if (state && state.status === 'running') {
      show(els.progressPanel);
      renderProgress(state);
      startPolling();
      return;
    }
    checkLoginThenLoad();
  });
})();
