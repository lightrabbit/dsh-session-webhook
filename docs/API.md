# 端点契约与 API 参考

> 本文是 dsh-session-webhook 的端点契约与 API 参考文档，入门与安装见 [README.md](../README.md)。

## 端点契约

端点分两种格式（建端点时选定，`format` 字段）：

- **envelope**（默认）：调用方能控制请求体时用，`POST` 一个固定 JSON 信封。
- **raw**：调用方 schema 不可控（GitHub webhook、发往 Slack 式的固定 payload）时用；
  任意 `content-type`、任意 body 原样落盘，会话收到的是含文件路径的事件通知。

### `POST <basePath>/hooks/<token>`（envelope 格式）

| 字段 | 类型 | 说明 |
|---|---|---|
| `text` | string，必填 | 1 … `maxTextBytes` 字节；作为消息正文投递 |
| `mode` | `steer` \| `queue` \| `passive` | 缺省用端点自己的 `defaultMode`（默认 `steer`） |
| `source` | string，可选 | 自由文本标签（`github-notify`、`gitlab-ci`）；只用于日志与消息首行，不改变行为 |
| `idempotencyKey` | string，可选 | 作用域是**本端点**，24 小时 TTL；重复调用返回同一个 `deliveryId`，不再新增消息 |

`content-type` 必须是 `application/json`；请求体上限 `maxBodyBytes`，文本上限 `maxTextBytes`
（两者可被设置页覆盖，见「命名入口与配置来源」）。

### `POST <basePath>/hooks/<token>`（raw 格式）

raw 端点**不校验 content-type**、**不解析 body**（空 body 也接受）。因为调用方没法往
payload 里加字段，请求级参数全部走 URL 查询串：

| 查询参数 | 说明 |
|---|---|
| `?mode=steer\|queue\|passive` | 本次投递方式；缺省用端点 `defaultMode`（非法值 400） |
| `?idempotencyKey=...` | 幂等键，语义与 envelope 相同（24h TTL、按端点隔离） |
| `?wait=1` | 等「冷恢复 + 投递」做完再回（与 envelope 相同） |

请求体上限是 `maxBodyBytes`——可以按端点覆盖（建端点时 `maxBodyBytes`，≥1024 且 ≤ 全局上限；
要接更大的文件先在设置页抬全局上限）。

**落盘与通知**是 raw 模式的核心行为：

1. 每次投递在 `$DSH_HOME/session-webhook/raw/<hookId>/` 下写两个文件
   （0600，原子写，在 HTTP 请求路径内同步完成——写失败回 5xx 让 GitHub 这类调用方重试）：
   - `<deliveryId>.json`：请求元数据。**含完整 path（含 token）与全部请求头原值**
     （含 `X-Hub-Signature-256` 等签名头）——这是验签与取证的真相源，只在磁盘上。
   - `<deliveryId>.body`：**原样字节**，不解析、不转码；GitHub HMAC 验签以它为输入，
     JSON body 直接 `jq` 可读。
2. 会话收到的通知**只有事件描述与文件位置**：method、content-type、字节数、事件头白名单
   （`x-github-event` / `x-gitlab-event` / `x-event-key`）的值、两个文件的绝对路径、
   sha256 前 12 位与 deliveryId。**不含 URL/token**（token 在 path 里，而消息会发给模型供应商），
   也不含任何 body 内容——大 payload 不会撑爆上下文，agent 用 `jq` 按需读：

```text
[webhook: gh-notify] (raw)
收到原始投递：POST，application/json，2389 字节。
event: x-github-event=push
载荷已存本机：元数据 $DSH_HOME/session-webhook/raw/wh_xxx/dl_yyy.json；原始字节 …/dl_yyy.body（sha256=0f3a…，2389 字节）。
用 jq / python3 按需读取所需字段，勿整读大文件进上下文。deliveryId=dl_yyy。
```

3. 其余请求头（含签名头）在通知里**只出现名字**，值只在磁盘元数据里。
4. 留存策略：TTL（默认 72h，`rawRetentionHours`）+ 每端点上限（默认 200 条，
   `rawFilesPerHook`），每次 raw 投递惰性清扫 + 重启时全量清扫；撤销端点删除整个载荷目录。
   收到通知后尽快处理或摘录关键字段，别指望文件永远在。

### 权限档与沙箱（raw 载荷的读面）

DSH 的沙箱三档（`read-only` / `workspace-write` / `danger-full-access`）**只管控写效果，不限制读**：

