/*
 * 小智聊天记录导出 · Chrome 扩展（Manifest V3）
 * 作者：bingohuang
 * 仓库：https://github.com/bingohuang/xiaozhi-export-extension
 * 协议：MIT，详见仓库根目录的 LICENSE
 */

/* 单元测试：node tests/test.js
   覆盖接口分页、鉴权失败、重试，以及 Markdown 渲染规则。 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.join(__dirname, '..');
const sandbox = { setTimeout, clearTimeout, console, AbortController };
sandbox.self = sandbox;
vm.createContext(sandbox);
for (const file of ['api.js', 'markdown.js']) {
  vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), sandbox, { filename: file });
}
const { XzApi, XzMarkdown } = sandbox;

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const res = await handler(new URL(url), init, calls.length);
    return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.body };
  };
  fn.calls = calls;
  return fn;
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('智能体列表按 hasMore 翻页，并带上鉴权头', async () => {
  const fetchImpl = fakeFetch((url, init) => {
    const page = Number(url.searchParams.get('page'));
    assert.equal(url.searchParams.get('pageSize'), '100');
    assert.equal(init.headers.Authorization, 'Bearer T');
    return {
      status: 200,
      body: { success: true, data: [{ id: page, agent_name: 'a' + page }], pagination: { total: 150, current: page, pageSize: 100, hasMore: page < 2 } }
    };
  });
  const agents = await XzApi.listAgents({ token: 'T', fetchImpl });
  assert.strictEqual(agents.map(a => a.id).join(','), '1,2');
  assert.equal(fetchImpl.calls.length, 2);
});

test('会话列表按 totalPages 翻页', async () => {
  const fetchImpl = fakeFetch((url) => {
    const page = Number(url.searchParams.get('page'));
    assert.equal(url.searchParams.get('agentId'), '42');
    return {
      status: 200,
      body: { success: true, data: { list: [{ id: page }], pagination: { total: 250, page, totalPages: 3, limit: 100 } } }
    };
  });
  const chats = await XzApi.listChats(42, { token: 'T', fetchImpl });
  assert.equal(chats.length, 3);
  assert.equal(fetchImpl.calls.length, 3);
});

test('消息列表默认带工具调用，可关闭', async () => {
  const fetchImpl = fakeFetch((url) => ({
    status: 200,
    body: { success: true, data: { list: [{ id: 1, role: 'user' }], pagination: { total: 1, page: 1, totalPages: 1 } } }
  }));
  await XzApi.listMessages(7, { token: 'T', fetchImpl });
  await XzApi.listMessages(7, { token: 'T', fetchImpl }, { includeTools: false });
  assert.equal(fetchImpl.calls[0].url.searchParams.get('includeTools'), '1');
  assert.equal(fetchImpl.calls[0].url.searchParams.get('order'), 'asc');
  assert.equal(fetchImpl.calls[1].url.searchParams.get('includeTools'), '0');
});

test('会话计数只请求一页', async () => {
  const fetchImpl = fakeFetch(() => ({
    status: 200,
    body: { success: true, data: { list: [{ id: 1 }], pagination: { total: 537, page: 1, totalPages: 6 } } }
  }));
  const count = await XzApi.countChats(42, { token: 'T', fetchImpl });
  assert.equal(count, 537);
  assert.equal(fetchImpl.calls.length, 1);
});

test('登录失效直接报错，不重试', async () => {
  const fetchImpl = fakeFetch(() => ({ status: 401, body: { success: false, message: 'unauthorized' } }));
  await assert.rejects(
    () => XzApi.apiGet('/api/agents', { token: 'T', fetchImpl }),
    (err) => err.status === 401 && /登录/.test(err.message)
  );
  assert.equal(fetchImpl.calls.length, 1);
});

test('挂住的请求会被超时中止并重试', async () => {
  const fetchImpl = fakeFetch((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')));
  }));
  await assert.rejects(
    () => XzApi.apiGet('/api/agents', { token: 'T', fetchImpl, retries: 1, timeoutMs: 30 }),
    (err) => /超时/.test(err.message)
  );
  assert.equal(fetchImpl.calls.length, 2);
});

test('5xx 会重试后成功', async () => {
  const fetchImpl = fakeFetch((url, init, n) => {
    if (n === 1) return { status: 503, body: { success: false, message: 'busy' } };
    return { status: 200, body: { success: true, data: [] } };
  });
  const body = await XzApi.apiGet('/api/agents', { token: 'T', fetchImpl, retries: 1 });
  assert.deepStrictEqual(body.data, []);
  assert.equal(fetchImpl.calls.length, 2);
});

const sampleAgent = { id: 2755917, agent_name: '大肥鱼', llm_model: 'deepseek', tts_voice: 'zh_male' };
const sampleSessions = [{
  chat: { id: 97773013, created_at: '2026-12-03T11:13:38.000Z', msg_count: 3, model: 'deepseek', token_count: 37721, duration: 67, chat_summary: { title: '用户询问杭州今日天气情况' } },
  messages: [
    { id: 1, role: 'user', content: '火的。', created_at: '2026-12-03T11:12:33.000Z', name: 'uncertain', url: 'https://example.com/a.wav' },
    { id: 2, role: 'assistant', content: '好嘞！', created_at: '2026-12-03T11:12:33.000Z', name: '小智' },
    { id: 3, role: 'tool', content: JSON.stringify([{ tool_call_id: 'c1', name: 'get_weather', arguments: { city: '杭州' }, result: { success: true } }]), created_at: '2026-12-03T11:13:30.000Z' }
  ]
}];

test('Markdown 包含标题、统计、说话人、语音链接和工具调用', () => {
  const md = XzMarkdown.buildAgentMarkdown(sampleAgent, sampleSessions, { includeTools: true, exportedAt: '2026-12-08T12:00:00.000Z' });
  assert.ok(md.startsWith('# 大肥鱼 · 聊天记录'));
  assert.ok(md.includes('- 智能体 ID：2755917'));
  assert.ok(md.includes('- 会话数：1'));
  assert.ok(md.includes('- 消息数：3'));
  assert.ok(md.includes('## 会话 1：用户询问杭州今日天气情况'));
  assert.ok(md.includes('**用户**'));
  assert.ok(md.includes('**小智**'));
  assert.ok(md.includes('🔊 [语音原声](https://example.com/a.wav)'));
  assert.ok(md.includes('🔧 工具调用 `get_weather`'));
  assert.ok(md.includes('"city": "杭州"'));
  assert.ok(md.includes('时长：1 分 7 秒'));
});

test('关闭工具调用后不输出工具块', () => {
  const md = XzMarkdown.buildAgentMarkdown(sampleAgent, sampleSessions, { includeTools: false });
  assert.ok(!md.includes('工具调用'));
  assert.ok(md.includes('**小智**'));
});

test('无会话、标题缺失、内容为空都能安全渲染', () => {
  const empty = XzMarkdown.buildAgentMarkdown({ agent_name: '空' }, [], {});
  assert.ok(empty.includes('该智能体暂无历史对话'));
  const noTitle = XzMarkdown.buildAgentMarkdown(sampleAgent, [{ chat: { id: 1, created_at: null }, messages: [{ role: 'user', content: '', created_at: null }] }], {});
  assert.ok(noTitle.includes('未命名会话'));
  assert.ok(noTitle.includes('未知时间'));
  assert.ok(noTitle.includes('_（空消息）_'));
});

test('正文里的代码围栏不会提前闭合', () => {
  const md = XzMarkdown.buildAgentMarkdown(sampleAgent, [{
    chat: { id: 1, created_at: '2026-12-03T11:13:38.000Z' },
    messages: [{ role: 'tool', content: JSON.stringify([{ name: 'x', result: { text: 'a```b' } }]), created_at: '2026-12-03T11:13:38.000Z' }]
  }], { includeTools: true });
  assert.ok(md.includes('````json'));
});

test('文件名清洗掉路径分隔符等字符', () => {
  assert.equal(XzMarkdown.safeFileName('a/b:c*d?e"f<g>h|i'), 'a_b_c_d_e_f_g_h_i');
  assert.equal(XzMarkdown.safeFileName('  '), '未命名');
  assert.equal(XzMarkdown.safeFileName(null), '未命名');
});

test('文件名按 Chrome 的规则清洗：零宽字符、波浪号、首尾点、保留设备名', () => {
  assert.equal(XzMarkdown.safeFileName('a~b'), 'a_b');
  assert.equal(XzMarkdown.safeFileName('小\u200d智'), '小 智');
  assert.equal(XzMarkdown.safeFileName('小\u00a0智'), '小 智');
  assert.equal(XzMarkdown.safeFileName('小智\u0007'), '小智');
  assert.equal(XzMarkdown.safeFileName('小智...'), '小智');
  assert.equal(XzMarkdown.safeFileName('con'), '_con');
  assert.equal(XzMarkdown.safeFileName('LPT1.md'), '_LPT1.md');
  assert.equal(XzMarkdown.safeFileName('\u2028'), '未命名');
});

test('按字节截断不会切断 emoji 代理对', () => {
  const cut = XzMarkdown.truncateBytes('a😀b', 5);
  assert.equal(cut, 'a😀');
  assert.ok(!/[\ud800-\udbff]$/.test(cut));
  assert.equal(XzMarkdown.truncateBytes('智能体', 4), '智');
});

test('导出文件名：单个智能体是「名字-日期时间」', () => {
  const name = XzMarkdown.buildExportFileName([{ agent_name: '大肥鱼' }], new Date(2026, 11, 8, 21, 16));
  assert.equal(name, '大肥鱼-20261208-2116.md');
});

test('导出文件名：多个智能体用横杠拼起来再接日期时间', () => {
  const name = XzMarkdown.buildExportFileName(
    [{ agent_name: '大肥鱼' }, { agent_name: '小智' }, { agent_name: 'a/b' }],
    new Date(2026, 11, 8, 21, 16)
  );
  assert.equal(name, '大肥鱼-小智-a_b-20261208-2116.md');
});

test('导出文件名：名字太多时截断并写明剩余个数', () => {
  const agents = [];
  for (let i = 0; i < 30; i++) agents.push({ agent_name: '智能体' + i });
  const name = XzMarkdown.buildExportFileName(agents, new Date(2026, 11, 8, 21, 16));
  assert.ok(name.endsWith('-20261208-2116.md'), '结尾要接导出时间：' + name);
  const names = name.replace(/-20261208-2116\.md$/, '');
  const kept = names.replace(/-等\d+个智能体$/, '');
  const keptBytes = Buffer.byteLength(kept, 'utf8');
  assert.ok(keptBytes <= 150, '保留的名字不该超过字节上限：' + keptBytes);
  assert.ok(/等\d+个智能体$/.test(names), '截断后要写明剩余个数：' + names);
  assert.ok(names.startsWith('智能体0-智能体1'), '保留靠前的名字：' + names);
  assert.ok(Buffer.byteLength(name, 'utf8') < 255, '整段文件名要在系统限制内');
});

test('合并导出：一个文件里包含全部智能体，标题层级降一级', () => {
  const md = XzMarkdown.buildExportMarkdown([
    { agent: sampleAgent, sessions: sampleSessions },
    { agent: { id: 2, agent_name: '小智' }, sessions: [{ chat: { id: 5, created_at: '2026-12-04T01:00:00.000Z' }, messages: [{ role: 'user', content: '你好', created_at: '2026-12-04T01:00:00.000Z' }] }] }
  ], { includeTools: true, exportedAt: '2026-12-08T12:00:00.000Z' });
  assert.ok(md.startsWith('# 小智聊天记录 · 2 个智能体'));
  assert.ok(md.includes('- 智能体数：2'));
  assert.ok(md.includes('- 会话数：2'));
  assert.ok(md.includes('- 消息数：4'));
  assert.ok(md.includes('## 大肥鱼 · 聊天记录'));
  assert.ok(md.includes('## 小智 · 聊天记录'));
  assert.ok(md.includes('### 会话 1：用户询问杭州今日天气情况'));
  assert.ok(md.includes('你好'));
  assert.ok(!/^# 大肥鱼/m.test(md), '合并文件里智能体不再用一级标题');
});

test('只选一个智能体时仍是原来的单文件结构', () => {
  const md = XzMarkdown.buildExportMarkdown([{ agent: sampleAgent, sessions: sampleSessions }], { includeTools: true });
  assert.ok(md.startsWith('# 大肥鱼 · 聊天记录'));
  assert.ok(md.includes('## 会话 1：用户询问杭州今日天气情况'));
  assert.ok(!md.includes('个智能体\n'));
});

test('后台用 onDeterminingFilename 兜底文件名，并只认领自己的下载', () => {
  const bg = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
  assert.ok(bg.includes('chrome.downloads.onDeterminingFilename.addListener'), '要注册定名监听');
  assert.ok(/pendingNames\.set\(made\.url, filename\)/.test(bg), '发起下载前先登记期望的文件名');
  assert.ok(/pendingNames\.set\(dataUrl, filename\)/.test(bg), '备用方式也要登记');
  assert.ok(/if \(!want\) return;/.test(bg), '不是自己的下载不干预');
  assert.ok(/pendingNames\.delete\(d\.url\)/.test(bg), '下载结束后清理登记');
});

test('关闭合并导出后，一个智能体写一个文件；默认仍然合并', () => {
  const bg = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
  assert.ok(/var merge = options\.merge !== false;/.test(bg), '默认合并');
  assert.ok(/if \(merge \|\| items\.length <= 1\)/.test(bg), '单选或勾了合并才走合并分支');
  assert.ok(/XzMarkdown\.buildAgentMarkdown\(item\.agent, item\.sessions/.test(bg), '不合并时逐个智能体生成正文');
  assert.ok(/XzMarkdown\.buildExportFileName\(\[item\.agent\], now\)/.test(bg), '不合并时文件名只带自己的名字');
  assert.ok(/state\.fileTotal = jobs\.length;/.test(bg), '进度里要记文件总数');
  assert.ok(/if \(cancelRequested\) throw cancelledError\(\);/.test(bg), '写文件前也允许取消');
});

test('弹窗有「合并导出」选项：默认勾选，多个智能体时才出现', () => {
  const html = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
  const popup = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');

  assert.ok(/<input id="mergeExport" type="checkbox" checked>/.test(html), '默认勾选');
  assert.ok(/id="mergeOption"[^>]*hidden/.test(html), '默认隐藏');
  assert.ok(/合并导出为一个文件/.test(html), '选项文字要说清结果');
  assert.ok(/els\.mergeOption\.hidden = agents\.length < 2;/.test(popup), '两个以上智能体才显示');
  assert.ok(/merge: els\.mergeExport\.checked/.test(popup), '勾选状态要传给后台');
  assert.ok(/hintScope/.test(popup), '提示文字要区分「导出所选」和「导出全部」');
  assert.ok(/每个智能体各导出一个 Markdown 文件/.test(popup), '不合并时提示要写明是多个文件');
  assert.ok(/请勾选智能体，导出为 Markdown 文件/.test(popup), '没选智能体时要提示先勾选');
  assert.ok(/导出 1 个智能体，导出为一个 Markdown 文件/.test(popup), '选 1 个时也用「导出」开头');
  assert.ok(!/写成|各写一个/.test(popup), '提示文字统一用「导出」，不用「写」');
});

test('下载文件直接落在「下载」目录，不自动建子文件夹', () => {
  const bg = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
  assert.ok(!bg.includes('EXPORT_DIR'), '后台不再拼接目录前缀');
  assert.ok(/name: XzMarkdown\.buildExportFileName\(selected, now\)/.test(bg), '合并文件直接用文件名');
  assert.ok(/name: XzMarkdown\.buildExportFileName\(\[item\.agent\], now\)/.test(bg), '单个文件直接用文件名');
  assert.ok(!html.includes('<code>小智聊天记录</code>'), '结果页不再说存到子文件夹');
});

test('后台不使用 Service Worker 里不存在的 URL.createObjectURL', () => {
  const bg = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
  const off = fs.readFileSync(path.join(root, 'offscreen.js'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.ok(!bg.includes('URL.createObjectURL('), 'background.js 不应调用 URL.createObjectURL');
  assert.ok(off.includes('URL.createObjectURL'), 'offscreen.js 负责生成 blob URL');
  assert.ok(manifest.permissions.includes('offscreen'));
  assert.ok(manifest.permissions.includes('downloads'));
  assert.ok(manifest.permissions.includes('storage'));
});

test('点开图标时不抢焦点：弹窗常驻，提示登录并给出控制台入口', () => {
  const bg = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
  const popup = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));

  assert.ok(!bg.includes("case 'ENSURE_CONSOLE'"), '不能自动跳转：切走标签页会把弹窗顶掉');
  assert.ok(bg.includes("case 'CHECK_LOGIN'"), '后台要能单独检测登录状态');
  assert.ok(!/setTimeout\(function \(\) \{ ensureConsoleTab\(\)/.test(bg), '后台不主动切标签页');
  assert.ok(bg.includes('chrome.tabs.onUpdated.addListener'), '控制台加载完要重新检测登录');
  assert.ok(bg.includes('chrome.action.setBadgeText'), '未登录要在图标上挂提醒');
  assert.ok(/if \(probe\.loggedIn\) \{\s*await chrome\.action\.setBadgeText\(\{ text: '' \}\)/.test(bg), '登录后要清掉徽标');
  assert.ok(bg.includes('func: readPageToken'), '凭证仍然只在页面里读');

  assert.ok(!popup.includes("type: 'ENSURE_CONSOLE'"), '弹窗不再触发自动跳转');
  assert.ok(popup.includes("type: 'CHECK_LOGIN'"), '弹窗开着时要轮询登录状态');
  assert.ok(popup.includes('checkLoginThenLoad();'), '入口先检测登录再决定');
  assert.ok(/els\.retry\.addEventListener\('click', checkLoginThenLoad\)/.test(popup), '重新检测走同一条路');

  const html = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
  assert.ok(html.includes('id="openConsoleTop"'), '标题栏要有常驻的控制台按钮');
  assert.ok(popup.includes("getElementById('openConsoleTop')"), '弹窗要绑定标题栏按钮');
  assert.equal(manifest.action.default_popup, 'popup.html', '仍然用弹窗承载界面');
  assert.ok(manifest.host_permissions.includes('https://xiaozhi.me/*'));
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log('  ok  ' + t.name);
    } catch (err) {
      failed++;
      console.error('FAIL  ' + t.name + '\n' + (err && err.stack ? err.stack : err));
    }
  }
  console.log('\n' + (tests.length - failed) + ' / ' + tests.length + ' 通过');
  process.exit(failed ? 1 : 0);
})();
