/*
 * 小智聊天记录导出 · Chrome 扩展（Manifest V3）
 * 作者：bingohuang
 * 仓库：https://github.com/bingohuang/xiaozhi-export-extension
 * 协议：MIT，详见仓库根目录的 LICENSE
 */

/* 后台服务：取登录凭证、编排导出、落盘。弹窗只负责界面和轮询进度。 */
importScripts('api.js', 'markdown.js');

var CONSOLE_URL = 'https://xiaozhi.me/console/agents';
var REQUEST_GAP_MS = 120;
var REQUEST_TIMEOUT_MS = 20000;
var DOWNLOAD_START_TIMEOUT_MS = 20000;
var DOWNLOAD_SETTLE_MS = 30000;
var KEEPALIVE_MS = 20000;
var DATA_URL_LIMIT = 1500000;
var STATE_KEY = 'xzExportState';
var BADGE_TEXT = '!';
var BADGE_COLOR = '#e5484d';
var DEFAULT_TITLE = '小智聊天记录导出';
var LOGIN_TITLE = '还没登录小智控制台，登录后才能导出聊天记录';

var tokenCache = { token: null, tabId: null };
var cancelRequested = false;
var trackedDownloads = [];
var keepAliveTimer = null;
var state = newState();

function newState() {
  return {
    status: 'idle',       // idle | running | done | cancelled | error
    step: '',
    total: 0,
    done: 0,
    agentName: '',
    chatIndex: 0,
    chatTotal: 0,
    messages: 0,
    fileIndex: 0,         // 正在写第几个文件（不合并时大于 1）
    fileTotal: 0,
    files: [],            // [{ name, status, actualName }]
    error: null,
    startedAt: null,
    finishedAt: null
  };
}

/* ---------- 状态留存与保活 ---------- */

/* 后台是 Service Worker，闲置约 30 秒会被浏览器回收，内存里的进度会丢。
   所以进度写一份到会话存储，重启后能看出「上次导出被中断」，而不是假装空闲。 */
var stateReady = (async function () {
  try {
    var stored = await chrome.storage.session.get(STATE_KEY);
    var saved = stored && stored[STATE_KEY];
    if (saved && saved.status === 'running') {
      state = saved;
      state.status = 'error';
      state.error = '导出被浏览器中断了，请重新点一次导出';
      state.finishedAt = Date.now();
    }
  } catch (err) { /* 读不到就按空闲处理 */ }
})();

function persist() {
  try {
    var payload = {};
    payload[STATE_KEY] = state;
    chrome.storage.session.set(payload).catch(function () {});
  } catch (err) { /* 存不上不影响导出 */ }
}

/* 导出期间定期调一个扩展 API，让后台不被回收。 */
function startKeepAlive() {
  stopKeepAlive();
  keepAliveTimer = setInterval(function () {
    try { chrome.runtime.getPlatformInfo().catch(function () {}); } catch (err) { /* 忽略 */ }
  }, KEEPALIVE_MS);
}

function stopKeepAlive() {
  if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
}

function byCreatedAtAsc(a, b) {
  var ta = new Date(a && a.created_at ? a.created_at : 0).getTime();
  var tb = new Date(b && b.created_at ? b.created_at : 0).getTime();
  return ta - tb;
}

/* ---------- 登录凭证 ---------- */

/* 优先用已打开的控制台页面；任何 xiaozhi.me 页面都带同一份登录凭证。 */
async function findConsoleTab() {
  var tabs = await chrome.tabs.query({ url: ['https://xiaozhi.me/*'] });
  if (!tabs || !tabs.length) return null;
  var consoleTabs = tabs.filter(function (t) { return /\/console(\/|$)/.test(t.url || ''); });
  return consoleTabs[0] || tabs[0];
}

function readPageToken() {
  try { return localStorage.getItem('token'); } catch (err) { return null; }
}

