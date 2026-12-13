# dsh-session-webhook 工具设计说明（供下游项目对接）

> 面向「要在别的项目里用这个插件」的读者。本文只讲**契约**：有哪些工具、参数怎么填、返回什么、
> 什么会失败、失败后怎么办。实现细节见 `docs/DESIGN.md`。
> 版本：`dsh-session-webhook@0.3.10`，2026-12-11。v0.3 破坏性变更（改名）见
> [MIGRATION-v0.2-to-v0.3.md](MIGRATION-v0.2-to-v0.3.md)。

## 0. 一句话

给每个会话**命名、可撤销的入站 webhook 端点**：外部脚本拿到一条 URL，`POST` 一段文本，
就能把一条消息投进指定会话。URL 即寻址——投递体里**没有** `sessionId`。

```
外部脚本 ──POST──> /api/session-webhook/hooks/si_xxxx  ──> 目标会话（steer/queue/passive）
```

## 1. 三个 agent 工具

模型侧可用的全部工具，只有三个。**没有 `sessionId` 参数**——会话一律取调用方自己的
`exec.agent.id`，跨会话操作在签名上就不存在（不是默认关，是没有）。

### 1.1 `session_webhook_create`

为**当前会话**创建一条入站端点，并把完整 URL 写到本机 urlFile。

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `name` | string | ✅ | 端点名，当前会话内唯一。会成为消息标签与 urlFile 文件名的一部分 |
| `tags` | string[] | — | 最多 6 个，仅用于列表过滤与可读性 |
| `mode` | `steer`\|`queue`\|`passive` | — | 端点默认投递模式，缺省 `steer`（raw 端点也能在 URL 上用 `?mode=` 每次覆盖） |
| `format` | `envelope`\|`raw` | — | 端点格式，缺省 `envelope`。raw：任意 content-type/body 原样落盘，会话收到含文件路径的事件通知（GitHub/Slack 等固定 schema 调用方用） |
| `maxBodyBytes` | integer | — | 该端点自己的请求体上限（字节），≥1024 且 ≤全局上限；缺省跟随全局。要更大先让管理员抬全局 |
| `reuse` | boolean | — | 同名已存在时是否直接复用（默认 `false` → 报 `name-taken`） |

返回：`{ created, endpoint{...}, defaultBase, urlFiles }`
- `created: true` = 新建；`created: false` = 命中 `reuse` 复用（**不会**修改已有端点的配置）
- `endpoint` 含 `format` 与（有覆盖时的）`maxBodyBytes`
- `urlFiles` 是 `{ 入口名: 绝对路径 }`，把文件内容交给外部脚本即可投递
- **不返回完整 URL**，只给 `maskedUrl`（前 4 后 4 字符）

### 1.2 `session_webhook_list`

**无参数。** 列出当前会话的全部端点（**包括 Web 界面里创建的**）。

每条返回：`id / name / tags / mode / format / maxBodyBytes(有覆盖时) / enabled /
createdBy(ui|agent) / maskedUrl / deliveryCount / lastStatus / urlFiles`。

空态返回一句提示（不是空数组）。

### 1.3 `session_webhook_revoke`

撤销当前会话的一条端点，URL 立即失效，urlFile 与 raw 载荷目录一并删除。

| 参数 | 类型 | 说明 |
|---|---|---|
| `id` | string | 与 `name` **二选一** |
| `name` | string | 同上 |

**只能撤销 `createdBy: 'agent'` 的端点。** UI 里建的会报 `[ui-owned-endpoint]`，需在侧边栏会话行的
菜单「Webhook 端点…」里删。这是故意的：agent 不该能静默拆掉人工配置的链路。

## 2. 错误契约（对接方必须读）

失败消息固定以 **`[<稳定错误码>]`** 开头：

```
[unknown-endpoint] 当前会话没有名为「github-notify」的端点
[bad-request] 必须提供 id 或 name 之一
[ui-owned-endpoint] 这条端点由 Web 界面创建，请到侧边栏会话行的菜单「Webhook 端点…」里撤销
[name-taken] 当前会话已有名为「x」的端点（hookId=wh_…，maskedUrl=si_…）
```

