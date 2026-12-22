# dsh-package-reminder

把快递取件短信整理成一份持久化的“待取包裹”清单。它是 DeepSeek Harness（DSH）的本地插件，也可以作为独立 Node 服务运行。

> **当前是阶段 1**：只做短信接收、解析、去重、持久化与查询。**不发 QQ 提醒、不读取手机定位、不做定时任务**；也尚未安装到 DSH 配置中。阶段 2 再在现有状态上接提醒。

## 为什么先做这一阶段

完整的想法是“回到宿舍前，机器人主动提醒取快递”。直接做“宿舍门口前提醒”依赖手机定位、地理围栏和后台保活，误差、耗电和误报都不好控。因此先把最确定、最不依赖手机权限的部分做扎实：

1. 取件短信到达后，静默写入待取清单；
2. 同一个包裹的重复短信合并，不重复占位；
3. 取走后可以手动标记，历史记录保留；
4. 后面接 QQ/微信提醒时，只需要读这份状态，不用重做输入。

## 当前能力

| 能力 | 状态 |
| --- | --- |
| 快递短信解析（取件码、取件点、快递公司、运单尾号） | 已实现 |
| 同一取件码/取件点去重、同进程并发写入保护、48 小时内重开判断 | 已实现 |
| HTTP Webhook 入库（JSON / 表单 / 纯文本） | 已实现 |
| ntfy 话题轮询入库（无需 Tailscale） | 已实现 |
| 待取列表、按取件码/ID 标记已取 CLI | 已实现 |
| DSH Host 插件接入（`apply` + `cordis.patch.yml`） | 已实现，未安装 |
| QQ / DSH IM 主动提醒 | **未实现**（阶段 2） |
| 手机定位 / 回宿舍前提醒 | **未实现**，不在阶段 1 |
| 自动判断“已经取走” | 未实现；目前手动标记 |
| Tailscale 开机自启 | 未实现，也不作为默认路线 |

## 数据流

```text
手机收到快递短信
  ├─ SmsForwarder → HTTP POST /sms（本机 / 局域网 / Tailscale）
  └─ SmsForwarder → ntfy 话题 → 本机定时轮询
                         ↓
             sms-parser → package-store
                         ↓
      ~/.dsh/state/package-reminder.json
                         ↓
          CLI 查询 / 标记已取（阶段 2 再接提醒）
```

两种输入可以同时启用；同一个包裹会由存储层合并。

## 快速开始（本地，不安装）

要求 Node.js >= 22。

```bash
# 1. 跑测试
npm test

# 2. 启动本地 HTTP 入口（状态放在当前目录，便于试验）
npm run serve -- --state ./tmp/dev-state.json --token dev-secret

# 3. 模拟一条取件短信
curl -sS http://127.0.0.1:17654/sms \
  -H "Authorization: Bearer dev-secret" \
  -H "Content-Type: application/json" \
  -d '{"text":"【中通快递】您有1个快递到了，请凭6-2-2228到校园服务中心取件，咨询电话18819277160。"}'

# 4. 查询与标记
npm run list -- --state ./tmp/dev-state.json --status pending
npm run pick -- --state ./tmp/dev-state.json 6-2-2228
```

也可以不启动服务，直接把一条短信喂给命令行：

```bash
npm run ingest -- --state ./tmp/dev-state.json "【圆通快递】请凭502-1-1234到华南理工大学北区菜鸟驿站取件，联系电话13800138000。"
```

`npm test` 在受限沙箱中会跳过“派生 Node 子进程”的 CLI 测试；普通终端可单独运行 `npm run test:cli` 完整验证 CLI。

## 两种手机接入方式

### 路线 A（推荐）：ntfy 轮询

手机上的 SmsForwarder 把短信 POST 到 ntfy 话题，电脑上的本插件定时拉取；**不需要手机和电脑在同一网络，也不需要 Tailscale**。

- 手机端：SmsForwarder → Webhook → **`https://ntfy.sh/`**（根地址，不是 `/<topic>`）；消息模板用 `{"topic":"<topic>","message":"{{SMS}}"}`。`{{SMS}}` 是当前版本的短信内容变量，旧版本可能是 `[msg]`，以 App 内“变量标签”为准。消息模板必须是合法 JSON，且 topic 必须写在正文里。
- 电脑端：把 `ntfy.enabled` 设为 `true` 并填写 `ntfy.topic`，或独立运行 `npm run serve -- --ntfy-topic <topic>`。
- ntfy 的轮询接口是一次普通 HTTPS GET；DSH 插件 15 秒拉一次，首次会读取公共缓存中尚在保留期的消息。