/* 探测登录状态，不抛错：弹窗要区分「没开页面 / 没登录 / 页面还没加载好」。 */
async function probeLogin() {
  var tab = await findConsoleTab();
  if (!tab) {
    return { state: 'NO_TAB', loggedIn: false, tabId: null, url: null, message: '还没有打开小智控制台页面' };
  }

  var results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: readPageToken
    });
  } catch (err) {
    return {
      state: 'PENDING',
      loggedIn: false,
      tabId: tab.id,
      url: tab.url || null,
      message: '读取登录状态失败：' + (err && err.message ? err.message : String(err))
    };
  }

  var token = results && results[0] ? results[0].result : null;
  if (!token) {
    return { state: 'AUTH', loggedIn: false, tabId: tab.id, url: tab.url || null, message: '小智控制台还没登录' };
  }

  tokenCache = { token: token, tabId: tab.id };
  return { state: 'OK', loggedIn: true, tabId: tab.id, url: tab.url || null, message: '' };
}

/* 凭证只在页面里读，不写进任何存储；扩展内部用完即弃。 */
async function readToken() {
  var probe = await probeLogin();
  if (probe.loggedIn) return tokenCache.token;

  var message = probe.message;
  if (probe.state === 'NO_TAB') message = '未找到小智控制台页面，请先打开 ' + CONSOLE_URL + ' 并登录';
  if (probe.state === 'AUTH') message = '小智控制台未登录，请先在页面上登录后重试';

  var err = new Error(message);
  err.code = probe.state === 'PENDING' ? 'SCRIPT' : probe.state;
  throw err;
}

/* ---------- 登录徽标与自动跳转 ---------- */

/* 图标上挂一个红色「!」：弹窗被跳转顶掉之后提醒还在，登录成功就自动消掉。 */
var badgeChain = Promise.resolve();

function refreshBadge() {
  badgeChain = badgeChain.then(async function () {
    var probe;
    try { probe = await probeLogin(); } catch (err) { return null; }
    try {
      if (probe.loggedIn) {
        await chrome.action.setBadgeText({ text: '' });
        await chrome.action.setTitle({ title: DEFAULT_TITLE });
      } else {
        await chrome.action.setBadgeText({ text: BADGE_TEXT });
        await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
        await chrome.action.setTitle({ title: LOGIN_TITLE });
      }
    } catch (err) { /* 徽标设不上不影响导出 */ }
    return probe;
  }).catch(function () { return null; });
  return badgeChain;
}

/* 跳到控制台：已有页面就切过去并置前，没有就新开一个。 */
async function ensureConsoleTab() {
  var tab = await findConsoleTab();
  if (tab) {
    try { await chrome.tabs.update(tab.id, { active: true }); } catch (err) { /* 标签页可能刚被关掉 */ }
    if (tab.windowId != null) {
      try { await chrome.windows.update(tab.windowId, { focused: true }); } catch (err) { /* 同上 */ }
    }
    return { tabId: tab.id, created: false };
  }
  var created = await chrome.tabs.create({ url: CONSOLE_URL, active: true });
  return { tabId: created.id, created: true };
}

/* 控制台页面加载完就重新看一眼登录状态：登录成功后徽标自动消失，下次点开图标直接出列表。 */
chrome.tabs.onUpdated.addListener(function (tabId, changeInfo, tab) {
  if (!changeInfo || changeInfo.status !== 'complete') return;
  var url = (tab && tab.url) || changeInfo.url || '';
  if (url.indexOf('https://xiaozhi.me/') !== 0) return;
  refreshBadge();
});

async function ensureToken(force) {
  if (!force && tokenCache.token) return tokenCache.token;
  return readToken();
}

function cancelledError() {
  var cancelled = new Error('已取消导出');
  cancelled.code = 'CANCELLED';
  return cancelled;
}

function makeContext(token) {
  return {
    token: token,
    timeoutMs: REQUEST_TIMEOUT_MS,
    fetchImpl: fetch.bind(self),
    beforeRequest: async function () {
      if (cancelRequested) throw cancelledError();
      await XzApi.sleep(REQUEST_GAP_MS);
    }
  };
}