**为什么要编进文本**：`defineTool` 的 execute 抛错后，框架转 `isError` 结果时**只把 message 给模型**
（`dsh-tools/lib/index.js:1044`、`:3591`），`code` 与 `details` 不会进上下文。所以 code 必须写在 message 里。

真实 bug（非业务错误）以 `[internal]` 开头，不冒充业务错误。

**跨会话查找有意不区分「存在但不属于你」**：一律报 `[unknown-endpoint]`。区分就等于提供
跨会话枚举通道（能拿名字探测别人有没有该端点）。

## 2.5 urlFile 契约（外部消费方推荐用法）

每个端点在每个入口下各有一个 urlFile：

| 文件 | 内容 |
|---|---|
| `urls/<hookId>.url` | **默认入口**（`defaultBase`）的完整 URL |
| `urls/<hookId>.<baseName>.url` | 其它命名入口的 URL（如 `urls/wh_xxx.proxy.url`） |

三个保证，可以放心依赖：

1. **`<hookId>.url` 永远存在且永远指向当前默认入口。** 改 `defaultBase` 或入口表时，
   文件会被**立即重写**（实测：切到 proxy 后短名文件内容变成 proxy 的 URL，切回后变回 direct）。
2. **写入是原子的**（临时文件 0600 → `rename` 覆盖），并发读者不会读到半截内容。
3. **每次投递前现读文件**是推荐用法——不要缓存 URL。这样入口变更后消费方无需重启、无需通知。
   目录 0700、文件 0600、内容单行（末尾一个换行）。

`revoke` 会删掉该端点的全部 urlFile；`revoke` 之后读该文件应得到 `ENOENT`——消费方据此判断端点已吊销。

### 3.1 投递