| 档位 | 读载荷 | 写/删载荷 |
|---|---|---|
| `read-only` | ✅ | ❌ |
| `workspace-write` | ✅ | ❌（`$DSH_HOME` 在工作区外；清理完全靠 TTL 清扫器） |
| `danger-full-access` | ✅ | 可以，但约定不删（交给清扫器） |

载荷写入与清扫都发生在 host 进程（不受会话沙箱影响）；路径里的 hookId/deliveryId 不可猜，
构成事实上的 capability；0600 挡住其他系统用户。`.body` 是原样字节，二进制载荷用
`file`/`xxd`/python3 处理，别用文本工具整读。需要把载荷放进会话工作区（如远端 SSH 会话要读）
时，管理员可在 YAML 里用 `rawDir` 覆盖载荷目录。

### 三种投递方式（mode）

| mode | 目标会话会发生什么 | 界面文案 |
|---|---|---|
| `steer` | 在**最近的步骤边界**插入；会话空闲时立即开一轮 | 插话 |
| `queue` | 不打断当前工作，作为**下一整轮**执行 | 排队 |
| `passive` | **只进上下文**，绝不唤醒会话；空闲会话会一直搁着 | 静默 |

一句话区分：`steer` / `queue` 是把活派给 agent，`passive` 只是补信息。弹层里每种模式都有悬浮说明，
端点的模式徽章上也挂了同样的 tooltip——调用方不需要猜该存哪个默认值。

### 响应

目标被确认为「可投递」之后立即返回 **202**（raw 端点多一个 `"format": "raw"` 字段；
重复的幂等键多一个 `"duplicate": true`）：

```json
{ "ok": true, "deliveryId": "dl_...", "mode": "steer", "acceptedAt": "2026-10-27T03:10:11.482Z" }
```

冷恢复一个已存会话可能要几秒，所以它发生在 202 之后。加 `?wait=1` 可以等它做完，并拿到
`{ "resumed": true, "delivered": true }`。

### 消息形态与副作用

会话日志里记录的是一个 `webhook` 来源的消息（`provider: "session-webhook"`、`form: "notice"`、
带一行有界摘要），所以 Web UI 把它渲染成「收到外部事件」的触发卡，**永远不会**显示成用户自己打的字。
正文首行保留端点标签，模型与后来的读者都能看出是哪条端点投的：

```text
[webhook: github-notify]
GitHub 仓库有 3 条新通知待处理
```

两个值得知道的后果：webhook 消息**不会**触发会话标题生成（标题投影只读 `source.kind === "user"`）；
若这条消息不是唤醒消息、而只是后来的上下文，它会渲染成一行可折叠的通知行（带摘要）。

### `GET <basePath>/hooks/<token>`

单个端点的自述：`name` / `tags` / `defaultMode` / `format`（及 per-hook `maxBodyBytes`，
有覆盖时才出现）/ `enabled`、目标会话是否已归档，以及当前生效的限额。**不回显令牌**。

### `GET <basePath>`

一份**编译期常量**的能力表：`version` / `addressing` / `modes` / `formats` / 限额。它不需要令牌即可访问，
因此绝不能读注册表——端点名、标签、会话标题、会话 id、数量都算枚举泄漏。

## 错误码

`error.code` 是稳定契约（只增不改名）。按归属分组：

