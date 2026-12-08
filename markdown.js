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

  function safeFileName(name) {
    var s = String(name == null ? '' : name)
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+|\.+$/g, '');
    return s || '未命名';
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

  function renderSession(session, index, opts) {
    var chat = (session && session.chat) || {};
    var messages = (session && Array.isArray(session.messages)) ? session.messages : [];

    var meta = ['开始时间：' + formatDateTime(chat.created_at, false), '消息数：' + messages.length];
    if (chat.model) meta.push('模型：' + chat.model);
    if (chat.token_count != null) meta.push('Token：' + chat.token_count);
    var duration = formatDuration(chat.duration);
    if (duration) meta.push('时长：' + duration);

    var lines = [];
    lines.push('## 会话 ' + index + '：' + sessionTitle(chat));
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

  function buildAgentMarkdown(agent, sessions, opts) {
    opts = opts || {};
    agent = agent || {};
    sessions = Array.isArray(sessions) ? sessions : [];

    var totalMessages = sessions.reduce(function (sum, s) {
      return sum + (s && Array.isArray(s.messages) ? s.messages.length : 0);
    }, 0);

    var lines = [];
    lines.push('# ' + (agent.agent_name || '未命名智能体') + ' · 聊天记录');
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
      lines.push(renderSession(session, i + 1, opts));
      if (i < sessions.length - 1) {
        lines.push('---');
        lines.push('');
      }
    });

    return lines.join('\n').replace(/\s+$/, '') + '\n';
  }

  root.XzMarkdown = {
    formatDateTime: formatDateTime,
    formatFileStamp: formatFileStamp,
    formatDuration: formatDuration,
    safeFileName: safeFileName,
    speakerOf: speakerOf,
    renderMessage: renderMessage,
    renderSession: renderSession,
    buildAgentMarkdown: buildAgentMarkdown
  };
})(typeof self !== 'undefined' ? self : globalThis);