async function handleGetAgents() {
  var tab = await findConsoleTab();
  if (!tab) {
    return {
      error: 'NO_TAB',
      message: '未找到小智控制台页面，请先打开 ' + CONSOLE_URL + ' 并登录'
    };
  }

  var token = await ensureToken(true);
  var ctx = makeContext(token);
  var agents = await XzApi.listAgents(ctx);

  var counts = await Promise.all(agents.map(function (agent) {
    return XzApi.countChats(agent.id, ctx).catch(function () { return null; });
  }));

  return {
    agents: agents.map(function (agent, i) {
      return {
        id: agent.id,
        name: agent.agent_name || ('智能体 ' + agent.id),
        model: agent.llm_model || '',
        voice: agent.tts_voice || '',
        deviceCount: agent.deviceCount != null ? agent.deviceCount : null,
        chatCount: counts[i]
      };
    })
  };
}

/* ---------- 下载 ---------- */

/* MV3 的后台是 Service Worker，没有 URL.createObjectURL（Chromium issue 1224027）。
   离屏页面有 DOM，可以在里面生成 blob URL；但离屏页面只支持 runtime API，
   所以下载仍由后台发起。离屏页面不可用时退回 data URL，并核对实际落盘的文件名。 */

var offscreenReady = false;

/* ---------- 文件名兜底 ---------- */

/* Chrome 对离屏页面生成的 blob 下载有时不采用 download() 里传的 filename，文件会落成 <UUID>.md。
   onDeterminingFilename 是下载真正定名前的最后一道关口：这里按下载地址认领自己发起的下载，
   把文件名定死。别人的下载一律不碰。 */
var pendingNames = new Map();

chrome.downloads.onDeterminingFilename.addListener(function (item, suggest) {
  if (!item) return;
  var want = pendingNames.get(item.url) || (item.finalUrl ? pendingNames.get(item.finalUrl) : null);
  if (!want) return;
  suggest({ filename: want, conflictAction: 'uniquify' });
});

function withTimeout(promise, ms, message) {
  return new Promise(function (resolve, reject) {
    var timer = setTimeout(function () { reject(new Error(message)); }, ms);
    promise.then(
      function (value) { clearTimeout(timer); resolve(value); },
      function (err) { clearTimeout(timer); reject(err); }
    );
  });
}

function sendToOffscreen(msg) {
  return new Promise(function (resolve, reject) {
    chrome.runtime.sendMessage(Object.assign({ target: 'offscreen' }, msg), function (res) {
      if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return; }
      resolve(res);
    });
  });
}

async function hasOffscreenDocument() {
  if (!chrome.runtime.getContexts) return false;
  var contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL('offscreen.html')]
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (offscreenReady) return;
  if (!(await hasOffscreenDocument())) {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: '把导出的 Markdown 文本生成可下载的文件地址'
    });
  }
  for (var i = 0; i < 20; i++) {
    try {
      var res = await sendToOffscreen({ type: 'PING' });
      if (res && res.ok) { offscreenReady = true; return; }
    } catch (err) { /* 页面脚本可能还没注册好监听，稍后再试 */ }
    await XzApi.sleep(150);
  }
  throw new Error('离屏页面没有就绪');
}

/* 还没写完的文件依赖离屏页面里的 blob 地址，关掉页面会让文件被截断，所以先留着不关。 */
async function closeOffscreenIfIdle() {
  var busy = trackedDownloads.some(function (d) { return d.status === 'downloading'; });
  if (busy) return;
  await closeOffscreen();
}

async function closeOffscreen() {
  if (!offscreenReady) return;
  offscreenReady = false;
  try { await sendToOffscreen({ type: 'CLEAR' }); } catch (err) { /* 页面可能已经关了 */ }
  try { await chrome.offscreen.closeDocument(); } catch (err) { /* 同上 */ }
}

function baseName(path) {
  return String(path == null ? '' : path).split(/[\\/]/).pop();
}

/* Chrome 允许同名文件自动加 (1)，那仍算用上了指定的名字；其余情况都算被改写。 */
function isRenamed(requested, actual) {
  if (!actual) return false;
  var want = baseName(requested).replace(/\.md$/i, '');
  var got = baseName(actual).replace(/\.md$/i, '');
  return got.indexOf(want) !== 0;
}