| code | HTTP | 出现在 | 含义 |
|---|---|---|---|
| `bad-request` | 400 | 投递 / 管理 / 工具 | 请求体不是 JSON、`text` 缺失或为空、mode/source 非法、参数形状不对 |
| `invalid-name` | 400 | 管理 / 工具 | 入口名或端点名不合规（规则见「命名入口」） |
| `invalid-url` | 400 | 管理 / 工具 | 入口 URL 不是合法 `http(s)` 绝对地址，或带 query/hash |
| `invalid-limit` | 400 | 管理 | 限额不是范围内的整数，或 `text` 上限大于 `body` 上限 |
| `unknown-base` | 400 / 500 | 管理 / 启动 | `defaultBase` 不在入口表中（设置页 400；启动时 500 fail-loud） |
| `no-session` | 400 | 工具 | 工具拿不到 `exec.agent.id`（只允许会话内 agent 调用） |
| `passive-requires-live` | 400 | 投递 | 对已存会话用 `passive`：它永远不会被唤醒 |
| `endpoint-disabled` | 403 | 投递 | 端点存在但已停用 |
| `unknown-endpoint` | 404 | 投递 / 管理 / 工具 | 没有端点匹配该令牌 / id（或已被删除） |
| `unknown-session` | 404 | 投递 | 端点还在，但它绑定的会话已经没了 |
| `unknown-method` | 404 | 管理 | 管理方法名不存在 |
| `name-taken` | 409 | 管理 / 工具 | 同一会话里已有同名端点（`details` 带 `hookId` 与 `maskedUrl`） |
| `session-archived` | 409 | 投递 | 目标会话已归档：会收下投递但永不执行 |
| `session-busy` | 409 | 投递 | 会话被另一个 writer 占用 |
| `preset-unavailable` | 409 | 投递 | 当前组合里恢复不了这个会话 |
| `resume-failed` | 409 | 投递 | 冷恢复因其它原因失败 |
| `ui-owned-endpoint` | 409 | 工具 | 该端点由界面创建，工具不能撤销（去界面删） |
| `payload-too-large` | 413 | 投递 | 请求体超过 `maxBodyBytes`，或文本超过 `maxTextBytes` |
| `unsupported-media-type` | 415 | 投递 | `content-type` 不是 `application/json` |
| `rate-limited` | 429 | 投递 | 超过每端点每分钟限额；`details.retryAfterMs` 给重试提示 |
| `urlfile-failed` | 500 | 管理 | 配置已保存并生效，但 urlFile 重写失败（下次重载自愈） |
| `stored-unsupported` | 501 | 投递 | 目标不是活会话，且当前 profile 没组合 `sessionPersistence` |
| `direct-origin-unavailable` | 503 | 投递 / 工具 | 取不到本机监听地址，且没有显式配置 `direct` 入口——**明确报错，不静默产出相对 URL** |

## 管理面（Web UI / 设置页用的 RPC）

投递路由走 `webServer.register`（prefix，无鉴权、靠 URL 令牌）；管理路由是共享 `/api` 通道上的
**一条精确 Fetch 路由**，由 Connection 用浏览器 cookie 准入：

```text
POST /api/session-webhook-rpc
{ "type": "client-request", "rpcId": "…", "method": "session-webhook-rpc",
  "payload": { "method": "hooks/list", "payload": { "sessionId": "…" } } }
```

方法：

| 方法 | 作用 / 返回要点 |
|---|---|
| `hooks/list` | 列端点（可选 `sessionId` 过滤）；每条带 `createdBy`（`ui`/`agent`）与 `urlFiles`（仅已存在的文件） |
| `hooks/create` | 建端点；返回 `{ hook, url, defaultBase, urlFiles }`——`url` 是默认入口的完整 URL（这是**唯一**给完整 URL 的管理路径） |
| `hooks/update` | 改名 / 改标签 / 改默认模式 / 启停 |
| `hooks/reveal` | `{ url }`：显式取默认入口的完整 URL（界面「显示」按钮；其它入口看各自 urlFile） |
| `hooks/revoke` | 删除端点 |
| `config/get` | 三层配置视图 + `directOrigin`（取不到时 `null` + `directError`，不抛错） |
| `config/set` | 保存设置页改动，返回 `{ saved: true, …与 config/get 同形 }` |
| `config/reset` | 删除指定键的界面覆盖，回落到 YAML 层（设置页各分组的「重置」按钮） |

`config/set` 是**全量覆盖**语义（不是 merge-patch）：给了 `publicBaseUrls` 就是整表替换
（`{}` / 清空显式入口只剩隐式 `direct`），给了 `limits` 就要求三个字段齐全——这样界面删行才删得掉。
保存后**立即生效**：先落盘，再替换运行时快照，再重建投递 handler（限流器在构造时定死限额，
必须重建）并重写 urlFile。

`config/get` 的形状：

```json
{
  "yaml":      { "publicBaseUrls": {"proxy": "https://dsh.example/dsh"}, "defaultBase": "direct", "limits": {"…": 0} },
  "settings":  {},
  "effective": { "publicBaseUrls": {"direct": "http://127.0.0.1:3080", "proxy": "https://dsh.example/dsh"},
                 "defaultBase": "direct", "limits": {"…": 0} },
  "directOrigin": "http://127.0.0.1:3080",
  "basePath": "/api/session-webhook"
}
```

`yaml` / `settings` **缺字段就省略**（不写 `null`）；`effective.publicBaseUrls` 包含隐式 `direct`。
管理面的失败仍走 `{ ok: false, error: { code, message, details } }` 包络，webhook URL 永远走不到这些方法
（没有 cookie，路径也不在投递前缀下）。
