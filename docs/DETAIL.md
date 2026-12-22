# 设计细节

本文记录阶段 1 的实现约定、数据格式、接口和已知边界。阶段 1 **不发送任何提醒**；提醒属于阶段 2。

## 1. 模块划分

```text
index.js                 DSH Host 插件入口：读取配置、启动 HTTP / ntfy
lib/sms-parser.js        纯函数：短信 → 包裹字段或 null
lib/ingest.js            解析 + 写入 store
lib/package-store.js     持久化、去重、查询、标记已取
lib/http-server.js       HTTP Webhook 服务
lib/ntfy.js              ntfy 话题轮询
lib/paths.js             ~/.dsh/state 默认路径
scripts/                 独立运行、模拟入库、列表、标记
```

核心逻辑都不依赖 DSH；DSH 入口只是把配置映射成 store + server + poller。

## 2. 短信解析

入口：`parsePackageSms(rawText)`。

先判断是否像取件短信：文本中必须出现 `取件 / 取走 / 提取 / 自提 / 免费取 / 请凭 / 可凭 / 凭……到|取` 之一；然后必须同时识别出**取件码**和**取件点**，否则返回 `null`。这样验证码、广告、余额通知不会被当成包裹。

### 取件码

支持：

- 带连字符的码，如 `6-2-2228`、`E17-215`、`D-9005`；
- 纯数字 4–12 位，如 `123456`。

优先从 `取件码 ...`、`凭 ... 到/取/免费/可` 提取，最后尝试纯数字。结果统一转大写。

### 取件点

当前按以下顺序归一：

| 短信特征 | 归一后的取件点 |
| --- | --- |
| 京东 + 自提点/自提/人工货架 | `华南理工大学北区京东自提点` |
| 菜鸟驿站 | `华南理工大学北区菜鸟驿站` |
| 校园服务中心 / 网院大楼 | `华南理工大学北区校园服务中心` |
| 其他 `到……取件/取走/提取/自提/免费取` | 取到的地点字符串 |

快递公司从文本中识别中通、极兔、韵达、顺丰、京东；`source` 取 `【...】` 里的签名（例如 `中通快递`）；`trackingTail` 从“运单尾号/尾号/顺丰快递/快递单号”后面抓 3 位以上字母数字。

这些映射是阶段 1 对当前短信模板的适配。新增快递或新校区模板时，只需在 `detectLocation` / `detectCarrier` 增加规则并补一条合成测试；未识别的短信会安静地返回“未匹配”，不会误报。

## 3. 状态模型

状态文件是 UTF-8 JSON，`version: 1`。真实示例（已脱敏）：

```json
{
  "version": 1,
  "packages": [
    {
      "id": "a1b2c3d4e5f6",
      "key": "华南理工大学北区校园服务中心::6-2-2228",
      "pickupCode": "6-2-2228",
      "location": "华南理工大学北区校园服务中心",
      "address": "校园服务中心",
      "carrier": "中通快递",
      "source": "中通快递",
      "device": "Redmi Note 12 Turbo",
      "trackingTail": null,
      "rawText": "【中通快递】您有1个快递到了……",
      "status": "pending",
      "receivedAt": "2026-12-20T10:00:00.000Z",
      "createdAt": "2026-12-20T10:00:01.000Z",
      "updatedAt": "2026-12-20T10:00:01.000Z",
      "lastSeenAt": "2026-12-20T10:00:01.000Z",
      "pickedAt": null,
      "duplicateCount": 0,
      "reopenCount": 0
    }
  ]
}
```

- `status` 只有 `pending`（待取）和 `picked_up`（已取）。
- `id = sha256(key).slice(0, 12)`，`key = location::PICKUPCODE`（取件码大写）。
- `rawText` 保存原始短信；`address` 可能来自短信里的“地址：……”。两者都可能含个人信息。
- `receivedAt` 优先级：调用方传入的时间（如 ntfy 的 `time`）> 当前时间；`createdAt` 是首次入库时间。
- 写入采用“写临时文件 → rename”，避免半截 JSON；读取状态损坏时抛出明确错误，不会静默清空。

### 去重与重开规则

