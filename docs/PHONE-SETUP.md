# 手机接入：SmsForwarder → 本插件

这份文档只解决一件事：**手机收到快递短信后，让本插件把它记进待取清单**。阶段 1 不发送 QQ/微信提醒，也不读取定位；验收标准是 `npm run list -- --status pending` 能看到包裹。

两条路线选一条即可：

| 路线 | 手机怎么发 | 电脑要求 | 适合 |
| --- | --- | --- | --- |
| A. ntfy 轮询（推荐先试） | SmsForwarder 把短信发到 ntfy.sh 的一个私有话题 | 能访问 `https://ntfy.sh` | 手机和电脑不在同一网络；不想每次开 Tailscale |
| B. HTTP 直连 | SmsForwarder 直接 POST 到电脑 | 手机能访问电脑的 IP（Tailscale / 局域网） | 想要最低延迟；愿意处理 Tailscale 或防火墙 |

两个路线可以同时配置，存储层会按取件码 + 取件点合并。

## 0. 先知道的风险

- 手机短信正文里有取件码、取件点，`package-reminder.json` 会保存 `rawText` 原文；不要把状态文件提交到 Git，也不要发到群里。
- ntfy.sh 的公共话题没有账号鉴权，**话题名相当于密码**。要使用 24–32 位随机串，不能包含姓名、学号、手机号、宿舍号、取件码。泄露后立即换话题。
- 公共 ntfy 只保留有限时间的消息；断网/关机超过保留期，期间短信可能丢。要严格不丢，应自建 ntfy 或用路线 B。
- 阶段 1 不提醒。`mark-picked` 之前的包裹会一直显示为待取，这是预期行为。

## 1. 准备电脑端

在项目目录打开终端（PowerShell 或 Git Bash 均可）：

```bash
cd D:\Users\22856\Desktop\DeepSeek-Harness\dsh-package-reminder
node --version    # 需要 >= 22
npm test          # 可选：先确认测试通过
```

### 路线 A：启动带 ntfy 轮询的服务

先按第 2 节创建话题并完成手机设置，再启动：

```bash
npm run serve -- --state ./tmp/phone-test-state.json --ntfy-topic <话题>
```

看到 `ntfy 轮询已启动` 后保持窗口开着。首次轮询会读取公共缓存中还在保留期的消息；之后每 15 秒拉一次。

- 状态文件放在 `tmp/phone-test-state.json`，试验阶段不碰正式状态。
- 如果同时在调试 HTTP，也可加 `--token <令牌>`；ntfy 路线不需要手机访问 HTTP。
- 想换轮询间隔：加 `--ntfy-interval 10000`（毫秒，>= 1000）。不要调得过短。

### 路线 B：启动 HTTP 服务

```bash
npm run serve -- --state ./tmp/phone-test-state.json --token <随机令牌> --host 0.0.0.0
```

- `--host 0.0.0.0` 才能被手机通过电脑 IP 访问。
- `--token` 必须设置；没有 token 时服务只接受本机回环请求，手机请求会得到 `403`。
- Windows 防火墙第一次会询问是否允许 Node.js 监听网络，选择允许（至少允许专用网络/Tailscale 网络）。
- 如果你只走 ntfy，不要用 `--host 0.0.0.0`，保持默认 `127.0.0.1` 即可。

## 2. 配置 SmsForwarder

