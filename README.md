# dsh-qqmail

[![npm version](https://img.shields.io/npm/v/@hao0311/dsh-qqmail)](https://www.npmjs.com/package/@hao0311/dsh-qqmail)
[![npm downloads](https://img.shields.io/npm/dm/@hao0311/dsh-qqmail)](https://www.npmjs.com/package/@hao0311/dsh-qqmail)
[![license](https://img.shields.io/npm/l/@hao0311/dsh-qqmail)](https://github.com/Haoming0311/dsh-qqmail/blob/main/LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/Haoming0311/dsh-qqmail)](https://github.com/Haoming0311/dsh-qqmail)
[![dsh plugin](https://img.shields.io/badge/dsh-plugin-4B32C3)](https://awesome-dsh-plugin.com/p/Haoming0311/dsh-qqmail/)

邮箱抓取插件：给 DSH 提供两个模型工具（`qqmail_list` / `qqmail_grab`），把邮件正文抓取归档到本地。默认同时接两个账号：**QQ 邮箱**（IMAP 或浏览器后端）和**花瓣邮箱**（`@petalmail.com`，只能走浏览器后端）。

QQ 邮箱有两条后端可选：

- **IMAP 后端**（推荐）：直连 `imap.qq.com`，不用开浏览器，**不会把邮件标为已读**。
- **浏览器后端**：经本机 [kimi-webbridge](https://www.kimi.com/products/kimi-webbridge)（daemon + Edge 扩展）复用你在 Edge 里的 QQ 登录态；需要 Edge 开着，读信会把邮件标为已读。

没配置 IMAP 时自动走浏览器后端；配置了就自动走 IMAP。也可以用工具参数 `backend`（`auto` / `imap` / `browser`）或环境变量 `DSH_QQMAIL_BACKEND` 强制指定。

两个账号的取舍用工具参数 `account`：`all`（默认，两个都查）/ `qq` / `petal`。

## English overview

QQ Mail and Petal Mail plugin for DeepSeek Harness: list recent mail, grab message bodies into dated HTML archives (without marking IMAP mail as read), and register background mail watches with a pending-item approval card in the Mailbox console. QQ Mail can use direct IMAP; Petal Mail uses the local browser session via kimi-webbridge.

Install: `dsh plugin add dsh-qqmail`.

## Catalog permission scan explained

Catalog scan flags "write files / read files / network access / environment variables": `archive.js` writes mail archives under `DSH_QQMAIL_DIR`; `imap.js` reads IMAP settings from `DSH_QQMAIL_IMAP_*` env or local config; `bridge.js` only POSTs to the local kimi-webbridge daemon (`127.0.0.1:10086` by default); `client.js` only fetches same-origin `/api/qqmail/*`.

## 目录权限扫描说明

目录静态扫描标出「写文件 / 读文件 / 网络访问 / 环境变量」：`archive.js` 把邮件正文归档到 `DSH_QQMAIL_DIR`；`imap.js` 从 `DSH_QQMAIL_IMAP_*` 环境变量或本机配置读 IMAP 账号；`bridge.js` 只 POST 到本机 kimi-webbridge daemon（默认 `127.0.0.1:10086`）；`client.js` 只 `fetch` 同源 `/api/qqmail/*`。


## 你可能正卡在这几件事上

- 十几封同主题邮件到了，只能在网页邮箱里一封封点开、复制正文，再切回对话贴进去归档；光等页面加载就拖掉大半天。
- 让模型自己盯邮件不现实：每轮去翻一遍收件箱太费上下文，你离开一会儿又得回来从头讲到哪里了。
- 想按「某个人 / 某个主题 / 验证码 / 账单」筛邮件，手工翻几十封是常事，漏一封更麻烦。

## 装上之后

- 一句「帮我盯一下 XX 发来的邮件」，`qqmail_watch` 在后台按发件人、关键词或类型等；命中后把摘要与正文归档送进当前对话，不用你守在邮箱页面前。
- `qqmail_list` 列最近邮件、`qqmail_grab` 把正文抓取成可直接打开的归档（按日期目录整理，并追加 `index.md` 索引）。
- QQ 邮箱走 IMAP 时不用开浏览器、不把邮件标为已读；需要登录态时再走浏览器后端，连花瓣邮箱也能一起看。

**预期省时**：手工开信、复制、建文件、贴正文这套动作按每封 1–2 分钟估算，一批 10 封就是 10–20 分钟；交给插件后只剩一句指令和查看归档结果，这部分机械操作时间预计省下 **约 80%**。邮件越多、越常盯，省得越多。

---

## 花瓣邮箱（@petalmail.com）

花瓣邮箱**官方不提供 IMAP / POP3 / SMTP**，所以没法像 QQ 那样直连。插件改走它网页版自己的接口（`queryMailList` / `queryMessageDetail`），借的还是 kimi-webbridge 那个浏览器登录态：

- 需要**装了 kimi-webbridge 扩展的浏览器**里登录过 `www.petalmail.com`（插件会自动找已开的标签页，没有就新开一个）。
- `mailid` 形如 `petal:123`；插件读详情不调用"标记已读"接口，所以**不会改已读状态**。
- 没有单独的"广告邮件"文件夹（`folder=ads` 返回空并给提示）。
- 单页最多取 50 封；正文里的 `cid:` 内嵌图片不落盘。

---

## 邮箱控制台与邮件索要（0.3）

插件新增「邮箱」控制台（左侧导航「邮箱」），分两栏：

- **已收到**：后台轮询看到的新邮件，带规则分类（验证码/录取/账单/物流/会议/系统/订阅/广告/其他）、命中了哪条索要、是否已投递；点「抓取正文」可预览全文。
- **等待中的索要**：各对话登记的邮件索要（可暂停/删除），以及「主动投递」的待确认项（允许/忽略）。

配套三个工具：

| 工具 | 作用 |
|---|---|
| `qqmail_watch` | 对话登记索要：`action=add` + `senders` / `subjects` / `types` 过滤条件；`list` / `remove` / `pause` / `resume` 管理。`proactive=true` 表示命中后只在控制台挂起等确认。 |
| `qqmail_pending` | 查看待确认投递，或 `dismiss`；**不提供 `allow`**——是否投递只由用户在「邮箱」控制台点「允许」独立确认。 |
| `qqmail_poll` | 立即检查一次新邮件（平时后台每 `pollMinutes` 分钟自动检查）。 |

行为约定：

- 普通索要命中后，插件抓正文归档，并以宿主事件把摘要 + 归档路径送进索要它的对话；对话没在运行就排队，等它下次打开再送。
- **主动投递**（`proactive=true`）命中后不直接投递，只在控制台生成「待确认」；必须由用户在「邮箱」控制台点「允许」才送出，模型无法通过工具代确认。
- **写入目录受限**：归档只能写到归档根目录（默认 `~/.dsh/qqmail-archive/`，可用 `DSH_QQMAIL_DIR` 改）内的目录；`dest` 只接受根内绝对路径或相对子路径，拒绝 `..`、根外路径和符号链接逃逸。导出的 `.html` 会移除脚本 / 表单 / iframe / 对象等活动内容与事件属性，并附带禁止脚本、对象、框架和表单提交的 CSP。
- 后台轮询默认只走 IMAP（浏览器后端读信会标已读）；手动「立即检查」才允许走浏览器后端。
- **后台轮询默认只查 QQ 邮箱（`watchAccount: 'qq'`）**，不会为了花瓣邮箱去开浏览器；花瓣邮箱只在显式调用 `qqmail_list` / `qqmail_grab` 且 `account` 选到它时才访问。
- 规则分类完全本地做，不调用模型、不上传邮件。
- 状态文件：`~/.dsh/qqmail-watch.json`（原子写；可用 `DSH_QQMAIL_WATCH_FILE` 覆盖）。只保存元数据与投递记录，正文仍按需抓取归档。

### 控制台操作

- **立即检查**：手动触发一次轮询；**暂停/开启轮询**、**间隔（分钟）**：修改后立即生效并持久化。
- 邮件卡片上的「抓取正文」会把正文抓回来（已归档则直接读归档），显示在卡片下方。
- 「待确认投递」卡片上：**允许投递** 把邮件送到目标对话，**忽略** 丢弃候选。

---

## English

DSH plugin that gives the model two tools for QQ Mail — `qqmail_list` (list recent mail) and `qqmail_grab` (save full bodies into a dated archive) — with two interchangeable backends:

- **IMAP** (recommended): connects to `imap.qq.com` with a QQ Mail authorization code. No browser needed, and bodies are fetched with `BODY.PEEK[]`, so **mail is not marked as read**.
- **Browser**: drives the user's signed-in Edge session through the local [kimi-webbridge](https://www.kimi.com/products/kimi-webbridge) daemon (needs Edge open with the extension connected). Reading mail this way marks it as read, and it is the only backend that can reach QQ's virtual "ads" folder.

Backend selection: `agent` parameter `backend` (`auto` / `imap` / `browser`) > env `DSH_QQMAIL_BACKEND` > IMAP when `~/.dsh/qqmail-imap.json` exists, otherwise the browser backend.

Archives contain one openable `.html` per message, the raw backend payload under `raw/`, an append-only `index.md`, and a `manifest.json` used to skip mail that was already grabbed.

### Setup (IMAP)

1. QQ Mail web → Settings → Account → enable the POP3/IMAP/SMTP service, then generate an **authorization code** (not your login password).
2. Write `~/.dsh/qqmail-imap.json`: `{ "user": "you@qq.com", "pass": "authorization-code" }`, or set `DSH_QQMAIL_IMAP_USER` / `DSH_QQMAIL_IMAP_PASS`.

Dependencies `imapflow` and `mailparser` are only used by the IMAP backend; the browser backend works without them.


## 提供的工具

### `qqmail_list` — 列出最近邮件

| 参数 | 默认 | 说明 |
|---|---|---|
| `folder` | `inbox` | `inbox` 收件箱 / `ads` 广告邮件（QQ 误判进广告的邮件在这里） |
| `sinceHours` | `24` | 只看最近 N 小时 |
| `limit` | `30` | 最多返回条数（上限 100） |
| `backend` | `auto` | `auto` / `imap` / `browser` |
| `account` | `all` | `all` 两个账号 / `qq` / `petal` |

返回每封邮件的时间、发件人、主题、已读状态和 `mailid`，供下一步精确抓取。

### `qqmail_watch` — 向插件索要邮件

`action=add` 时登记一条后台索要，过滤条件至少给一个：

| 参数 | 说明 |
|---|---|
| `senders` | 发件人包含其中任一关键词 |
| `subjects` | 主题包含其中任一关键词 |
| `types` | `code` / `admit` / `bill` / `delivery` / `meeting` / `system` / `news` / `promo` / `other` / `any` |
| `folder` | `inbox`（默认）/ `ads` / `any` |
| `proactive` | `true` = 主动投递，命中后挂起等控制台确认 |
| `ttlHours` | 有效期，默认 168 小时 |

`action=list` 查看本对话（`all:true` 看全部）的索要、待确认数量与排队数；`remove` / `pause` / `resume` 用 `id` 管理。

### `qqmail_pending` — 查看待确认投递（模型不能代允许）

`action=list` 查看待确认项；`dismiss` 用 `id` 忽略。**没有 `allow` 动作**：模型调用 `allow` 会被拒绝并提示让用户到「邮箱」控制台点「允许」——主动投递的允许只能来自用户独立操作。

### `qqmail_poll` — 立即检查一次

一般不需要手动调用；刚登记索要时想马上看有没有命中可以用。

### `qqmail_grab` — 抓取正文落盘

| 参数 | 默认 | 说明 |
|---|---|---|
| `folder` | `inbox` | 同上 |
| `sinceHours` | `24` | 抓最近 N 小时；与 `ids` 二选一 |
| `limit` | `60` | 最多抓多少封（上限 100） |
| `dest` | `~/.dsh/qqmail-archive/今天日期/` | 归档根目录内的子目录（相对路径或根内绝对路径）；禁止 `..`、根外路径与符号链接逃逸 |
| `ids` | — | 指定 `mailid` 列表直接抓取，忽略时间过滤 |
| `backend` | `auto` | 同上；mailid 格式跟后端绑定，跨后端不通用 |
| `account` | `all` | `all` / `qq` / `petal`；给了 `ids` 时按 `petal:` 前缀自动分流 |

每封邮件生成：

- `<编号>_<日期时间>_<发件人>__<标题>.html` — 可直接双击打开，头部带元信息；邮件正文经过活动内容净化，并有 CSP 防脚本/表单/框架执行
- `raw/<同名>.json` — 后端原始数据（浏览器后端是 readmail 接口 JSON；IMAP 后端是 envelope/flags/正文/附件清单）
- `index.md` — 追加式索引表
- `manifest.json` — mailid → 文件名，**已抓过的自动跳过**，重复执行不会产生重复文件

## IMAP 后端配置

1. QQ 邮箱网页 → 设置 → 账号 → **POP3/IMAP/SMTP 服务** → 开启 IMAP，按提示发短信验证并生成**授权码**（一次性显示，保存好）。
2. 写入 `~/.dsh/qqmail-imap.json`（`$DSH_HOME` 存在时用 `$DSH_HOME/qqmail-imap.json`）：

```json
{ "user": "123456789@qq.com", "pass": "授权码" }
```

可选字段：`host`（默认 `imap.qq.com`）、`port`（默认 `993`）、`secure`（默认 `true`）、`adsFolder`（广告邮件文件夹路径，找不到时手动指定）。
也可用环境变量 `DSH_QQMAIL_IMAP_USER` / `DSH_QQMAIL_IMAP_PASS` / `DSH_QQMAIL_IMAP_HOST` / `DSH_QQMAIL_IMAP_PORT` / `DSH_QQMAIL_IMAP_ADS_FOLDER` 覆盖。

- 授权码是**授权码，不是登录密码**；登录失败时插件会直接提示这一点。
- IMAP 后端用 `BODY.PEEK[]` 取正文，**不改已读状态**；浏览器后端会标已读。
- IMAP 的 `mailid` 形如 `uid:123`，与浏览器后端的 QQ 网页 mailid 不通用；换后端后旧 manifest 里的 id 不会被误判命中。
- QQ 对 IMAP 有频率/连接数限制，批量抓取建议一次 `limit` ≤ 100。

## 浏览器后端依赖与限制（QQ 邮箱 / 花瓣邮箱共用）

- 需要**浏览器开着**、**kimi-webbridge 扩展已连接**、对应邮箱已登录；daemon 默认 `http://127.0.0.1:10086`（可用环境变量 `KIMI_WEBBRIDGE_URL` 改）。
- **抓取会把邮件标为已读**（QQ 网页版读信即标已读）。
- 时间过滤解析常见标签（`HH:MM`、`昨天 HH:MM`、`N分钟前`、`N小时前`、`刚刚`、`M/D`、`星期X`、`YYYY/M/D`）；解析不了的旧行按时间范围排除。
- 列表靠页面滚动收集，输出里的 `truncated: true` 表示可能不完整，建议重试。
- 只抓正文，不下载附件。

## 其他

- 存档根目录可用环境变量 `DSH_QQMAIL_DIR` 改，默认 `~/.dsh/qqmail-archive`。
- 邮件内容只经过本机 daemon / 本机 IMAP 连接，不经过任何第三方服务。
- 依赖：`imapflow`、`mailparser`（只给 IMAP 后端用；没装时只有 IMAP 报错，浏览器后端照常工作）。插件目录里 `npm install` 即可。

## 安装

从 npm 安装（推荐）：

```sh
dsh plugin --profile web add @hao0311/dsh-qqmail
```

从源码目录安装：DSH → Plugins → Add plugin，选择本目录；或由 agent 调 `plugin_manager install_bundle`。

> 0.3 新增了浏览器端 bundle（`dsh.client`）。从 0.2 升级后需要**重启一次 DSH**：客户端模块清单在启动时登记，热重载只会更新 Host 半，左侧「邮箱」入口要重启后才会出现。

## 反馈与 Star

邮件归档、筛选或投递没按预期工作，欢迎到 [Issues](https://github.com/Haoming0311/dsh-qqmail/issues) 反馈（贴报错前请先删掉邮箱地址和邮件正文）；如果它帮你省下了翻收件箱的时间，点个 [⭐ Star](https://github.com/Haoming0311/dsh-qqmail) 让更多人看到它。