async function startDownload(filename, text) {
  var entry;
  var firstError = null;
  try {
    await ensureOffscreen();
    var made = await withTimeout(
      sendToOffscreen({ type: 'MAKE_BLOB_URL', text: text }),
      DOWNLOAD_START_TIMEOUT_MS,
      '生成文件地址超时'
    );
    if (!made || !made.ok || !made.url) {
      throw new Error((made && made.message) || '离屏页面没有返回文件地址');
    }
    pendingNames.set(made.url, filename);
    var blobId = await withTimeout(
      chrome.downloads.download({ url: made.url, filename: filename, saveAs: false, conflictAction: 'uniquify' }),
      DOWNLOAD_START_TIMEOUT_MS,
      '下载启动超时'
    );
    entry = { id: blobId, url: made.url, name: filename, via: 'blob', status: 'downloading', actualName: null, note: '' };
  } catch (err) {
    firstError = err && err.message ? err.message : String(err);
    if (text.length > DATA_URL_LIMIT) {
      throw new Error('文件过大，备用方式写不出来：' + firstError);
    }
    var dataUrl = 'data:text/markdown;charset=utf-8,' + encodeURIComponent(text);
    pendingNames.set(dataUrl, filename);
    var fallbackId;
    try {
      fallbackId = await withTimeout(
        chrome.downloads.download({ url: dataUrl, filename: filename, saveAs: false, conflictAction: 'uniquify' }),
        DOWNLOAD_START_TIMEOUT_MS,
        '下载启动超时（备用方式）'
      );
    } catch (err2) {
      throw new Error('下载启动失败：' + (err2 && err2.message ? err2.message : String(err2)) +
        '（首选方式失败原因：' + firstError + '）');
    }
    entry = {
      id: fallbackId,
      url: dataUrl,
      name: filename,
      via: 'data-url',
      status: 'downloading',
      actualName: null,
      note: '首选方式失败，改用备用方式：' + firstError
    };
  }

  trackedDownloads.push(entry);
  state.files.push({ name: entry.name, status: 'downloading', actualName: null, note: entry.note, renamed: false });
  return entry;
}

/* 用轮询查询下载结果，不依赖 onChanged 事件：
   小文件可能在登记之前就已经完成，事件会漏；轮询不会，也不会让后台空等。 */
async function settleDownloads(maxWaitMs) {
  var deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    var pending = trackedDownloads.filter(function (d) { return d.status === 'downloading'; });
    if (!pending.length) break;
    await Promise.all(pending.map(async function (d) {
      try {
        var items = await chrome.downloads.search({ id: d.id });
        var item = items && items[0];
        if (!item) return;
        if (item.state === 'complete' || item.state === 'interrupted') d.status = item.state;
        if (item.filename) d.actualName = item.filename;
      } catch (err) { /* 查不到就下一轮再试 */ }
    }));
    if (!trackedDownloads.some(function (d) { return d.status === 'downloading'; })) break;
    await XzApi.sleep(300);
  }
  trackedDownloads.forEach(function (d) {
    if (d.url) pendingNames.delete(d.url);
    state.files.forEach(function (f) {
      if (f.name === d.name) {
        f.status = d.status;
        f.actualName = d.actualName;
        f.renamed = isRenamed(d.name, d.actualName);
      }
    });
  });
  persist();
}

/* ---------- 导出编排 ---------- */

