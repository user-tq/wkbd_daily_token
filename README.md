# wkbd_daily_token

WorkBuddy 多账号「每日签到 + 额度汇总反代」单机服务。

- **不依赖 DSH**，纯 Node.js 运行，只有一个依赖 `undici`
- 输入多个 WorkBuddy 账号的 `refreshToken`，自动续期、自动每日签到
- 对外暴露 OpenAI 兼容接口（`/v1/chat/completions`），多个账号的额度在这里汇总
- 一个账号额度耗尽 / 429 / 登录失效时，自动切到下一个账号
- 默认只监听 `127.0.0.1`，按局域网使用设计

> 非官方项目。用的是你自己账号的登录态，调用的是 WorkBuddy 官方接口。自动化签到与多账号轮换存在平台条款与风控风险，请自行评估，不要用于对外售卖额度。

---

## 1. 运行条件

| 项 | 要求 |
|---|---|
| Node.js | **≥ 22**（用到原生 `fetch`、`AbortSignal.any`） |
| 系统 | Windows / macOS / Linux 均可 |
| 网络 | 能直连 `www.workbuddy.ai`；如需代理，见下文 `proxyUrl` |
| 账号 | WorkBuddy 国际版（`workbuddy.ai`）或国内版（`workbuddy.cn`），每个账号需要一份 `refreshToken` |

```bash
npm install
```

---

## 2. 快速开始

```bash
git clone https://github.com/user-tq/wkbd_daily_token.git
cd wkbd_daily_token
npm install

cp example.config.json ~/.wkbd/config.json
# 编辑 ~/.wkbd/config.json：填入每个账号的 refreshToken，并改掉 apiKey
node src/index.mjs
```

启动后：

```
http://127.0.0.1:7890/health
http://127.0.0.1:7890/v1/models
http://127.0.0.1:7890/v1/chat/completions
```

只跑一次签到、不启动网关：

```bash
node src/index.mjs --checkin-once
```

---

## 3. 配置

配置文件查找顺序（第一个存在的生效）：

1. `--config=/path/to/config.json` 指定的路径
2. 环境变量 `WKBD_CONFIG`
3. 当前目录 `config.wkbd.json` → `wkbd.config.json` → `wkbd_daily_token.json`
4. `~/.wkbd/config.json`（不存在时自动生成默认配置）

### 3.1 顶层结构

```json
{
  "server":    { "...": "见 3.2" },
  "scheduler": { "...": "见 3.3" },
  "dataDir":   null,
  "accounts":  [ "...见 3.4" ]
}
```

`dataDir` 默认 `~/.wkbd/data`，用来存续期后的新 token（`accounts.json`，权限 `0600`）。

### 3.2 `server`

| 字段 | 默认 | 说明 |
|---|---|---|
| `host` | `127.0.0.1` | 局域网访问改成 `0.0.0.0` |
| `port` | `7890` | 监听端口 |
| `apiKey` | `null` | 非空时，除 `/health` 外所有请求都要带 `Authorization: Bearer <apiKey>`；留空等于局域网内无鉴权 |

### 3.3 `scheduler`

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否启用自动签到 |
| `defaultHour` / `defaultMinute` | `10` / `0` | 账号未单独配置时使用的签到时刻（`scheduler.timezone` 时区） |
| `jitterMinutes` | `30` | 在目标时刻前后随机偏移的分钟数，用于错峰 |
| `timezone` | `Asia/Shanghai` | 判断“今天”和触发时刻用的时区 |
| `retryMinutes` | `30` | 签到失败后的重试间隔 |
| `startupCheckin` | `true` | 启动时先补跑一轮（当天已领过会自动跳过） |

### 3.4 `accounts[]`

