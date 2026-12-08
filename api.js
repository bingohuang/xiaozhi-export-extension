/*
 * 小智聊天记录导出 · Chrome 扩展（Manifest V3）
 * 作者：bingohuang
 * 仓库：https://github.com/bingohuang/xiaozhi-export-extension
 * 协议：MIT，详见仓库根目录的 LICENSE
 */

/* 小智控制台接口层：只依赖 fetch，不依赖 chrome API，便于在页面或 Node 里复测。 */
(function (root) {
  'use strict';

  var BASE = 'https://xiaozhi.me';
  var PAGE_SIZE = 100;

  function ApiError(message, status) {
    var e = new Error(message);
    e.name = 'ApiError';
    e.status = status || 0;
    return e;
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function buildQuery(params) {
    return Object.keys(params)
      .filter(function (k) { return params[k] !== undefined && params[k] !== null; })
      .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); })
      .join('&');
  }

  /* 单次 GET：带鉴权头和超时。
     401/403 直接判定登录失效；超时、网络错误、5xx 会重试，重试用尽才报错。
     没有超时的话，一个挂住的连接会让整个导出永远停在原地。 */
  async function apiGet(path, ctx) {
    ctx = ctx || {};
    var token = ctx.token;
    var fetchImpl = ctx.fetchImpl || fetch;
    var retries = ctx.retries === undefined ? 2 : ctx.retries;
    var timeoutMs = ctx.timeoutMs === undefined ? 20000 : ctx.timeoutMs;

    for (var attempt = 0; attempt <= retries; attempt++) {
      if (ctx.beforeRequest) await ctx.beforeRequest();

      var controller = (typeof AbortController === 'function') ? new AbortController() : null;
      var timedOut = false;
      var timer = controller ? setTimeout(function () {
        timedOut = true;
        controller.abort();
      }, timeoutMs) : null;

      var res = null;
      var body = null;
      var failure = null;
      try {
        res = await fetchImpl(BASE + path, {
          method: 'GET',
          headers: token ? { Authorization: 'Bearer ' + token } : {},
          credentials: 'omit',
          signal: controller ? controller.signal : undefined
        });
        try { body = await res.json(); } catch (err) { body = null; }
      } catch (err) {
        failure = '网络请求失败：' + (err && err.message ? err.message : String(err));
      } finally {
        if (timer) clearTimeout(timer);
      }

      if (timedOut) failure = '接口请求超时';
      if (failure) {
        if (attempt < retries) { await sleep(400 * (attempt + 1)); continue; }
        throw ApiError(failure, 0);
      }

      if (res.status === 401 || res.status === 403) {
        throw ApiError('登录状态已失效，请重新登录小智控制台', res.status);
      }
      if (res.status >= 500 && attempt < retries) {
        await sleep(400 * (attempt + 1));
        continue;
      }
      if (!res.ok || !body || body.success === false) {
        throw ApiError((body && body.message) ? body.message : ('接口返回异常（HTTP ' + res.status + '）'), res.status);
      }
      return body;
    }
    throw ApiError('接口请求失败', 0);
  }

  function pickList(data) {
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.list)) return data.list;
    if (data && Array.isArray(data.items)) return data.items;
    return [];
  }

  /* 智能体列表：分页字段是 current / pageSize / hasMore / total。 */
  async function listAgents(ctx) {
    var all = [];
    var page = 1;
    for (var guard = 0; guard < 200; guard++) {
      var body = await apiGet('/api/agents?' + buildQuery({ page: page, pageSize: PAGE_SIZE, summary: 'true' }), ctx);
      var list = pickList(body.data);
      all = all.concat(list);
      var p = body.pagination || {};
      var hasMore = (p.hasMore === true) ||
        (p.hasMore === undefined && p.total != null && all.length < p.total);
      if (!hasMore || list.length === 0) break;
      page++;
    }
    return all;
  }

  /* 会话列表：分页字段是 total / page / totalPages / limit。 */
  async function listChats(agentId, ctx) {
    var all = [];
    var page = 1;
    for (var guard = 0; guard < 1000; guard++) {
      var body = await apiGet('/api/chats/list?' + buildQuery({ agentId: agentId, page: page, pageSize: PAGE_SIZE }), ctx);
      var data = body.data || {};
      var list = pickList(data);
      all = all.concat(list);
      var p = data.pagination || {};
      var totalPages = p.totalPages != null ? p.totalPages
        : (p.total != null ? Math.ceil(p.total / PAGE_SIZE) : 1);
      if (page >= totalPages || list.length === 0) break;
      page++;
    }
    return all;
  }

  /* 只取第一页，用分页信息算会话总数，避免为了计数把全部会话拉一遍。 */
  async function countChats(agentId, ctx) {
    var body = await apiGet('/api/chats/list?' + buildQuery({ agentId: agentId, page: 1, pageSize: PAGE_SIZE }), ctx);
    var data = body.data || {};
    var p = data.pagination || {};
    if (p.total != null) return p.total;
    return pickList(data).length;
  }

  /* 单个会话的消息：order=asc 按时间正序，includeTools 决定是否带工具调用。 */
  async function listMessages(chatId, ctx, options) {
    options = options || {};
    var all = [];
    var page = 1;
    for (var guard = 0; guard < 1000; guard++) {
      var body = await apiGet('/api/chats/messages?' + buildQuery({
        chatId: chatId,
        page: page,
        pageSize: PAGE_SIZE,
        includeTools: options.includeTools === false ? 0 : 1,
        order: 'asc'
      }), ctx);
      var data = body.data || {};
      var list = pickList(data);
      all = all.concat(list);
      var p = data.pagination || {};
      var totalPages = p.totalPages != null ? p.totalPages
        : (p.total != null ? Math.ceil(p.total / PAGE_SIZE) : 1);
      if (page >= totalPages || list.length === 0) break;
      page++;
    }
    return all;
  }

  root.XzApi = {
    BASE: BASE,
    PAGE_SIZE: PAGE_SIZE,
    ApiError: ApiError,
    sleep: sleep,
    apiGet: apiGet,
    listAgents: listAgents,
    listChats: listChats,
    countChats: countChats,
    listMessages: listMessages
  };
})(typeof self !== 'undefined' ? self : globalThis);
