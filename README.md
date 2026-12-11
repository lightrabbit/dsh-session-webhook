# dsh-session-webhook

> **English abstract** — A DSH (DeepSeek Harness) plugin that gives each session named, revocable
> inbound webhook endpoints: one URL delivers one message into exactly one session.
> Delivery is addressed by the token inside the URL, so a link is a scoped capability and revoking
> it is one delete. Endpoints are managed from the session "⋯" menu, from the Settings page, or by
> the agent's own three tools (which can never name another session or reveal a full URL).
> Endpoints come in two formats: **envelope** (a fixed JSON contract) and **raw** (any
> content-type and schema, stored verbatim to disk — for GitHub/Slack-style callers that cannot
> shape their payloads). The plugin also ships a skill so agents learn this contract without
> reading the source. **中文是本文档的主语言**；英文只保留短摘要与代码/字段名。

> ### ⚠️ v0.3.0 破坏性变更（从 v0.2.x 升级必读）
>
> v0.3.0 把运行时标识从 `session-inject` 全面改名为 `session-webhook`：URL 路径前缀
> `/api/session-inject` → `/api/session-webhook`、数据目录 `$DSH_HOME/session-inject/` →
> `$DSH_HOME/session-webhook/`、管理 RPC 路由同步更名。**旧端点的 URL 会失效**（token
> 不变，只换前缀）。迁移步骤见 [docs/MIGRATION-v0.2-to-v0.3.md](docs/MIGRATION-v0.2-to-v0.3.md)。

---

## TL;DR

**一句话**：把「URL → 投递一条消息进一个已有会话」做成可命名、可吊销的平台级通道。

```bash
dsh plugin --profile web add dsh-session-webhook        # 安装
# 在会话「⋯」菜单 → Webhook 端点… 建一条端点，URL 落在 $DSH_HOME/session-webhook/urls/<hookId>.url。
curl -X POST -H 'Content-Type: application/json' \
  -d '{"text":"GitHub 仓库有 3 条新通知待处理","mode":"steer","source":"github-notify"}' \
  "$(cat "$DSH_HOME/session-webhook/urls/<hookId>.url")"
```

