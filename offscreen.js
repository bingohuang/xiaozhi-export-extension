/*
 * 小智聊天记录导出 · Chrome 扩展（Manifest V3）
 * 作者：bingohuang
 * 仓库：https://github.com/bingohuang/xiaozhi-export-extension
 * 协议：MIT，详见仓库根目录的 LICENSE
 */

/* 离屏页面：后台 Service Worker 没有 URL.createObjectURL，这里有 DOM，可以生成 blob URL。
   离屏页面只支持 runtime API，所以只负责生成地址，下载由后台发起。 */
(function () {
  'use strict';

  var urls = [];

  function revoke(url) {
    var index = urls.indexOf(url);
    if (index !== -1) urls.splice(index, 1);
    try { URL.revokeObjectURL(url); } catch (err) { /* 忽略 */ }
  }

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || msg.target !== 'offscreen') return false;

    if (msg.type === 'PING') {
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'MAKE_BLOB_URL') {
      try {
        var blob = new Blob([msg.text], { type: 'text/markdown;charset=utf-8' });
        var url = URL.createObjectURL(blob);
        urls.push(url);
        setTimeout(function () { revoke(url); }, 10 * 60 * 1000);
        sendResponse({ ok: true, url: url });
      } catch (err) {
        sendResponse({ ok: false, message: (err && err.message) || String(err) });
      }
      return false;
    }

    if (msg.type === 'CLEAR') {
      urls.slice().forEach(revoke);
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });
})();