```
POST <basePath>/hooks/<token>
content-type: application/json
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `text` | string，必填 | 1 … `maxTextBytes` 字节 |
| `mode` | `steer`\|`queue`\|`passive` | 缺省用端点自己的 `defaultMode` |
| `source` | string | 自由标签（`github-notify`、`gitlab-ci`），只进日志与消息首行，不改行为 |
| `idempotencyKey` | string | 作用域=**本端点**，24h TTL；重复调用返回同一个 `deliveryId` |

**状态码有三种，含义不同——下游必须按状态码分支，不要只认 202：**

| 场景 | 状态码 | 响应体 | 含义 |
|---|---|---|---|
| 不带 `wait` | **202** | `{ ok, deliveryId, mode, acceptedAt }` | 已受理，投递与冷恢复在其后**异步**发生 |
| 带 `?wait=1`，投递成功 | **200** | `{ ok, deliveryId, mode, resumed, delivered:true, acceptedAt }` | **已完成投递**；`resumed` 表示目标这次是冷恢复出来的 |
| 幂等命中（同 `idempotencyKey`） | **202** | `{ ok, deliveryId, mode, acceptedAt, duplicate:true }` | 该 key 已在 24h 内投过，**不会再投**；`deliveryId` 与首次相同 |

三个可直接照抄的判据：

- `200 && delivered === true` → 投递已落地
- `202 && duplicate === true` → 幂等命中，**不要重试、也不要当成新投递**
- `202`（无 `duplicate`）→ 已受理但结果未知（异步那条路的结果不在此响应里）；需要确定性就一律带 `?wait=1`

⚠️ 常见错误：只把 202 当成功。带 `?wait=1` 时成功返回的是 **200**，只认 202 会把正常投递当成失败。

### 3.2 三种 mode 的语义差别（最容易选错的地方）

| mode | 目标会话会发生什么 |
|---|---|
| `steer` | 在**最近的步骤边界**插入；空闲时立即开一轮 |
| `queue` | 不打断当前工作，作为**下一整轮**执行 |
| `passive` | **只进上下文**，绝不唤醒；空闲会话会一直搁着 |

一句话：`steer` / `queue` 是**把活派给 agent**，`passive` 只是**补信息**。

⚠️ `passive` 对已存（非 live）会话会被拒：`400 passive-requires-live`——它会受理但永远不执行，
所以设计成直接失败。

### 3.3 自述与能力表

- `GET <basePath>/hooks/<token>` —— 单个端点自述：`name/tags/defaultMode/format`
  （及 per-hook `maxBodyBytes`）、目标是否归档、当前生效限额。**不回显令牌。**
- `GET <basePath>` —— 编译期常量能力表（`version/addressing/modes/formats/limits`），无需令牌。
  **它绝不读注册表**：端点名、标签、会话标题、数量都算枚举泄漏。

### 3.4 消息形态

会话日志里记成 `kind:'webhook'` + `provider:'session-webhook'` + `form:'notice'`，
所以 Web UI 渲染成**「收到外部事件」的触发卡**，永远不会显示成用户自己打的字。

正文首行保留端点标签：

```
[webhook: github-notify]
GitHub 仓库有 3 条新通知待处理
```

两个副作用值得知道：
- webhook 消息**不触发**会话标题生成（标题投影只读 `source.kind === 'user'`）；
- 若不是唤醒消息而只是后续上下文，会渲染成一行可折叠的通知行。

### 3.5 raw 端点的消息形态（v0.3）

raw 端点的通知**没有请求正文**，只有事件描述与载荷位置：

```
[webhook: gh-notify] (raw)
收到原始投递：POST，application/json，2389 字节。
event: x-github-event=push
载荷已存本机：元数据 …/raw/<hookId>/<deliveryId>.json；原始字节 …/<deliveryId>.body（sha256=…，2389 字节）。
用 jq / python3 按需读取所需字段，勿整读大文件进上下文。deliveryId=dl_…。
```

处理守则（**对 agent 的契约**）：
- 按需取字段：`jq '.action' <deliveryId>.body`；元数据/请求头/sha256 在同名 `.json`；
- **不要把完整 URL 或 token 写进会话**（消息会发给模型供应商）；
- **不要整读大 payload**——这正是 raw 落盘的原因；
- 二进制载荷用 `file`/`xxd`/python3，不用文本工具；
- 载荷有留存期限（默认 72h / 每端点 200 条）：收到通知尽快处理或摘录关键字段。

## 4. 错误码总表

| code | HTTP | 出现于 | 含义 |
|---|---|---|---|
| `bad-request` | 400 | 投递/管理/工具 | JSON 不合法、`text` 缺失或空、mode/source 非法、参数形状不对 |
| `invalid-name` | 400 | 管理/工具 | 端点名不合规 |
| `invalid-url` | 400 | 管理/工具 | 入口 URL 不是合法 `http(s)`，或带 query/hash |
| `passive-requires-live` | 400 | 投递 | 对已存会话用 `passive` |
| `payload-too-large` | 413 | 投递 | 超过 `maxBodyBytes` / `maxTextBytes` |
| `rate-limited` | 429 | 投递 | 超过每端点每分钟上限（带 retry 提示） |
| `endpoint-disabled` | 403 | 投递 | 端点已停用 |
| `unknown-endpoint` | 404 | 投递/工具 | 令牌或名字不存在（跨会话也报这个） |
| `session-archived` | 409 | 投递 | 目标已归档：会收下但永不执行 |
| `session-busy` | 409 | 投递 | 被另一个 writer 占用 |
| `preset-unavailable` | 409 | 投递 | 当前组合里恢复不了（缺 `agentPresets` 等） |
| `resume-failed` | 409 | 投递 | 冷恢复因其它原因失败 |
| `name-taken` | 409 | 管理/工具 | 同会话已有同名端点（details 带 hookId/maskedUrl） |
| `ui-owned-endpoint` | 409 | 工具 | 工具不能撤销 UI 建的端点 |
| `stored-unsupported` | 501 | 投递 | 本 profile 没有组合 `sessionPersistence` |
| `unsupported-media-type` | 415 | 投递 | `content-type` 不是 `application/json`（仅 envelope 端点；raw 端点不校验） |
| `raw-unsupported` | 501 | 投递 | raw 端点投递但本部署没有载荷存储（配置问题） |
| `payload-write-failed` | 500 | 投递 | raw 载荷落盘失败（会话不受影响；调用方可重试） |
| `unknown-session` | 404 | 管理/工具 | 会话 id 不存在（建端点时校验） |
| `not-found` | 404 | 投递 | 路径不在 `basePath` 下，或 `/hooks/` 后没有令牌 |
| `no-session` | 400 | 工具 | 调用方没有会话上下文（工具只在会话内可用） |
| `unknown-method` | 400 | 管理 | RPC 方法名不认识 |
| `unknown-base` | 400 | 管理 | `defaultBase` 指向不存在的入口 |
| `direct-origin-unavailable` | 500 | 管理 | 要算 `direct` 的 URL 但监听地址取不到 |
| `invalid-limit` | 400 | 管理 | 限额不是整数或超范围 |
| `urlfile-failed` | 500 | 管理 | **配置已保存并生效**，只是 urlFile 写失败 |

`error.code` 是稳定契约：**只增不改名**。

## 5. 部署前必读的三条

### 5.1 冷恢复必须重挂 preset（否则目标会话被「降级」且不可自愈）

`agents.resume()` 只读回会话日志，**不会**自动重挂 preset 组合。漏挂的后果：

- 工具集 77 → 53（`bash`、`read`、`write` 全没）
- `compaction-basic` 不在 → **永久失去自动压缩**（宿主故意把压缩禁用在 host 层、把家放在 preset 里）
- 上下文涨过窗口后每轮被 provider 400，且它自己修不好
- 且是**一次性终身**的：命中已 live 会话时只 `steer` 不 `resume`，残缺组合会一直跟着该 agent

本插件已在 `deliver.ts` 的 `mountResumedPreset` 修好，真机验证 77→53→**80**。
如果下游项目自己写跨会话投递，**必须照抄这个 setup**（见 `deliver.ts` 源码与下方 §5.2 的注意事项）。

### 5.2 别往 stored 会话投递（修复前）/ 注意 preset 服务可缺

`steer`/`queue` 打给 stored 会话会触发冷恢复。修复后是安全的，但冷恢复依赖
`agentPresets` 与 `sessionProjections`——profile 没组合它们时会显式报 `preset-unavailable`
（而不是静默返回一个无 preset 的 agent）。

### 5.3 安装方式决定「改完要不要重启」

| 安装方式 | Host 代码改动 | manifest/client 路径改动 |
|---|---|---|
| `link:`（本插件） | `dsh plugin remove/add` 即可 | **必须重启** |
| `file:`（硬链） | 必须重启 | 必须重启 |

原因：`dsh-client-modules` 把「manifest → client 产物路径」**永久缓存在进程里**（无失效逻辑），
只在进程启动时解析 `exports["./client"]`。

## 6. 管理面（Web UI / 自己的前端）

管理方法走 `POST /api/session-webhook-rpc`（**不是** `/api` RPC 通道——那个已被 API 网关占用）。
方法名：`hooks/create`、`hooks/list`、`hooks/update`、`hooks/delete`、`config/get`、`config/set`、`config/reset`。

`config/get` 返回**三层视图**，前端据此提示「这个值从哪来」：

```json
{
  "yaml":     { "publicBaseUrls": {}, "limits": {...} },
  "settings": { },
  "effective":{ "publicBaseUrls": { "direct": "http://..." }, "defaultBase": "direct", "limits": {...} },
  "directOrigin": "http://127.0.0.1:3080",
  "basePath": "/api/session-webhook"
}
```

优先级：`settings.json`（键存在）> YAML Config > 隐式默认。`config/set` 对 `publicBaseUrls`
是**整表替换**（前端必须提交全部可见项）；`config/reset {keys?}` 逐键回退到 YAML。

## 7. 命名入口（publicBaseUrls）

- `direct` 恒存在：未显式配置时指向本机监听地址
- 其它入口用于反向代理/公网域名，名字规则 `^[a-z][a-z0-9-]*$`
- URL 必须 `http(s)`、无 query/hash、末尾斜杠会被去掉
- `defaultBase` 必须存在于入口表里，否则 apply **直接失败**（不静默降级）
- 每个端点会按入口各写一个 urlFile：默认入口 `<hookId>.url`，其它 `<hookId>.<name>.url`

## 8. 安全边界（对接时别越界）

- 令牌 32 字节随机（`si_` + base64url），**明文**存 `$DSH_HOME/session-webhook/hooks.json`（0600）
  ——与 `.credentials.yaml` 同一威胁模型。拿到该文件=拿到全部端点
- urlFile 目录 0700、文件 0600、内容单行
- **完整 URL 永不进 tool result**（会进 transcript 并发给模型供应商），只有 `maskedUrl` 与文件路径
- 零枚举：能力表 `GET <basePath>` 是编译期常量，不读 store
- 工具只能撤销 `createdBy: 'agent'` 的端点；跨会话一律 `unknown-endpoint`

## 8.5 冷恢复健康检查（给下游复用的脚本）

`scripts/cold-resume-health.mjs` —— **只读会话日志，不连服务、不依赖插件内部 API**，
任何项目都能直接拿去用：

```bash
# 查单个会话（支持 session id 或日志路径）
node scripts/cold-resume-health.mjs <session-id>