async function runExport(agentIds, options) {
  options = options || {};
  var includeTools = options.includeTools !== false;
  var merge = options.merge !== false;   /* 默认合并：多个智能体写进同一个文件 */

  pendingNames.clear();
  state = newState();
  state.status = 'running';
  state.startedAt = Date.now();
  cancelRequested = false;
  trackedDownloads = [];
  persist();
  startKeepAlive();

  try {
    state.step = '读取智能体';
    var token = await ensureToken(true);
    var ctx = makeContext(token);
    var agents = await XzApi.listAgents(ctx);
    var selected = agents.filter(function (agent) { return agentIds.indexOf(agent.id) !== -1; });
    if (!selected.length) throw new Error('没有可导出的智能体');

    state.total = selected.length;
    var items = [];

    for (var i = 0; i < selected.length; i++) {
      var agent = selected[i];
      state.agentName = agent.agent_name || String(agent.id);
      state.step = '读取会话';
      persist();

      var chats = await XzApi.listChats(agent.id, ctx);
      chats.sort(byCreatedAtAsc);
      state.chatTotal = chats.length;
      state.chatIndex = 0;

      var sessions = [];
      for (var j = 0; j < chats.length; j++) {
        state.chatIndex = j + 1;
        state.step = '读取消息';
        persist();
        var messages = await XzApi.listMessages(chats[j].id, ctx, { includeTools: includeTools });
        messages.sort(byCreatedAtAsc);
        state.messages += messages.length;
        sessions.push({ chat: chats[j], messages: messages });
      }

      items.push({ agent: agent, sessions: sessions });
      state.done = i + 1;
      persist();
    }

    /* 默认无论选了几个都只写一个文件：单个智能体就是它自己，多个则合并。
       关掉「合并导出」之后，一个智能体一个文件。 */
    state.agentName = '';
    state.chatIndex = 0;
    state.chatTotal = 0;
    state.step = '写入文件';
    persist();

    var exportedAt = new Date().toISOString();
    var now = new Date();
    var jobs;
    if (merge || items.length <= 1) {
      jobs = [{
        name: XzMarkdown.buildExportFileName(selected, now),
        text: XzMarkdown.buildExportMarkdown(items, { includeTools: includeTools, exportedAt: exportedAt })
      }];
    } else {
      jobs = items.map(function (item) {
        return {
          name: XzMarkdown.buildExportFileName([item.agent], now),
          text: XzMarkdown.buildAgentMarkdown(item.agent, item.sessions, { includeTools: includeTools, exportedAt: exportedAt })
        };
      });
    }

    state.fileTotal = jobs.length;
    for (var k = 0; k < jobs.length; k++) {
      if (cancelRequested) throw cancelledError();   /* 还没开始写的文件就不写了 */
      state.fileIndex = k + 1;
      persist();
      await startDownload(jobs[k].name, jobs[k].text);
    }

    state.step = '等待文件写入完成';
    persist();
    await settleDownloads(DOWNLOAD_SETTLE_MS);
    await closeOffscreenIfIdle();

    state.status = 'done';
    state.step = '';
    state.finishedAt = Date.now();
    persist();
  } catch (err) {
    state.status = (err && err.code === 'CANCELLED') ? 'cancelled' : 'error';
    state.error = err && err.message ? err.message : String(err);
    state.step = '';
    state.finishedAt = Date.now();
    persist();
    try { await settleDownloads(3000); } catch (e) { /* 保留原始错误 */ }
  } finally {
    stopKeepAlive();
  }
}

/* ---------- 消息入口 ---------- */

async function handleMessage(msg) {
  await stateReady;
  switch (msg && msg.type) {
    case 'GET_STATE':
      return state;
    case 'GET_AGENTS':
      return handleGetAgents();
    case 'START_EXPORT':
      if (state.status === 'running') return { error: 'BUSY', message: '正在导出，请稍候' };
      runExport(msg.agentIds || [], msg.options || {});
      return { ok: true };
    case 'CANCEL_EXPORT':
      cancelRequested = true;
      return { ok: true };
    case 'CHECK_LOGIN': {
      var checked = await refreshBadge();
      return checked || { state: 'ERROR', loggedIn: false, message: '检测登录状态失败' };
    }
    case 'OPEN_CONSOLE': {
      var jumped = await ensureConsoleTab();
      return { ok: true, tabId: jumped.tabId, created: jumped.created };
    }
    default:
      return { error: 'UNKNOWN', message: '未知指令' };
  }
}

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (msg && msg.target === 'offscreen') return false;
  handleMessage(msg).then(
    function (result) { sendResponse(result); },
    function (err) { sendResponse({ error: (err && err.code) || 'ERROR', message: (err && err.message) || String(err) }); }
  );
  return true;
});
