# dsh-session-webhook

**给你的 DSH 会话一个收信地址：一条 URL，一条消息，恰好投进一个会话。**

> A DSH (DeepSeek Harness) plugin that gives each session named, revocable inbound webhook
> endpoints: one URL delivers one message into exactly one session.

[![npm](https://img.shields.io/npm/v/dsh-session-webhook)](https://www.npmjs.com/package/dsh-session-webhook)
[![license](https://img.shields.io/npm/l/dsh-session-webhook)](./LICENSE)
[![node](https://img.shields.io/node/v/dsh-session-webhook)](./package.json)
[![GitHub stars](https://img.shields.io/github/stars/lightrabbit/dsh-session-webhook?style=social)](https://github.com/lightrabbit/dsh-session-webhook)

![投递进会话的消息渲染成触发卡](docs/assets/screenshot-trigger-card.png)

外部脚本、CI、监控系统拿到一条 URL，`POST` 一段文本，消息就出现在**你正在用的那个会话**里——
agent 立刻能看到、能接着干活。不用写业务插件，不用轮询，不用把会话 id 塞进请求体。

## 功能

- **URL 即会话**：令牌放进 URL 里寻址，持有链接 = 能向这一个会话投递；泄露一条链接只损失一个会话
- **可命名、可吊销**：一个会话可挂多条端点（`github-notify`、`gitlab-ci`…），停用 / 改名 / 删除即时生效
- **两种端点格式**：`envelope`（固定 JSON 契约）与 `raw`（任意 content-type 原样落盘，接 GitHub / Slack 这类载荷不可控的调用方）
- **三种投递模式**：`steer` 插话 / `queue` 排队 / `passive` 静默进上下文
- **幂等与限流**：`idempotencyKey` 去重、每端点每分钟限额、请求体上限可配
- **agent 自助**：agent 有工具能给自己的会话建 / 查 / 撤端点——但永远拿不到完整 URL，也碰不了别人的会话

## 30 秒上手

**1. 安装**（npm 包内置构建产物，无构建步骤）：

```bash
dsh plugin --profile web add dsh-session-webhook
systemctl restart dsh-web.service   # Host 进程重启后加载新代码
```

**2. 建端点**：侧边栏会话行的「⋯」菜单 → **Webhook 端点…** → 新建，起个名字（如 `github-notify`）。
完整 URL 写到本机文件 `$DSH_HOME/session-webhook/urls/<hookId>.url`，界面上只显示打码地址。

![端点管理弹层](docs/assets/screenshot-endpoints-dialog.png)

**3. 投递一条消息**：

```bash
curl -X POST -H 'Content-Type: application/json' \
  -d '{"text":"部署完成：v1.2.3 已上线","mode":"steer","source":"ci"}' \
  "$(cat "$DSH_HOME/session-webhook/urls/<hookId>.url")"
```

会话里立刻出现一张触发卡（见本文顶部截图），agent 在下一步就能读到它。

## 和官方 `@deepseek-ai/dsh-webhook` 的区别

| | 官方 dsh-webhook | 本插件 |
|---|---|---|
| 语义 | 验签入站事件 → **新建**一个根会话 | 入站 URL → 投递进**已有**会话 |
| 类比 | 来一封信就新开一个窗口 | 给正在进行的对话投信 |
| 交付 | fire-and-forget | 端点注册表 + 幂等键 + 限流，可吊销 |
| 适用 | GitHub PR 自动开评审会话等 | 给长跑中的 agent 喂通知、事件、告警 |

两者语义互补，可以共存。

## 端点格式速览

| | `envelope`（默认） | `raw` |
|---|---|---|
| 请求体 | 固定 JSON：`{text, source?, mode?, idempotencyKey?}` | 任意 content-type、任意 schema |
| 适用 | 自己的脚本 / CI | GitHub、Slack 等载荷格式不可控的调用方 |
| 消息形态 | `text` 直接成为消息正文 | 收到含文件路径的通知，载荷原样落盘，agent 按需用 jq 读取 |

完整契约（响应字段、GET 自述端点、错误码表、raw 落盘布局）见 [docs/API.md](docs/API.md)。

## 配置

零配置可用：默认挂在 `/api/session-webhook`，入口地址自动取 Host 监听地址。只有反代 / 多入口场景才需要显式配置：

```yaml
- id: dsh-session-webhook
  config:
    publicBaseUrls:
      direct: http://127.0.0.1:3080
      proxy: https://dsh.example.com/dsh
    defaultBase: direct
```

全部字段、三层配置优先级、设置页与 urlFile 细节见 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)。

## 安全模型

- **寻址即授权**：投递体里没有任何路由信息；令牌只出现在 URL 与本机 urlFile 里（目录 0700、文件 0600）
- **完整 URL 不进模型上下文**：agent 工具与界面只给打码地址，模型念不出链接
- **agent 只能管自己会话的端点**，且撤不掉界面上创建的端点
- **吊销 = 删一条端点**，即时生效，泄露半径只有那一个会话

完整的威胁模型与运维约束见 [docs/SECURITY.md](docs/SECURITY.md)。

## FAQ

**消息投进来之后会发生什么？**
按投递时指定的模式：`steer` 在 agent 下一步边界插话（会话空闲则立即开一轮）、`queue` 排进下一轮、`passive` 只进上下文不唤醒。目标会话不在内存里时会先冷恢复再投递。

**端点 URL 会被 agent 看到吗？**
不会。完整 URL 只写进本机 urlFile 给你和外部脚本读；agent 工具与界面上只有 `si_Orn8…qjTg` 这样的打码地址。

**GitHub webhook 的载荷不是固定 JSON 怎么办？**
建端点时选 `raw` 格式：接受任何 content-type，载荷原样存盘，agent 收到带文件路径的通知后自行解析。

**URL 泄露了怎么办？**
侧边栏会话行的「⋯」菜单 → Webhook 端点… 里删除那条端点即可，立即失效，影响范围只有那一个会话。

**能用它在事件到来时自动开新会话吗？**
不能，本插件只向**已有**会话投递。「事件 → 自动建会话」请用官方 `@deepseek-ai/dsh-webhook`。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/API.md](docs/API.md) | 端点契约、错误码、管理面 RPC |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | 命名入口、三层配置、urlFile、设置页 |
| [docs/SECURITY.md](docs/SECURITY.md) | 威胁模型、存储与文件权限 |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 从源码构建、发布流程 |
| [docs/TOOL-CONTRACT.md](docs/TOOL-CONTRACT.md) | agent 工具的输入 / 输出 schema 与错误 `details` 口径 |
| [docs/DESIGN.md](docs/DESIGN.md) | 设计决策与取舍记录 |
| [docs/MIGRATION-v0.2-to-v0.3.md](docs/MIGRATION-v0.2-to-v0.3.md) | 从 v0.2.x 升级的迁移指南 |
| [docs/RELEASING.md](docs/RELEASING.md) | 维护者发布流程（签名 tag + 人工审批） |

## License

[MIT](./LICENSE)

---

如果这个插件帮到了你，欢迎到 [GitHub](https://github.com/lightrabbit/dsh-session-webhook) 点个 Star ⭐ —— 它是对维护最直接的反馈。