# 扫全部会话，只报可疑的（CI 里用退出码：0 健康 / 1 有降级 / 2 用法错误）
node scripts/cold-resume-health.mjs --all
```

判据（都从 `request/header` 事件直接读，不依赖转述）：

1. `reason=resume` 之后工具数**不应比上一次少**；
2. **原本有 `bash` 的会话，`bash` 不应消失**——它只在 preset 里挂，丢了就是 preset 没重挂；
   注意判据是「丢失」而不是「没有」：IM 桥接类会话本来就不挂 preset、天生无 bash；
3. `compaction/*` 事件数一并报出（0 只说明没触发过压缩，不等于坏——它不体现在工具列表里）。

输出会区分三种终态：`✅ 健康` / `✅ 曾降级但已恢复（无需新开会话）` / `❌ 仍处于降级态`。

### 输出契约（外部可直接依赖，v1）

| 退出码 | 含义 |
|---|---|
| **0** | 全部健康——**含「曾降级但已恢复」**。历史降级不会消失，把它算失败会让 CI 永久红 |
| **1** | 存在**当前仍处于降级态**的会话 |
| **2** | 用法错误 / 找不到日志 |

两种模式（单会话与 `--all`）语义**一致**。唯一稳定的机器接口是退出码；stdout 是人类可读文本，
不是解析契约（需要结构化输出时再谈 `--json`）。

契约由 `scripts/verify-health-contract.mjs`（9 项）锁住，已接入 `npm test`——判据或退出码语义
若变更，测试会红。

### web profile 下的期望值（2026-10-29 实测）

| 项 | 值 |
|---|---|
| 初始（preset-standard）工具数 | **77 ~ 81**（随插件增删浮动；本文档写作时为 80/81） |
| 降级后 | **26 / 50 / 53**（视当时已有的 host 级工具而定） |
| `bash` | preset 会话必有；降级后消失 |
| `compaction-basic` | 不在工具列表里（它是 `agent/request-error` 上的监听器），只能看 `compaction/*` 事件或溢出后是否自愈 |

⚠️ **不要硬编码 77 这个数字**——它会随插件安装情况变化。用「resume 前后不下降」+「bash 在场」这两个相对判据。

## 9. 下游接入 checklist

- [ ] 外部脚本读 urlFile 拿 URL（不要把 URL 硬编码进配置或聊天记录）
- [ ] 选对 `mode`：派活 → `steer`/`queue`；补信息 → `passive`（且目标必须 live）
- [ ] 需要去重就用 `idempotencyKey`（作用域是本端点，24h）
- [ ] 处理 `429`（每端点每分钟上限，默认 60）与 `413`（默认 1 MiB / 64 KiB）
- [ ] 自动化脚本要能处理 `409 session-archived`（目标会话归档了，别当瞬时故障重试）
- [ ] 不要让 agent 持有能撤销 UI 端点的能力（已由 `createdBy` 强制）
- [ ] 如果自己实现跨会话投递：**必须**在 `agents.resume` 传 `setup` 重挂 preset（见 §5.1）