同一 `key` 视为同一个包裹：

- 已存在且 `pending`：合并缺失字段，`duplicateCount + 1`，更新 `lastSeenAt`，返回 `duplicate: true`。
- 已存在且 `picked_up`：
  - 原始短信完全相同且在 48 小时内：视为转发器重试，返回 `ignored: true`，保持已取；
  - 否则：重新打开为 `pending`，清空 `pickedAt`，`reopenCount + 1`，返回 `reopened: true`。这用于取件码被复用或取走后再次收到同码新短信的场景。

并发：

- **同一进程内** `addPackage` 串行化。
- **跨进程**（例如独立服务和 CLI 同时写入）每次写前重新读文件，并使用临时文件 + rename；这不是严格文件锁，极端情况下仍可能互相覆盖。个人使用时冲突窗口很小；如果后续要并发写，应增加跨进程锁。

## 4. HTTP Webhook

`startIngestServer({ store, host, port, token, logger })` 启动。

### 监听与鉴权

- 默认 `127.0.0.1:17654`。
- 监听非回环地址时**必须**配置 `token`，否则启动直接失败，避免无鉴权暴露到局域网。
- token 可通过以下任一位置传递：
  - `Authorization: Bearer <token>`
  - `X-Webhook-Token: <token>`
  - `?token=<token>`
- 没有配置 token 时，只接受远端地址为回环地址的请求；非回环请求返回 `403 token required for non-loopback requests`。
- 注意：`GET /health` 不鉴权，会返回待取数量；如把服务暴露给不可信网络，应限制网络访问或加反向代理鉴权。

### 接口

`POST /sms`（也接受 `POST /`）

- 限制请求体 64 KiB；超过返回 `413`。
- JSON：

```json
{
  "text": "【中通快递】……",
  "receivedAt": "2026-12-20T10:00:00+08:00",
  "device": "Redmi Note 12 Turbo"
}
```

`text` 也可以使用字段名 `msg`、`message`、`content`、`body`、`sms`、`org_content`。时间字段支持 `receivedAt` / `timestamp` / `time` / `date`（ISO 或 Unix 秒/毫秒）。设备字段支持 `device_mark` / `device` / `device_name`。

- 表单：`application/x-www-form-urlencoded`，正文取 `text` / `msg` / `message` / `content` / `body` / `sms`，时间取 `receivedAt` 或 `timestamp`。
- 纯文本：整个正文就是短信；若正文看起来是 URL 编码且不含中文，会先做一次解码。

响应：

```json
{
  "ok": true,
  "matched": true,
  "created": true,
  "duplicate": false,
  "ignored": false,
  "reopened": false,
  "id": "a1b2c3d4e5f6",
  "pickupCode": "6-2-2228",
  "location": "华南理工大学北区校园服务中心",
  "status": "pending"
}
```

不是取件短信时返回 `{ "ok": true, "matched": false }`，HTTP 仍是 `200`。解析非法/空正文返回 `400`；未知路径 `404`；路径存在但方法不对 `405`；鉴权失败 `401`。

`GET /health` 返回：

```json
{ "ok": true, "service": "package-reminder", "pending": 1 }
```

## 5. ntfy 轮询

`createNtfyPoller({ store, stateFile, topic, baseUrl, token, since, intervalMs, fetchImpl, ... })`。

- 话题名规则：字母、数字、下划线、连字符，1–64 个字符。
- 每次 GET：

```text
<baseUrl>/<topic>/json?poll=1&since=<since>
```

- 请求头可带 `Authorization: Bearer <token>`，支持自建 ntfy 的访问控制。
- 响应是 NDJSON（每行一个 JSON）；只接收 `event` 为空或 `message` 且带非空 `message` 的行。
- 首次 `since` 默认 `all`；成功消费一批后，把游标推进到本批最大的消息时间（Unix 秒）。如果本批没有消息，游标保持不变。
- 每批消息逐条交给 `ingestSms`；某条写入失败会抛出，游标不推进，下一轮会重试，store 负责去重。
- 状态文件（默认 `~/.dsh/state/package-reminder-ntfy.json`）只保存 `version`、`since`、`lastMessageTime`、`lastPollAt`。
- 轮询失败只记录 `warn`，不退出进程；默认 15 秒一次，间隔下限 1 秒。
- `start()` 立即尝试一轮并启动定时器；`stop()` 清定时器并等待在途轮询。定时器 `unref`，不会单独撑住进程。

