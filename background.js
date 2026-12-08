/* 后台服务：取登录凭证、编排导出、落盘。弹窗只负责界面和轮询进度。 */
importScripts('api.js', 'markdown.js');

var CONSOLE_URL = 'https://xiaozhi.me/console/agents';
var EXPORT_DIR = '小智聊天记录';
var REQUEST_GAP_MS = 120;

var tokenCache = { token: null, tabId: null };
var cancelRequested = false;
var state = newState();

function newState() {
  return {
    status: 'idle',       // idle | running | done | cancelled | error
    total: 0,
    done: 0,
    agentName: '',
    chatIndex: 0,
    chatTotal: 0,
    messages: 0,
    files: [],
    error: null,
    startedAt: null,
    finishedAt: null
  };
}

function byCreatedAtAsc(a, b) {
  var ta = new Date(a && a.created_at ? a.created_at : 0).getTime();
  var tb = new Date(b && b.created_at ? b.created_at : 0).getTime();
  return ta - tb;
}

/* 优先用已打开的控制台页面；任何 xiaozhi.me 页面都带同一份登录凭证。 */
async function findConsoleTab() {
  var tabs = await chrome.tabs.query({ url: ['https://xiaozhi.me/*'] });
  if (!tabs || !tabs.length) return null;
  var consoleTabs = tabs.filter(function (t) { return /\/console(\/|$)/.test(t.url || ''); });
  return consoleTabs[0] || tabs[0];
}

/* 凭证只在页面里读，不写进任何存储；扩展内部用完即弃。 */
async function readToken() {
  var tab = await findConsoleTab();
  if (!tab) {
    var missing = new Error('未找到小智控制台页面，请先打开 ' + CONSOLE_URL + ' 并登录');
    missing.code = 'NO_TAB';
    throw missing;
  }

  var results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: function () {
        try { return localStorage.getItem('token'); } catch (err) { return null; }
      }
    });
  } catch (err) {
    var failed = new Error('读取登录状态失败：' + (err && err.message ? err.message : String(err)));
    failed.code = 'SCRIPT';
    throw failed;
  }

  var token = results && results[0] ? results[0].result : null;
  if (!token) {
    var auth = new Error('小智控制台未登录，请先在页面上登录后重试');
    auth.code = 'AUTH';
    throw auth;
  }
  tokenCache = { token: token, tabId: tab.id };
  return token;
}

async function ensureToken(force) {
  if (!force && tokenCache.token) return tokenCache.token;
  return readToken();
}

function makeContext(token) {
  return {
    token: token,
    fetchImpl: fetch.bind(self),
    beforeRequest: async function () {
      if (cancelRequested) {
        var cancelled = new Error('已取消导出');
        cancelled.code = 'CANCELLED';
        throw cancelled;
      }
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

/* ---------- 下载：blob URL 优先，失败再退回 data URL ---------- */

var pendingDownloads = {};

chrome.downloads.onChanged.addListener(function (delta) {
  var pending = pendingDownloads[delta.id];
  if (!pending || !delta.state) return;
  if (delta.state.current === 'complete') pending.resolve();
  else if (delta.state.current === 'interrupted') pending.reject(new Error('文件写入被中断'));
});

function waitForDownload(downloadId, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var timer = setTimeout(function () {
      delete pendingDownloads[downloadId];
      resolve();
    }, timeoutMs);
    pendingDownloads[downloadId] = {
      resolve: function () { clearTimeout(timer); delete pendingDownloads[downloadId]; resolve(); },
      reject: function (err) { clearTimeout(timer); delete pendingDownloads[downloadId]; reject(err); }
    };
  });
}

async function downloadFile(filename, text) {
  var blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  var url = URL.createObjectURL(blob);
  try {
    var downloadId = await chrome.downloads.download({
      url: url,
      filename: filename,
      saveAs: false,
      conflictAction: 'uniquify'
    });
    await waitForDownload(downloadId, 30000);
    return;
  } catch (err) {
    var dataUrl = 'data:text/markdown;charset=utf-8,' + encodeURIComponent(text);
    await chrome.downloads.download({
      url: dataUrl,
      filename: filename,
      saveAs: false,
      conflictAction: 'uniquify'
    });
  } finally {
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }
}

/* ---------- 导出编排 ---------- */

async function runExport(agentIds, options) {
  options = options || {};
  var includeTools = options.includeTools !== false;

  state = newState();
  state.status = 'running';
  state.startedAt = Date.now();
  cancelRequested = false;

  try {
    var token = await ensureToken(true);
    var ctx = makeContext(token);
    var agents = await XzApi.listAgents(ctx);
    var selected = agents.filter(function (agent) { return agentIds.indexOf(agent.id) !== -1; });
    if (!selected.length) throw new Error('没有可导出的智能体');

    state.total = selected.length;

    for (var i = 0; i < selected.length; i++) {
      var agent = selected[i];
      state.agentName = agent.agent_name || String(agent.id);

      var chats = await XzApi.listChats(agent.id, ctx);
      chats.sort(byCreatedAtAsc);
      state.chatTotal = chats.length;
      state.chatIndex = 0;

      var sessions = [];
      for (var j = 0; j < chats.length; j++) {
        state.chatIndex = j + 1;
        var messages = await XzApi.listMessages(chats[j].id, ctx, { includeTools: includeTools });
        messages.sort(byCreatedAtAsc);
        state.messages += messages.length;
        sessions.push({ chat: chats[j], messages: messages });
      }

      var markdown = XzMarkdown.buildAgentMarkdown(agent, sessions, {
        includeTools: includeTools,
        exportedAt: new Date().toISOString()
      });
      var filename = EXPORT_DIR + '/' + XzMarkdown.safeFileName(agent.agent_name) + '-' +
        XzMarkdown.formatFileStamp(new Date()) + '.md';

      await downloadFile(filename, markdown);
      state.files.push(filename);
      state.done = i + 1;
    }

    state.status = 'done';
    state.finishedAt = Date.now();
  } catch (err) {
    state.status = (err && err.code === 'CANCELLED') ? 'cancelled' : 'error';
    state.error = err && err.message ? err.message : String(err);
    state.finishedAt = Date.now();
  }
}

/* ---------- 消息入口 ---------- */

async function handleMessage(msg) {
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
    case 'OPEN_CONSOLE':
      await chrome.tabs.create({ url: CONSOLE_URL });
      return { ok: true };
    default:
      return { error: 'UNKNOWN', message: '未知指令' };
  }
}

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  handleMessage(msg).then(
    function (result) { sendResponse(result); },
    function (err) { sendResponse({ error: (err && err.code) || 'ERROR', message: (err && err.message) || String(err) }); }
  );
  return true;
});