```json
{
  "id": "wb-intl-01",
  "label": "WorkBuddy AI · 账号 01",
  "edition": "ai",
  "domain": "www.workbuddy.ai",
  "principal": "",
  "refreshToken": "……",
  "accessToken": "",
  "expiresAtMs": null,
  "proxyUrl": null,
  "checkin": { "enabled": true, "hour": 10, "minute": 15, "jitterMinutes": 25 }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | ✅ | 唯一标识，会出现在模型 ID 前缀里，建议用字母数字和 `-` |
| `label` | — | 仅用于日志展示 |
| `edition` | ✅ | `ai` = 国际版，`cn` = 国内版 |
| `domain` | — | 默认 `www.workbuddy.ai` / `www.workbuddy.cn`；一般不用改 |
| `principal` | — | 账号 uid，用于请求头 `X-User-Id`；留空也能跑，建议填 |
| `refreshToken` | ✅ | 续期凭据，见第 4 节 |
| `accessToken` | — | 可留空，首次请求会自动用 `refreshToken` 换 |
| `expiresAtMs` | — | accessToken 过期时间（毫秒）；快到期时自动续期 |
| `proxyUrl` | — | 这个账号专属的出口代理，如 `http://user:pass@host:8080`、`socks5://host:1080` |
| `checkin.enabled` | — | 默认 `true` |
| `checkin.hour` / `minute` | — | 该账号的签到时刻，默认继承 `scheduler` |
| `checkin.jitterMinutes` | — | 该账号的错峰范围 |

`proxyUrl` 是**按账号生效**的：不同账号可以走不同出口 IP，不用改全局 `HTTPS_PROXY`。不填则跟随系统/环境变量代理。

---

## 4. 怎么拿到 refreshToken

`refreshToken` 就是账号钥匙，WorkBuddy 客户端把它存在登录档案里（国际版是 `workbuddy-desktop-ai.info`，国内版是 `workbuddy-desktop.info`），字段是 `auth.refreshToken`，**AES-256-GCM 信封加密，解密密钥只在运行中的客户端进程内存里**，所以单纯复制文件没法用。

可用的三种做法（任选其一）：

1. **借用现成工具导出**：例如 `dsh-credit-hub` 的 WorkBuddy 账号导出、或 `workbuddy-bridge` 这类读取客户端登录态的项目，导出的 JSON 里就有 `refreshToken`。
2. **抓一次刷新请求**：在客户端登录状态下抓包，看 `POST /v2/plugin/auth/token/refresh` 的响应，里面的 `refreshToken` 就是最新的。
3. **从客户端进程内存取密钥再解密**：需要以 `ELECTRON_RUN_AS_NODE=1` 拉起客户端可执行文件读取私有密钥，属于进阶操作。

拿到之后填进配置即可。**后续续期不需要你管**：每次刷新服务端都会下发新的 `refreshToken`，程序会把它写回 `~/.wkbd/data/accounts.json`。

只有这几种情况需要重新取 token：你在客户端主动退出登录、改密码、或账号被风控踢下线。

---

## 5. 签到行为

对每个启用的账号，在 `checkin` 指定的时刻（± `jitterMinutes`）执行：

1. **续期**：accessToken 缺失或距过期不足 1 小时 → 用 `refreshToken` 换新的
2. **前置查询**：`checkin-activity-status`，读今天是否已领、活动是否开启
3. **领取**：未领取才发 `daily-checkin`；服务端返回 `10001`（今天已领）按成功处理，天然幂等
4. **失败重试**：按 `retryMinutes` 间隔重试，不重复提交

当天已经领过的账号，启动补跑时会直接跳过，不会重复请求。

---

## 6. 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/health` | 存活与账号数量，**不需要**鉴权 |
| `GET` | `/v1/models` | 用第一个启用账号的目录，返回 `<account-id>/<model-id>` |
| `POST` | `/v1/chat/completions` | OpenAI 兼容；流式透传；多账号自动切换 |

### 模型 ID 规则

- `wb-intl-01/glm-5.3` —— 固定用 `wb-intl-01` 这个账号，实际发给上游的模型是 `glm-5.3`
- `glm-5.3` —— 不带前缀，按配置顺序轮询可用账号，失败自动切下一个

### 失败切换

上游返回以下情况时会换下一个账号重试，全部用完才返回错误：