**限制**：

- ntfy.sh 公共服务器对普通话题的消息保留约 12 小时；首次 `since=all` 只能拿到缓存里还在的消息。电脑长时间关机超过保留期，期间短信可能拿不到；需要长期留存应自建 ntfy 或使用付费/更长保留配置。
- 轮询不是推送，默认 15 秒延迟；可调 `ntfy.intervalMs`，但不要短于 1 秒。
- 公共话题没有鉴权，任何知道话题的人都能读或伪造。请用高熵话题或自建并启用 token。

## 6. DSH Host 插件

`index.js` 导出 `name = 'package-reminder'` 与 `apply(ctx, config)`。在 `ctx.effect` 中：

1. 可选启动 HTTP server（`config.http.enabled` 默认 `true`）；
2. 可选启动 ntfy poller（`config.ntfy.enabled` 默认 `false`，必须有 topic）；
3. 返回清理函数，DSH 卸载/停用时关闭 server 与 poller。

配置项：

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `stateDir` | `~/.dsh/state` | 状态目录 |
| `stateFile` | `<stateDir>/package-reminder.json` | 包裹状态 |
| `http.enabled` | `true` | 是否启动 HTTP |
| `http.host` | `127.0.0.1` | 监听地址；非回环必须 token |
| `http.port` | `17654` | 端口 |
| `http.token` | 空 | HTTP 鉴权 token |
| `ntfy.enabled` | `false` | 是否轮询 ntfy |
| `ntfy.baseUrl` | `https://ntfy.sh` | ntfy 服务地址 |
| `ntfy.topic` | 空 | 话题；启用时必填 |
| `ntfy.token` | 空 | ntfy Bearer token |
| `ntfy.intervalMs` | `15000` | 轮询间隔，>=1000 |
| `ntfy.since` | `all` | 首次游标 |
| `ntfy.stateFile` | `<stateDir>/package-reminder-ntfy.json` | 游标状态 |

环境变量兜底：`PACKAGE_REMINDER_TOKEN`、`PACKAGE_REMINDER_NTFY_TOKEN`。

当前没有 `inject`，也还没有注册任何 DSH IM 服务；因此插件只写状态，不会发提醒。`cordis.patch.yml` 是 bundle 配置模板。阶段 1 未实际安装进 DSH 配置；仓库测试只验证了 `apply` 在模拟 `ctx` 下启动 HTTP、响应入库。

## 7. 阶段 2 的接口位置

后续接提醒时，建议只做一个小改动，不要把解析/存储逻辑复制到发送端：

1. 读取 `store.summary()` 或 `store.list({ status: 'pending' })`；
2. 在“要提醒”的时机（例如用户明确设定的时间，或未来接入定位后）取待取列表；
3. 通过 DSH IM（例如 `ctx.dshIm.send(...)`，参考本工作区的 `dsh-battery-monitor`）发送一条包含取件码与取件点的消息；
4. 发送成功/失败与“提醒过哪些包裹”需要另存提醒状态，避免重复轰炸；
5. 定位、地理围栏、Tailscale 自启各自是独立能力，不应和本插件绑死。

阶段 1 不实现这些；本文只预留接口方向。

## 8. 已知边界

- 只支持当前见过的短信模板；新模板可能被判定为“未匹配”。
- 只按 `location + pickupCode` 去重；同一取件码在不同短信中被解析成不同取件点名称时不会合并。
- 不自动判断“已取走”；需要手动执行 `mark-picked`。
- 不发送任何 QQ/IM 消息、不响铃、不按时间/位置触发。
- 无重试队列、无死信；HTTP 失败由手机端转发器重试，ntfy 失败靠下一轮轮询。
- 未实现 TLS；HTTP 服务默认只在回环使用。跨网络请走 ntfy，或用 Tailscale 等加密通道。
- 状态文件含短信原文，请限制文件权限并避免提交到 Git。