下载安装最新版 [SmsForwarder](https://github.com/pppscn/SmsForwarder/releases)，按 App 提示授予短信、通知、后台运行等权限。Redmi/小米手机还要：

- 设置 → 应用设置 → SmsForwarder → 省电策略：无限制；
- 允许自启动、允许后台活动；
- 在多任务界面把 SmsForwarder 锁定；否则系统杀后台会漏短信。

### 2.1 创建 ntfy 话题（路线 A）

在电脑上生成一个随机话题，例如 PowerShell：

```powershell
[guid]::NewGuid().ToString('N')
```

得到 32 位十六进制字符串，例如 `4f1c...`。**只把它填进手机和本机配置，不要写进 Git、截图或聊天记录。**

自己快速验证 ntfy 能收到消息（把 `<话题>` 换掉）：

```bash
node -e "fetch('https://ntfy.sh/<话题>/json?poll=1&since=all').then(r=>r.text()).then(console.log)"
```

为空是正常的（群里还没有消息）。

### 2.2 新建发送通道

SmsForwarder → 发送通道 → 新增 → 选择 **Webhook**。

#### 路线 A：ntfy

| 字段 | 填写 |
| --- | --- |
| 名称 | `ntfy-package`（任意） |
| Webhook Server / URL | `https://ntfy.sh/`（**根地址**；不要填 `https://ntfy.sh/<话题>`） |
| 请求方式 | `POST` |
| Headers | `Content-Type: application/json`（若 App 已自动带 JSON 头可省略；自建 ntfy 需要访问控制时再加 `Authorization: Bearer <ntfy token>`） |
| 消息模板 | `{"topic":"<话题>","message":"{{SMS}}"}` |

说明：

- ntfy 的“整条消息 JSON 发布”接口要求 **POST 到根地址 `/`**，并且正文里必须有 `topic`；发到 `/topic` 时正文会被当成纯文本消息。参考 [ntfy Publish as JSON](https://docs.ntfy.sh/publish/#publish-as-json)。
- `{{SMS}}` 是当前版本 SmsForwarder 的短信内容变量；旧版本可能显示为 `[msg]`。以 App 里“变量标签”菜单插入的为准，不要自己猜。模板必须保持合法 JSON。
- 用 App 的“测试”按钮发一条测试短信，观察是否提示成功；如果 JSON 解析报错，优先检查模板里有没有多余的引号、换行，或是否把 `topic` 写成了固定的真实话题。

#### 路线 B：HTTP 直连

| 字段 | 填写 |
| --- | --- |
| 名称 | `dsh-package`（任意） |
| Webhook Server / URL | `http://<电脑地址>:17654/sms`，例如 `http://100.x.y.z:17654/sms`（Tailscale）或 `http://192.168.1.20:17654/sms`（局域网） |
| 请求方式 | `POST` |
| Headers | `Authorization: Bearer <随机令牌>`；`Content-Type: application/json` |
| 消息模板 | `{"text":"{{SMS}}"}` |

说明：

- 这里用作者自己的 HTTP 接口，不是 ntfy；请求正文直接给本插件解析。
- `{{SMS}}` / `[msg]` 按 SmsForwarder 版本选择，理由同上。
- 如果不想在模板里处理 JSON 转义，HTTP 接口也支持纯文本或表单请求，但 SmsForwarder 的 Webhook 通道固定按 JSON/表单模板发送，所以这里给 JSON 示例最省事。
- `--host 0.0.0.0` + 防火墙放行后才能从手机访问；Tailscale 地址要用 `tailscale ip -4` 查看。手机必须保持 Tailscale 连接。
- 在校园网 Wi-Fi 上直接用 `http://` 传 token 不安全；优先用 Tailscale，或只在可信局域网使用。

### 2.3 新建转发规则

SmsForwarder → 转发规则 → 新增：

| 字段 | 建议 |
| --- | --- |
| 名称 | `快递取件短信` |
| 匹配字段 | 短信内容 |
| 匹配模式 | 正则匹配 |
| 匹配内容 | `取件|快递` |
| 发送通道 | 第 2.2 节建的通道 |
| 启用自定义模板 | 先**不启用**（让 `{{SMS}}` 取短信原文；不同版本对两项组合的值可能不同） |

只匹配“包含 取件”也可以，但可能漏掉只写“快递到了”的模板；`取件|快递` 更宽，误转的广告会由本插件的解析器过滤。若你不想把验证码等其他短信发到 ntfy，可把规则收窄成“包含 取件”。

### 2.4 测试

1. 在 SmsForwarder 中对该规则点“测试”，或让朋友发一条带“取件”的测试短信（不要用真实取件码）。
2. 回到电脑终端，等待最多 15 秒，然后执行：

```bash
npm run list -- --state ./tmp/phone-test-state.json --status pending
```

能看到 `pickupCode`、`location` 就说明入库成功。也可以直接运行：

```bash
npm run list -- --state ./tmp/phone-test-state.json
```

查看全部记录。

3. 再发一条重复测试短信，确认 `duplicateCount` 增长而不是多出一条包裹。
4. 手动标记已取：

```bash
npm run pick -- --state ./tmp/phone-test-state.json <取件码或 id>
npm run list -- --state ./tmp/phone-test-state.json --status picked_up
```

## 3. 让服务长期运行

### 3.1 用 DSH 插件（推荐，但阶段 1 不自动安装）

在本仓库的 `cordis.patch.yml` 中填好配置，然后按你的 DSH 插件安装方式加载；阶段 1 **不会自动写入 DSH 配置**。最小配置：

```yaml
- insert:
    - id: package-reminder
      name: 'dsh-package-reminder'
      config:
        http:
          enabled: false
          host: '127.0.0.1'
          port: 17654
          token: ''
        ntfy:
          enabled: true
          baseUrl: 'https://ntfy.sh'
          topic: '<随机话题>'
          token: ''
          intervalMs: 15000
```

`http.enabled: false` 表示这次只用 ntfy；`ntfy.enabled: true` 且 topic 非空才会启动轮询。状态默认写到 `~/.dsh/state/package-reminder.json`。装完重启 DSH 后用 `npm run list -- --state <你的状态文件>` 验证。由于当前未安装、未做真实 DSH 重启联调，**以独立服务跑通为准**。

### 3.2 独立服务 + 开机启动（未内置）

`npm run serve` 本身不会开机自启。可以先在“任务计划程序”里创建登录时启动的任务，命令是：

```text
node D:\Users\22856\Desktop\DeepSeek-Harness\dsh-package-reminder\scripts\serve.mjs --ntfy-topic <话题> --state <状态文件路径>
```

工作目录设为 `dsh-package-reminder`。开机自启和隐藏窗口脚本属于后续工作，本仓库不包含；没有配置时重启电脑后需要手动再开服务。

## 4. 排查

| 现象 | 先查什么 | 处理 |
| --- | --- | --- |
| 手机“测试”成功，但 `list` 一直是空的 | 话题是否一致；服务是否在跑；等待 15 秒 | 在电脑上 `node -e "fetch('https://ntfy.sh/<话题>/json?poll=1&since=all')..."` 看 ntfy 里有没有消息；检查状态文件路径是不是同一个 |
| `list` 有原始包裹但 `pickupCode` 不对 | 短信模板是否在本仓库的支持范围 | 用 `npm run ingest -- "<短信原文>"` 单独测解析；不支持就把脱敏后的模板加入 `lib/sms-parser.js` 并补测试 |
| ntfy 提示 JSON 解析失败 | 消息模板是否被改坏 | 必须 POST 根地址 `https://ntfy.sh/`，正文为 `{"topic":"...","message":"..."}`；确认没有把短信内容直接拼在 JSON 外面 |
| 短信里有英文双引号/换行导致 JSON 失败 | SmsForwarder 的模板是字符串替换，不一定自动做 JSON 转义 | 先用路线 B 的 HTTP 接口；或让 SmsForwarder 的自定义模板/正则替换先去掉换行和英文双引号 |
| HTTP 返回 `401` | token 是否一致 | 检查 `Authorization: Bearer <token>` 是否完整，或 `?token=`；不要把 token 发到日志 |
| HTTP 返回 `403` | 非回环访问没有 token | 服务加 `--token`；手机请求必须带鉴权头 |
| HTTP 返回 `404` | 路径是不是 `/sms` 或 `/` | 改成 `http://<电脑>:17654/sms` |
| 手机连不上电脑 | Tailscale/局域网、电脑 IP、防火墙、手机是否开了 VPN | 先在手机浏览器访问 `http://<电脑地址>:17654/health`；不行就检查防火墙和监听地址 `0.0.0.0` |
| 服务重启后又重复提醒/重复入库 | 状态文件不是同一个 | 检查 `--state` 是否固定；不要每次换路径 |
| 轮询报网络错误 | 电脑是否能访问 `ntfy.sh`；代理/证书 | 用浏览器或 `node -e fetch(...)` 验证；错误只记录日志，下一轮会重试 |

## 5. 验收清单（阶段 1）

- [ ] SmsForwarder 规则已启用，测试短信能发到 ntfy 或本机 HTTP；
- [ ] `npm run list --status pending` 能看到测试包裹的取件码和取件点；
- [ ] 重复短信不新增包裹；
- [ ] `npm run pick` 后状态变为 `picked_up`；
- [ ] 状态文件没有进入 Git；
- [ ] 没有出现 QQ/微信提醒（阶段 1 本来就没有）。

## 6. 参考

- [ntfy：Publish as JSON](https://docs.ntfy.sh/publish/#publish-as-json)
- [ntfy：消息保留/限制](https://docs.ntfy.sh/publish/#limitations)
- [SmsForwarder Wiki：常见问题与变量标签](https://github.com/pppscn/SmsForwarder/wiki/%E3%80%90%E5%BF%85%E8%AF%BB%E3%80%91%E5%B8%B8%E8%A7%81%E9%97%AE%E9%A2%98)