**隐私警告**：ntfy.sh 的公共话题没有访问控制，知道话题名的人就能读取和伪造消息。话题名必须用高熵随机串，不能包含姓名、学号、手机号或宿舍号；不要把话题写进公开仓库或截图。短信正文含有取件码，**不要使用 `sms`、`home`、`package` 这类可猜话题**。更稳妥的做法是自建 ntfy 并启用访问令牌（插件支持 `ntfy.baseUrl` 与 `ntfy.token`）。

详细步骤（含 SmsForwarder 配置、测试和排查）见 [docs/PHONE-SETUP.md](docs/PHONE-SETUP.md)。

### 路线 B：HTTP Webhook 直连

手机能访问电脑时，SmsForwarder 直接把短信 POST 到 `http://<电脑地址>:17654/sms`。

- 默认只监听 `127.0.0.1`，手机访问不到；需要把 `http.host` 改成 `0.0.0.0` 或 Tailscale 地址，并设置 `http.token`。
- 非回环来源必须带 token；支持 `Authorization: Bearer <token>`、`X-Webhook-Token`，或 `?token=<token>`。token 为空时只接受本机回环请求。
- 这条路线需要 Tailscale、局域网或端口转发；如果 Tailscale 每次都要手动开，建议直接用路线 A，或另行配置 Tailscale 开机自启。

## 在 DSH 中启用

仓库根目录的 `cordis.patch.yml` 是 Host 插件配置模板：

```yaml
- insert:
    - id: package-reminder
      name: 'dsh-package-reminder'
      config:
        http:
          enabled: true
          host: '127.0.0.1'
          port: 17654
          token: ''
        ntfy:
          enabled: false
          baseUrl: 'https://ntfy.sh'
          topic: ''
          token: ''
          intervalMs: 15000
```

说明：

- 阶段 1 **不随本仓库自动安装**；需要用 DSH 的插件安装/配置方式加载，重启 DSH 后生效。
- 默认启用本机 HTTP、关闭 ntfy；使用 ntfy 时把 `ntfy.enabled` 打开并填话题。
- 状态文件默认：
  - `~/.dsh/state/package-reminder.json`
  - `~/.dsh/state/package-reminder-ntfy.json`（ntfy 游标）
- token 可以用配置项，也可以用环境变量 `PACKAGE_REMINDER_TOKEN` / `PACKAGE_REMINDER_NTFY_TOKEN`。
- 目前**没有**读取 `dshIm` 或 QQ 配置，因此不会主动发消息。

## 状态与安全

`package-reminder.json` 保存包裹记录，其中 `rawText` 是收到的短信原文（含取件码），`address` 可能包含取件点地址。请把它当作个人数据：

- 不要提交 `tmp/`、`state/` 或任何状态文件到 Git；仓库的 `.gitignore` 已排除常见状态路径。
- 如果使用公共 ntfy 话题，请假定消息会被缓存至少 12 小时且可被话题知情者读取。
- 仓库内的样例全部是脱敏合成短信，见 `test/fixtures/synthetic-sms.json`；真实短信不会进入仓库。

## 命令速查

```bash
npm test                         # 单元/集成测试
npm run test:cli                 # 单独跑 CLI 子进程测试（普通终端）
npm run check                    # 所有入口文件的语法检查
npm run serve -- --help          # 独立服务帮助
npm run ingest -- --stdin        # 从标准输入入库一条短信
npm run list -- --status pending # 查看待取
npm run pick -- 6-2-2228         # 标记已取
```

独立服务还支持 `--host`、`--port`、`--token`、`--ntfy-topic`、`--ntfy-base-url`、`--ntfy-token`、`--ntfy-interval`、`--ntfy-state`、`--state`，以及对应的 `PACKAGE_REMINDER_*` 环境变量。

## 文档

- [docs/PHONE-SETUP.md](docs/PHONE-SETUP.md)：手机端 SmsForwarder / ntfy / HTTP 配置、联调与排查
- [docs/DETAIL.md](docs/DETAIL.md)：解析规则、状态模型、HTTP API、ntfy 协议、DSH 插件配置与阶段 2 接口

## 许可

[MIT](LICENSE)