| 判定 | 触发条件 |
|---|---|
| 额度耗尽 | HTTP 402，或响应体出现 `insufficient credit` / `积分不足` / `额度用尽` 等 |
| 限流 | HTTP 429 |
| 登录失效 | `Offline user session not found`、业务码 `12153`，账号会被标记为死号 |
| 服务端错误 | HTTP 5xx |

会话失效的账号不会自动重登，需要你更新 `refreshToken` 后重启；其它账号不受影响。

---

## 7. 接入 OpenCode / 其它客户端

任何支持 OpenAI 兼容协议的客户端都能接：

```
Base URL : http://<服务端局域网IP>:7890/v1
API Key  : 配置里的 server.apiKey
Model    : wb-intl-01/glm-5.3   （或任意前缀为账号 id 的模型）
```

OpenCode 的 `opencode.json` 示例：

```json
{
  "provider": {
    "wkbd": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "WorkBuddy Pool",
      "options": {
        "baseURL": "http://192.168.1.10:7890/v1",
        "apiKey": "你的 apiKey"
      },
      "models": {
        "wb-intl-01/glm-5.3": { "name": "GLM-5.3 (01)" },
        "wb-intl-02/glm-5.3": { "name": "GLM-5.3 (02)" }
      }
    }
  }
}
```

注意事项：

- 上游协议只支持流式，网关会把请求体里的 `stream` 强制设为 `true`，客户端按 SSE 解析即可
- `max_completion_tokens` 会被改写成 `max_tokens`
- `role: developer` 会被改写成 `role: system`

---

## 8. 局域网部署

把 `server.host` 改成 `0.0.0.0` 并设置足够长的 `apiKey`，然后用系统防火墙只放行你的内网网段。

想在公司签到、回家里用，最省事的是把两台机器拉进同一个加密网络（Tailscale / ZeroTier），网关继续只监听 `127.0.0.1` 或内网地址，**不要直接暴露到公网**——这套服务没有做公网加固，`apiKey` 泄露等于额度被别人刷。

Linux 常驻（systemd 用户单元）：

```ini
[Unit]
Description=wkbd_daily_token
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/wkbd_daily_token
ExecStart=/usr/bin/node /opt/wkbd_daily_token/src/index.mjs
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Windows 用「任务计划程序」建一个登录时触发的任务，程序填 `node.exe`，参数填 `src\index.mjs`，起始位置填项目目录。

---

## 9. 目录结构

```
src/
  index.mjs      入口：加载配置、启动网关与调度器、CLI 模式
  config.mjs     配置读取/默认值/账号归一化
  workbuddy.mjs  上游协议：续期、签到状态、领取、余额、模型目录、聊天透传、错误分类
  scheduler.mjs  每账号时间窗 + 错峰 + 启动补跑 + 失败重试
  gateway.mjs    HTTP 网关与多账号故障切换
  logger.mjs     轻量日志（对象字段脱敏）
example.config.json
```

数据目录 `~/.wkbd/data/`：

- `accounts.json`：续期后的 token（`0600`），不要提交到仓库

---

## 10. 常见问题

| 现象 | 原因与处理 |
|---|---|
| `/v1/chat/completions` 返回 `All accounts failed` | 所有账号都不可用：额度耗尽、登录失效或网络不通，看日志里每个账号的具体 `kind` |
| 日志出现 `session dead` | 该账号登录态被踢，需重新获取 `refreshToken` |
| 签到日志 `already confirmed claimed` | 今天已经领过，正常 |
| 签到日志 `activity not available` | 官方活动未开启，不是错误 |
| `401 Unauthorized` | 客户端的 `apiKey` 和配置不一致 |
| 端口被占用 | 改 `server.port`，或先停掉占用 7890 的进程 |
| 想看得更细 | `WKBD_LOG_LEVEL=debug node src/index.mjs` |

---

## 11. 协议来源与致谢

上游端点与错误分类参考了 [spdw666/dsh-credit-hub](https://github.com/spdw666/dsh-credit-hub)（MIT）中的 WorkBuddy 适配实现，本项目为独立实现，不包含其源码。

---

## 12. License

MIT
