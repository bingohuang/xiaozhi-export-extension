/*
 * 小智聊天记录导出 · Chrome 扩展（Manifest V3）
 * 作者：bingohuang
 * 仓库：https://github.com/bingohuang/xiaozhi-export-extension
 * 协议：MIT，详见仓库根目录的 LICENSE
 */

/* 把智能体 + 会话 + 消息渲染成一个 Markdown 文本。纯函数，无副作用。 */
(function (root) {
  'use strict';

  function pad(n) { return n < 10 ? '0' + n : String(n); }

  function toDate(value) {
    if (!value) return null;
    var d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }

  /* 后端给的是 UTC ISO 字符串，这里统一转成本机时区显示。 */
  function formatDateTime(value, withSeconds) {
    var d = toDate(value);
    if (!d) return '未知时间';
    var s = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    if (withSeconds) s += ':' + pad(d.getSeconds());
    return s;
  }

  function formatFileStamp(date) {
    var d = toDate(date) || new Date();
    return '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
      pad(d.getHours()) + pad(d.getMinutes());
  }

  function formatDuration(seconds) {
    var s = Number(seconds);
    if (!isFinite(s) || s <= 0) return null;
    s = Math.round(s);
    if (s < 60) return s + ' 秒';
    var m = Math.floor(s / 60);
    var r = s % 60;
    return r ? (m + ' 分 ' + r + ' 秒') : (m + ' 分');
  }

  /* Chrome 的 downloads API 对文件名的要求比操作系统严格得多：控制字符、格式字符
     （零宽连接符、软连字符、BOM 等）、非字符、波浪号、首尾的点或空格、Windows 保留设备名，
     任何一个出现都会让整次下载以「Invalid filename」失败。这里按最严的规则清洗，
     保证拼出来的每个路径分段 Chrome 都能接受。 */
  var RESERVED_DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

  function safeFileName(name) {
    var s = String(name == null ? '' : name)
      .replace(/[\\/:*?"<>|~]/g, '_')
      .replace(/[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Zl}\p{Zp}]/gu, ' ')
      .replace(/\p{Zs}/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+|\.+$/g, '')
      .trim();
    if (!s) return '未命名';
    if (RESERVED_DEVICE.test(s)) s = '_' + s;
    return s;
  }

  /* UTF-8 字节数，以及按字节截断（不切断代理对），避免文件名超长被系统拒绝。 */
  function charBytes(s, i) {
    var code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) return 4;
    if (code > 0x7ff) return 3;
    if (code > 0x7f) return 2;
    return 1;
  }

  function byteLength(text) {
    var s = String(text == null ? '' : text);
    var bytes = 0;
    for (var i = 0; i < s.length; i++) {
      var size = charBytes(s, i);
      bytes += size;
      if (size === 4) i++;
    }
    return bytes;
  }

  function truncateBytes(text, maxBytes) {
    var s = String(text == null ? '' : text);
    var bytes = 0;
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var size = charBytes(s, i);
      if (bytes + size > maxBytes) break;
      bytes += size;
      out += s.charAt(i);
      if (size === 4) { out += s.charAt(i + 1); i++; }
    }
    return out;
  }

  function tryParseJson(text) {
    try { return JSON.parse(text); } catch (err) { return null; }
  }

  /* 消息正文里如果本身含 ``` 代码围栏，就把外层围栏加长，避免提前闭合。 */
  function codeFence(text) {
    var longest = 0;
    var re = /`{3,}/g;
    var m;
    while ((m = re.exec(text))) longest = Math.max(longest, m[0].length);
    return new Array(Math.max(3, longest + 1) + 1).join('`');
  }

  function stringify(value) {
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value, null, 2); } catch (err) { return String(value); }
  }

  function speakerOf(msg) {
    if (msg.role === 'user') return '用户';
    if (msg.role === 'assistant') return msg.name || '小智';
    if (msg.role === 'system') return '系统';
    return msg.name || msg.role || '未知';
  }

  /* 工具消息的 content 是一段 JSON 字符串：[{tool_call_id,name,arguments,result}]。 */
  function renderToolMessage(msg, timeText) {
    var parsed = tryParseJson(msg.content);
    var calls = parsed == null ? null : (Array.isArray(parsed) ? parsed : [parsed]);
    var lines = [];

    if (!calls) {
      var raw = String(msg.content == null ? '' : msg.content);
      var fence0 = codeFence(raw);
      lines.push('**🔧 工具调用** · ' + timeText);
      lines.push('');
      lines.push(fence0 + 'json');
      lines.push(raw);
      lines.push(fence0);
      return lines.join('\n');
    }

    calls.forEach(function (call) {
      var name = (call && call.name) ? call.name : '未知工具';
      lines.push('**🔧 工具调用 `' + name + '`** · ' + timeText);
      lines.push('');
      var parts = [];
      if (call && call.arguments !== undefined) parts.push('参数：\n' + stringify(call.arguments));
      if (call && call.result !== undefined) parts.push('结果：\n' + stringify(call.result));
      if (parts.length) {
        var text = parts.join('\n\n');
        var fence = codeFence(text);
        lines.push(fence + 'json');
        lines.push(text);
        lines.push(fence);
      }
      lines.push('');
    });
    return lines.join('\n').trim();
  }

  function renderMessage(msg, opts) {
    var timeText = formatDateTime(msg.created_at, true);

    if (msg.role === 'tool') {
      if (!opts.includeTools) return null;
      return renderToolMessage(msg, timeText);
    }

    var lines = [];
    lines.push('**' + speakerOf(msg) + '** · ' + timeText);
    lines.push('');
    var content = (msg.content == null ? '' : String(msg.content)).replace(/\r\n/g, '\n').trim();
    lines.push(content === '' ? '_（空消息）_' : content);
    if (msg.url) {
      lines.push('');
      lines.push('🔊 [语音原声](' + msg.url + ')');
    }
    return lines.join('\n');
  }

  function sessionTitle(chat) {
    var title = chat && chat.chat_summary && chat.chat_summary.title;
    return (title && String(title).trim()) ? String(title).trim() : '未命名会话';
  }

  function heading(level, text) {
    return new Array(Math.max(1, level) + 1).join('#') + ' ' + text;
  }

  function renderSession(session, index, opts, level) {
    var chat = (session && session.chat) || {};
    var messages = (session && Array.isArray(session.messages)) ? session.messages : [];

    var meta = ['开始时间：' + formatDateTime(chat.created_at, false), '消息数：' + messages.length];
    if (chat.model) meta.push('模型：' + chat.model);
    if (chat.token_count != null) meta.push('Token：' + chat.token_count);
    var duration = formatDuration(chat.duration);
    if (duration) meta.push('时长：' + duration);

    var lines = [];
    lines.push(heading(level || 2, '会话 ' + index + '：' + sessionTitle(chat)));
    lines.push('');
    lines.push('> ' + meta.join(' ｜ '));
    lines.push('');

    var blocks = [];
    messages.forEach(function (msg) {
      var block = renderMessage(msg, opts);
      if (block) blocks.push(block);
    });
    if (!blocks.length) lines.push('_（没有可导出的消息）_');
    else lines.push(blocks.join('\n\n'));
    lines.push('');
    return lines.join('\n');
  }

  /* 一个智能体一节。level 决定标题层级：单独导出时用 1，合并导出时用 2。 */
  function renderAgentSection(agent, sessions, opts, level) {
    opts = opts || {};
    agent = agent || {};
    sessions = Array.isArray(sessions) ? sessions : [];
    level = level || 1;

    var totalMessages = sessions.reduce(function (sum, s) {
      return sum + (s && Array.isArray(s.messages) ? s.messages.length : 0);
    }, 0);

    var lines = [];
    lines.push(heading(level, (agent.agent_name || '未命名智能体') + ' · 聊天记录'));
    lines.push('');
    lines.push('- 导出时间：' + formatDateTime(opts.exportedAt || new Date().toISOString(), false));
    if (agent.id != null) lines.push('- 智能体 ID：' + agent.id);
    if (agent.llm_model) lines.push('- 模型：' + agent.llm_model);
    if (agent.tts_voice) lines.push('- 音色：' + agent.tts_voice);
    lines.push('- 会话数：' + sessions.length);
    lines.push('- 消息数：' + totalMessages);
    lines.push('');
    lines.push('---');
    lines.push('');

    if (!sessions.length) {
      lines.push('_该智能体暂无历史对话。_');
      lines.push('');
    }

    sessions.forEach(function (session, i) {
      lines.push(renderSession(session, i + 1, opts, level + 1));
      if (i < sessions.length - 1) {
        lines.push('---');
        lines.push('');
      }
    });

    return lines.join('\n');
  }

  function buildAgentMarkdown(agent, sessions, opts) {
    return renderAgentSection(agent, sessions, opts, 1).replace(/\s+$/, '') + '\n';
  }

  /* 导出入口：只选了一个智能体就是单文件；选了多个就合并成一个文件，
     顶部一份总览，每个智能体一个 ## 小节，会话降一级用 ###。 */
  function buildExportMarkdown(items, opts) {
    opts = opts || {};
    items = Array.isArray(items) ? items : [];

    if (items.length <= 1) {
      var only = items[0] || {};
      return buildAgentMarkdown(only.agent, only.sessions, opts);
    }

    var totalSessions = 0;
    var totalMessages = 0;
    items.forEach(function (item) {
      var sessions = (item && Array.isArray(item.sessions)) ? item.sessions : [];
      totalSessions += sessions.length;
      totalMessages += sessions.reduce(function (sum, s) {
        return sum + (s && Array.isArray(s.messages) ? s.messages.length : 0);
      }, 0);
    });

    var lines = [];
    lines.push('# 小智聊天记录 · ' + items.length + ' 个智能体');
    lines.push('');
    lines.push('- 导出时间：' + formatDateTime(opts.exportedAt || new Date().toISOString(), false));
    lines.push('- 智能体数：' + items.length);
    lines.push('- 会话数：' + totalSessions);
    lines.push('- 消息数：' + totalMessages);
    lines.push('');

    items.forEach(function (item) {
      var section = renderAgentSection(item && item.agent, item && item.sessions, opts, 2).replace(/\s+$/, '');
      lines.push('---');
      lines.push('');
      lines.push(section);
      lines.push('');
    });

    return lines.join('\n').replace(/\s+$/, '') + '\n';
  }

  /* 文件名：智能体名用横杠拼起来，再接导出时间。<智能体名>-<YYYYMMDD-HHmm>.md
     名字太多时只留前几个，后面写「等 N 个智能体」，避免文件名超长写不出来。 */
  var NAME_PART_MAX_BYTES = 150;

  function buildExportFileName(agents, date) {
    var list = Array.isArray(agents) ? agents : [];
    var names = list.map(function (agent) { return safeFileName(agent && agent.agent_name); });
    if (!names.length) names = ['未命名'];

    var joined = names.join('-');
    if (byteLength(joined) > NAME_PART_MAX_BYTES) {
      var kept = [];
      var used = 0;
      for (var i = 0; i < names.length; i++) {
        var cost = (kept.length ? 1 : 0) + byteLength(names[i]);
        if (used + cost > NAME_PART_MAX_BYTES) break;
        kept.push(names[i]);
        used += cost;
      }
      var rest = names.length - kept.length;
      if (!kept.length) kept.push(truncateBytes(names[0], NAME_PART_MAX_BYTES).trim() || '未命名');
      joined = kept.join('-') + (rest > 0 ? '-等' + rest + '个智能体' : '');
    }

    return joined + '-' + formatFileStamp(date) + '.md';
  }

  root.XzMarkdown = {
    formatDateTime: formatDateTime,
    formatFileStamp: formatFileStamp,
    formatDuration: formatDuration,
    safeFileName: safeFileName,
    truncateBytes: truncateBytes,
    speakerOf: speakerOf,
    renderMessage: renderMessage,
    renderSession: renderSession,
    buildAgentMarkdown: buildAgentMarkdown,
    buildExportMarkdown: buildExportMarkdown,
    buildExportFileName: buildExportFileName
  };
})(typeof self !== 'undefined' ? self : globalThis);