**目录**：[它是什么](#它是什么) · [为什么 URL 即会话](#为什么url-即会话) · [安装](#安装) · [端点契约](#端点契约) · [错误码](#错误码) · [命名入口](#命名入口base-url) · [agent 工具面](#agent-工具面) · [管理面 RPC](#管理面web-ui--设置页用的-rpc) · [存储与文件权限](#存储与文件权限) · [威胁模型](#威胁模型与运维约束) · [主题与样式](#主题与样式) · [冷恢复与模型路由](#冷恢复会带上模型路由) · [明确不做](#明确不做的四件事) · [文档地图](#文档地图)

## 它是什么

一条**平台级入站通道**：外部脚本、CI、监控拿到一条 URL，`POST` 一段文本，就能把一条消息投进
**恰好那一个会话**——不用为此写业务插件，也不用在请求体里塞任何业务字段。

> **与官方 webhook runtime 的区别**：DSH 自带的 `@deepseek-ai/dsh-webhook` 走「**验签入站事件 →
> 新建一个根会话**」（如 GitHub PR 事件创建评审会话），fire-and-forget，不存交付状态；
> 本插件的语义相反，是「**入站 URL → 投递一条消息进一个已有会话**」，并且有可吊销的端点注册表、
> 幂等键与限流。一个负责「来一封就开一个新会话」，一个负责「给已有会话的收件箱投信」。
>
> **命名备注**：仓库名与包名是 `dsh-session-webhook`，但为了不打断已发放的链接与已落盘的数据，
> 运行期标识仍沿用历史值（`basePath` 默认 `/api/session-webhook`、数据目录
> `$DSH_HOME/session-webhook/`、locale 命名空间 `session-webhook`、投递 `provider: "session-webhook"`）。
> 它们都是可配置或纯内部的，不影响对外语义。

要点：

- 一个会话可以挂**任意多条**端点（按名称区分，如 `github-notify`、`gitlab-ci`）；
- 端点可命名、打标签、停用、改名、删除——在会话「⋯」菜单的 **Webhook 端点…** 弹层、
  **设置 → Webhook 端点** 页面，或由 agent 用自己的工具管理；
- 契约里没有任何业务字段：本插件不认识 GitHub、CI、监控，只负责「把一条消息投进一个会话」。

## 为什么「URL 即会话」

把 `sessionId` 放进请求体，等于让所有调用方共用一份全局凭据；而本机唯一便宜的全局校验
——「同机 / 同局域网」——**根本不是凭据**：只要 Host 监听在被局域访问的地址上，同网段任何一台
机器都能驱动一个带 `bash` 的 agent。

于是把寻址放进 URL 的令牌里：**持有链接 = 可以向这一个会话投递**。投递体里没有任何路由信息，
泄露一条链接只损失一个会话，吊销就是删掉那一条端点。

## 安装

### 我只想安装使用（npm）

npm 包 **`dsh-session-webhook`** 内已含构建好的 `lib/`，**不需要构建步骤**：

```bash
dsh plugin --profile web add dsh-session-webhook
systemctl restart dsh-web.service      # Host 半只在这之后才会加载新代码
```

源码仓库：[lightrabbit/dsh-session-webhook](https://github.com/lightrabbit/dsh-session-webhook)。

维护者发布请走 [签名 tag + 人工审批流程](docs/RELEASING.md)；不要在开发机手工 `npm publish`。

**从 GitHub 源码安装**（`github:` 形态）：

```bash
dsh plugin --profile web add github:lightrabbit/dsh-session-webhook
```

这种形态下 pnpm 会跑 `prepare` 脚本自动构建。DSH 的插件管理器会弹出构建脚本批准提示
（`allowBuilds` / `pendingBuilds` 机制），**需要你显式批准**后才会执行 `prepare`。

### 我要改代码 / 从源码构建

源码是 TypeScript，`lib/` 是构建产物（**不入库**，已加入 `.gitignore`；npm 包内是发布时打进去的）。

```bash
git clone https://github.com/lightrabbit/dsh-session-webhook dsh-session-webhook
cd dsh-session-webhook
npm install                     # devDependencies：typescript + esbuild + @types/* + @deepseek-ai/*
                                # （peer 同时声明为 devDependencies：git 依赖安装时 pnpm 只装 devDeps，
                                #  构建期需要这些包的类型；npm install 会自动跑 prepare 完成首次构建）
npm run build                   # host: tsc 直出 ESM → lib/index.js + lib/*.js
                                # client: esbuild 单文件 + 加载壳 → lib/client.js
npm run typecheck && npm test   # 通过数以当次 npm test 输出为准
npm run check                   # build + typecheck + 全部离线用例
```

**link: 安装**（本地开发路径）：

```bash
dsh plugin --profile web add file:./dsh-session-webhook
```

`link:` 安装**不会自动构建**：克隆后必须先手动 `npm install && npm run build`，否则 `lib/` 是空的、
插件加载失败。`~/.dsh/profiles/web/node_modules/dsh-session-webhook` 是指向本目录的符号链接，
改文件立即落盘——但「落盘」不等于「生效」（见下节）。

### 生效纪律

| 改了什么 | 怎么生效 | 说明 |
|---|---|---|
| Host 半（`src/host/**`） | `npm run build` → **重新 import 该插件 entry** | 三条路任选：① 有管理权限的会话里用 `plugin_manager` 工具对插件 `set_plugin` 关→开——一步 evict + 重新求值 + fiber 重启，**无需重启进程**（dsh 0.2.2-rc.5 实测）；② `dsh plugin --profile web remove/add`；③ 由维护者统一重启 `dsh-web`。被动 HMR 的 `root: []` 不监听源码模块（改 `lib/index.js` 不会自动重载），但 ① 的管理操作走显式 `hmr.reconcileProfile()`，其比对根包含 `link:` 符号链接目标，磁盘上的变化会被看见 |
| Client 半（`src/client/**`） | `npm run build` → 已打开的页面由 `client-hmr` 自动换 bundle；**整页刷新 / 新标签页**要等一次 `dsh-web` 重启 | 启动时缓存的产物 URL 不会变；产物必须原子替换（本仓 `build.mjs` 用 tmp+rename） |
| `package.json`（`exports` / `dsh.*`） | **必须重启进程** | 这些字段只在**启动扫描**时读一次 |

> **纪律**：本机常有多个会话在跑，重启会打断所有进行中的回合。**不要自己重启**——
> 由维护者 / 总协调统一安排 reload 窗口。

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

## 命名入口（base URL）

### 概念：端点决定「谁收」，入口决定「怎么到达」

同一条端点可以有多条可达路径（直连、反代、公网域名）。入口是一张 `名称 → base URL` 的映射：

```yaml
# 插件 YAML 配置（profile patch），可作初始基线
- id: dsh-session-webhook
  name: dsh-session-webhook
  config:
    basePath: /api/session-webhook     # 挂载前缀，不能是 /api 本身
    publicBaseUrls:
      direct: http://127.0.0.1:3080
      proxy: https://dsh.corp.example/dsh
    defaultBase: direct               # 缺省 direct
    maxBodyBytes: 1048576             # 全局请求体上限；per-hook 覆盖只能在此顶内调
    maxTextBytes: 65536
    ratePerMinute: 60
    storeFile: /optional/hooks.json   # 可选：覆盖注册表路径
    rawRetentionHours: 72             # v0.3：raw 载荷 TTL（小时，缺省 72）
    rawFilesPerHook: 200              # v0.3：每端点保留的 raw 投递数（缺省 200）
    rawDir: /optional/raw             # v0.3：可选：覆盖 raw 载荷目录（管理员级）
```

字段与默认值的权威定义：`src/host/index.ts` 的 `Config` schema；工具输出 schema 与字段口径见
`docs/TOOL-CONTRACT.md`。

规则：

- **`direct` 恒存在**：默认取 `webServer.getOrigin()`；YAML / 设置页显式给了 `direct` 就覆盖它
  （反代后 Host 不知道自己的公网 origin 时用得上）。
- 名称必须匹配 `^[a-z][a-z0-9-]*$`；URL 必须是 `http(s)://` 绝对地址、不含 query/hash；尾斜杠会被去掉。
- `defaultBase` 必须存在于**生效**入口表中，否则**启动即报错**（fail-loud，不静默回落）——
  错误的默认值会静默废掉每个调用方的 URL。
- URL 拼接：`base + basePath + "/hooks/" + token`。带路径前缀的反代由 `publicBaseUrls` 自理。
- `webServer.getOrigin()` **用时现取、不缓存**；取不到时明确抛 `direct-origin-unavailable`，
  绝不作成相对 URL。
- **入口是管理员配置，agent 不可指定**：urlFile 是给外部脚本读的，agent 写错一个域名，
  后果是「外部脚本把内容 POST 到别处 + 真会话收不到」——一次操作同时造成外泄与静默断链。

### 配置来源与优先级（三层，顺序确定）

界面保存的配置写 **`$DSH_HOME/session-webhook/settings.json`**（目录 0700、文件 0600、原子替换），
**不写** profile 的 `cordis.patch.yml`。生效值按下面三层合并，**没有第四种可能**：

```text
生效值 = settings.json（键存在时） > YAML Config > 隐式默认（direct = webServer 监听地址）
```

即：YAML 仍可作为初始值 / 运维覆盖；但只要设置页保存过同名键，**文件赢**。这是刻意做成单向的，
避免出现「两处都能配、谁赢不知道」。合并粒度是**键**（`defaultBase` 与 `publicBaseUrls` 各自独立，
`limits` 内部按字段）；`config/get` 会回 `yaml` / `settings` / `effective` 三层视图，
设置页据此显示「YAML 设了 X，被界面覆盖为 Y」。所有合并都在 Host 做，界面**不再算一遍**优先级。

### 设置页（改配置不需要手改 YAML）

位置：**Settings → Webhook 端点**（注册在宿主的 `settings.section` 整页席位，
id `session-webhook.settings`，导航文案走 `session-webhook` locale 命名空间）。

能改的东西：

1. **入口**：`名称 + URL` 的行式编辑（可增删行），`defaultBase` 下拉（只能选已存在的键）；
   `direct` 行有「跟随监听地址」的重置按钮；来自 YAML 的入口行在界面上**不能改名 / 删除**
   （提示去改插件配置）。
2. **限额**：`maxBodyBytes` / `maxTextBytes` / `ratePerMinute` 三个数字框，带范围校验与
   `text ≤ body` 交叉校验；非法值在本地就拦下（中文提示）。
3. **保存**：走管理 RPC `config/set`；成功提示是「已保存并已生效：入口与限额立刻生效，URL 文件已按入口重写」。
   每个有界面覆盖的分组还有各自的「重置」按钮（走 `config/reset`，只回退该分组的键）。

### urlFile（给外部脚本读的 URL 文件）

```text
$DSH_HOME/session-webhook/urls/<hookId>.url            ← default 入口（`cat` 惯用法）
$DSH_HOME/session-webhook/urls/<hookId>.<name>.url     ← 其余入口
```

- 目录 **0700**、文件 **0600**、内容是一行完整 URL 加换行（`cat` / `$(cat …)` 都方便）。
- **插件 `apply` 时按当前入口集合全量重写**：入口是配置，改了必然重载，重载即自愈——
  不会留下指向旧域名的文件；被删端点 / 入口的过期文件也会被清掉。
- `config/set` 保存后立即重写；撤销端点会删除它的**全部**入口文件（界面撤销与工具撤销走同一处清理）。
- `session_webhook_list` 只在文件确实存在时返回路径；界面创建的端点同样有文件
  （消费方不关心是谁建的）。

## agent 工具面

agent 在自己会话里可以用三个工具管理端点（`@deepseek-ai/dsh-tools` 是**可选**依赖：
profile 没组合 tools 服务时，插件照常启动，只是不注册这三个工具）：

| 工具 | 作用 | 关键约束 |
|---|---|---|
| `session_webhook_create` | 为**当前会话**建端点并写 urlFile | 参数 `name`(必填) `tags?` `mode?` `format?` `maxBodyBytes?` `reuse?`；同名默认报 `name-taken`（`details` 带 `hookId` + `maskedUrl`），`reuse:true` 则复用（`created:false`，不改已有配置）；返回 `maskedUrl` + `defaultBase` + `urlFiles` + `format` |
| `session_webhook_list` | 列当前会话全部端点（含界面建的） | 返回 `id`/`name`/`mode`/`format`/`maxBodyBytes`/`tags`/`enabled`/`createdBy`/`maskedUrl`/`lastUsedAt`/`lastStatus`/`deliveryCount`/`urlFiles`；不返回完整 URL |
| `session_webhook_revoke` | 撤销一条端点并删 urlFile 与 raw 载荷目录 | `id` 与 `name` 二选一（schema 表达不了互斥，运行时校验）；**只能撤 `createdBy === 'agent'` 的**，界面建的回 `ui-owned-endpoint` 并提示去界面删 |

设计上的三条硬约束：

1. **没有 `sessionId` 参数**：会话一律取 `exec.agent.id`。「跨会话给端点」= 往别的 agent 上下文
   注入消息，这条路径在 v2 **不存在**（不是默认关闭，是没有）。
2. **没有 `reveal` 参数，完整 URL 不进模型上下文**：tool result 会进 transcript 并随请求发给模型
   供应商，而 `hooks.json` 与 urlFile 留在本机。所以只回打码地址 + 文件路径——这不是「禁止 agent
   看到」（它有 fs 工具读一下就能看到），而是**默认路径不经过模型**，让暴露成为一次显式的、
   可在日志里定位的动作。
3. **只能撤自己建的**：避免 agent 静默拆掉人手工配的链路（比如 GitHub 通知脚本的 `github-notify`）。
   存量记录没有 `createdBy` 字段时按 `'ui'` 处理。

三个工具的 `output.schema` 与错误 `details` 字段口径以 `docs/TOOL-CONTRACT.md` 与
`src/host/tools.ts` 为准。

### 插件自带的 skill（v0.3）

插件在 `apply()` 时向 `ctx.skills` 注册一条 `dsh-session-webhook` skill（没有 skills 服务的
profile 自动跳过）。它把上面这套契约浓缩成一份模型可读的操作指南：三工具速查、envelope vs raw
选型、raw 通知的读载荷姿势（`jq '.field' <dir>/<deliveryId>.body`、sha256 校验、二进制用
`file`/`xxd`）、安全纪律（**URL/token 不进会话、不整读大 payload**）、留存约束与投递模式选择。

目的是省 token：agent 不需要为了理解插件行为去读一遍源码，`skill dsh-session-webhook`
一次加载即得全部稳定契约。skill 正文是内嵌常量，随插件版本走，没有独立的磁盘文件。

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

## 存储与文件权限

| 路径 | 权限 | 内容 |
|---|---|---|
| `$DSH_HOME/session-webhook/hooks.json` | 0600 | 端点记录（含 `format`/`maxBodyBytes`）+ **明文令牌** + 投递流水（tmp+rename 原子写、带版本号） |
| `$DSH_HOME/session-webhook/settings.json` | 0600（目录 0700） | 设置页保存的入口 / 限额覆盖层 |
| `$DSH_HOME/session-webhook/urls/*.url` | 0600（目录 0700） | 每个入口一行完整 URL |
| `$DSH_HOME/session-webhook/raw/<hookId>/` | 0600（目录 0700） | raw 端点的载荷：`<deliveryId>.json`（元数据，含完整 path 与请求头原值）+ `<deliveryId>.body`（原样字节）；TTL 72h / 每端点 200 条，惰性 + 重启清扫 |

`hooks.json` 存明文令牌，与 `$DSH_HOME/.credentials.yaml` 同一威胁模型：能读这个文件的人本来
就能直接调 Host。**请保持 `$DSH_HOME` 不对其他用户开放。** raw 载荷目录同理——元数据里是
请求的完整原样记录（含签名头），也是取证真相源。

## 威胁模型与运维约束

**一条 URL 就是一份凭据。**

- 持有链接**可以**：向绑定的那一个会话投递文本——这可能让 agent 执行工具；
- 持有链接**不可以**：读会话、列/改端点、寻址别的会话、碰任何其它路由；
- 爆炸半径控制：每端点限流、请求体与文本上限、一条端点一次删除即吊销。
  把 URL 交给别人之前，先用 `curl -i` 对自己的端点验一遍这些边界；
- 运维规矩：URL 只放 `600` 文件或环境变量（如 `SESSION_INJECT_URL`），**不进 git、不进聊天**；
  每个调用方一条端点、名字取得能认出是谁，这样 `lastStatus` / `lastUsedAt` / `deliveryCount`
  就是调用方画像；一旦怀疑泄露，删掉重建。

## 主题与样式

弹层与设置页只读宿主主题层：`--dsw-alias-*`（表面、文本、描边、状态、主按钮填充）与 `--dsw-radius-*`
圆角刻度，因此跟随明暗切换、字号设置和任何第三方主题，插件侧不拥有任何字面颜色；焦点环来自宿主
`focus.css`，这里只设 `outline-offset`。`scripts/verify-client.mjs`
有一条断言守着「样式表里不许出现 `#hex` / `rgb()`」。

## 冷恢复会带上模型路由

投递到已存会话走 `ctx.agents.resume({ resumeSessionId })` 冷恢复。只有会话 id 不够：driver 只从
`AgentOptions` 解析 provider/model，而 `{{model}}` 提示变量是严格解析的，所以不带路由恢复出来的
agent 第一轮必然失败：`prompt variable "{{model}}" has no value …`。

`src/host/deliver.ts`（`installSessionRoute`，构建到 `lib/deliver.js`）用 `agentDefaultModel.currentSelection()`
作 resume 的种子，再装两个 Agent 作用域监听器（`system-prompt/assemble` 与 `agent/request`），
优先采用会话最后一次请求头里记录的路由。监听器是**守卫式**的：只在 provider/model 仍等于种子时兜底，
用户后来在 Web UI 切换的模型不会被钉回去。

## 明确不做的四件事

1. 不做消息解析 / 过滤 / 内容级去重（只有 key 级幂等）；
2. 不创建会话（本插件只向**已有**会话投递；创建会话是宿主或其它插件的职责）；
3. 不提供查询 / 读取接口（投递是单向的；读会话内容不在本插件的契约里）；
4. 不做 IM 集成：把消息转发到 IM 始终是调用方自己的事。

## 文档地图

| 文档 | 内容 |
|---|---|
| `README.md`（本文） | 对外契约：端点、入口、错误码、威胁模型、运维约束 |
| `docs/DESIGN.md` | v2 的**权威设计记录**：为什么这么定、取舍与边界 |
| `docs/TOOL-CONTRACT.md` | 三个 agent 工具的输入 / 输出 schema 与错误 `details` 字段口径 |
| `locale/*.json` | 中英文文案字典：界面所有可见字符串的唯一来源 |
