# 小智聊天记录导出

一个 Chrome 扩展：读取你自己在 [小智控制台](https://xiaozhi.me/console/agents) 里的所有智能体及它们的
历史聊天记录，把每个智能体导出成一个 Markdown 文件，存到本地。

## 用法

1. 在 Chrome 里打开并登录 <https://xiaozhi.me/console/agents>（页面保持开着即可）。
2. 点工具栏上的扩展图标，弹窗会列出全部智能体和各自的会话数。
3. 勾选要导出的智能体，点「导出所选」；或直接点「导出全部」。
4. 文件写到系统「下载」目录下的 `小智聊天记录/` 文件夹，命名是
   `<智能体名>-<YYYYMMDD-HHmm>.md`。

导出过程中弹窗显示当前智能体、当前会话和已取消息数，可以随时取消；已完成的文件会保留。

「包含工具调用记录」默认开启。关闭后，工具调用（查天气、调音量之类）的消息不会写进 Markdown。

导出结束后，每个文件后面会标出「已保存」「写入中断」或「仍在写入」。如果显示「导出被浏览器中断了」，
说明后台在导出途中被 Chrome 回收，重新点一次导出即可。

每个接口请求有 20 秒超时，超时会自动重试两次；仍然失败时弹窗会显示具体原因，不会一直停在进度画面。

## 导出内容

每个文件包含：

- 头部：智能体名、ID、模型、音色、会话数、消息数、导出时间。
- 每个会话一个 `##` 小节，带标题、开始时间、消息数、模型、Token、用时。
- 会话内的消息按时间正序，标注说话人和时间。
- 用户语音消息附带原声下载链接（如果后端返回了地址）。

## 安装

1. 打开 `chrome://extensions`，右上角打开「开发者模式」。
2. 点「加载已解压的扩展程序」，选择本目录。
3. 建议把扩展固定到工具栏。

修改代码后在扩展管理页点一下刷新即可生效。

## 工作方式

扩展不保存你的账号凭证。每次导出时，它在已打开的小智控制台页面里读取 `localStorage.token`，
用 `Authorization: Bearer` 请求接口，用完即弃。

用到的接口：

| 用途 | 接口 |
| --- | --- |
| 智能体列表 | `GET /api/agents?page=&pageSize=100&summary=true` |
| 会话列表 | `GET /api/chats/list?agentId=&page=&pageSize=100` |
| 会话消息 | `GET /api/chats/messages?chatId=&page=&pageSize=100&includeTools=1&order=asc` |

单页上限 100 条，扩展会自动翻页取全。

## 权限

- `downloads`：把生成的 Markdown 写到本地。
- `scripting` + `https://xiaozhi.me/*`：在控制台页面里读取登录凭证、请求接口。
- `offscreen`：后台是 Service Worker，没有 `URL.createObjectURL`，需要在离屏页面里把文本变成可下载的文件地址。
- `storage`：把导出进度存在会话存储里，后台被浏览器回收重启后能看出上次导出被中断。

除此之外不访问任何网站，数据不会发往别处。

## 开发

```bash
node tests/test.js        # 单元测试：分页、鉴权失败、重试、Markdown 渲染
python3 tools/make_icons.py   # 重新生成图标
```

文件结构：

- `api.js`：接口层，只依赖 `fetch`，分页与重试都在这里。
- `markdown.js`：把智能体、会话、消息渲染成 Markdown 的纯函数。
- `background.js`：后台服务，取凭证、编排导出、下载落盘、汇报进度。
- `offscreen.*`：离屏页面，只负责把文本生成 blob URL。
- `popup.*`：弹窗界面，轮询后台进度。
