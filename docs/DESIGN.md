# dsh-session-webhook 设计说明（v2）

> English abstract: a DSH plugin that gives each session named, revocable inbound webhook endpoints.
> This document records the v2 engineering decisions after the prototype: TypeScript sources with
> Chinese comments, agent-facing tools, named public base URLs, and a settings page.

本文是 v2 的**权威设计记录**；端点契约以 `README.md` 为准。
实现分布在 `src/host/**`（Host）与 `src/client/**`（Web UI），构建产物 `lib/index.js` / `lib/client.js`。

## 1. 定位与边界（不变）

- **一条平台级入站通道**，不是某个业务（GitHub/CI/监控）的专用插件：契约里没有任何业务字段。
- **URL 即会话**：投递体不含 `sessionId`，寻址由 URL 里的令牌完成；一个会话可挂多条链接。
- **不做**：消息解析/过滤/内容去重（只有 key 级幂等）、会话创建、查询接口、任何 IM/GitHub 集成依赖。

## 2. 交付形态的四个决定

### 2.1 一条链接 = 一个会话 + 一条能力

令牌 32 字节随机（`si_` + base64url），存明文于 `$DSH_HOME/session-webhook/hooks.json`（0600）——
与 `.credentials.yaml` 同一威胁模型。持有链接可向**绑定的那一个会话**投递，不能读会话、不能列/改其它端点。

### 2.2 agent 只能管自己的端点

三个工具（`session_webhook_create|list|revoke`）**没有 `sessionId` 参数**，会话一律取 `exec.agent.id`。
跨会话给端点 = 向别的 agent 上下文注入消息，这条路径在 v2 不存在（不是默认关，是没有）。

### 2.3 完整 URL 不进模型上下文

tool result 会进 transcript 并随请求发给模型供应商；`hooks.json` 与 urlFile 留在本机。
因此工具只返回 `maskedUrl`（前 4 后 4）+ **urlFile 路径**，不提供 `reveal` 参数。
这不是"禁止 agent 看到"（它有 fs 工具，`read` 一下就能看到），而是**默认路径不经过模型**，
且让暴露成为一次显式的、可在日志里定位的动作。

### 2.4 端点归属可审计

每条端点记 `createdBy: 'ui' | 'agent'`（存量记录按 `'ui'`）。**工具的 revoke 只能撤 `agent` 建的**；
撤 UI 建的要报错并提示去界面撤销——避免 agent 静默拆掉人手工配的链路（如 GitHub 通知脚本的 `github-notify`）。

## 3. 命名入口（publicBaseUrls）

概念区分：**端点决定"谁收"，入口决定"怎么到达"**。同一 token 可以有多条可达路径。

```yaml
config:
  publicBaseUrls:            # 全部可选
    direct: http://127.0.0.1:3080
    proxy:  https://dsh.corp.example/dsh
  defaultBase: direct        # 可选，默认 direct
```

- **`direct` 恒存在**，默认取 `webServer.getOrigin()`；配置显式给了 `direct` 就覆盖（隐式默认 + 可覆盖）。
- 名称 `^[a-z][a-z0-9-]*$`；URL 必须 `http(s)` 绝对地址，不含 query/hash；去尾斜杠。
- `defaultBase` 必须存在于映射里，否则**启动即报错**（fail-loud，不回落）。
- 拼接：`base + basePath + '/hooks/' + token`，带前缀的反代由 `publicBaseUrls` 自理。

**base URL 是管理员配置，agent 不可指定**：urlFile 是给外部脚本读的，agent 写错或写坏一个域名，
后果是"外部脚本把内容 POST 到别处 + 真会话收不到"——一次操作同时造成外泄与静默断链。

## 4. urlFile

```
$DSH_HOME/session-webhook/urls/<hookId>.url            ← default 入口（`cat` 惯用法）
$DSH_HOME/session-webhook/urls/<hookId>.<name>.url     ← 其余入口
```

- 目录 0700、文件 0600、内容一行完整 URL。
- **`apply` 时按当前 base 集合全量重写**：base 是配置、改它必重启，重启即自愈，不会留下指向旧域名的文件。
- `revoke` 删除该端点全部文件；UI 撤销与工具撤销走同一处。
- `list` 只在文件存在时返回路径；UI 建的端点同样有文件（消费方不关心是谁建的）。

## 5. 管理面与设置页

- 投递路由：`webServer.register({kind:'prefix', path:'/api/session-webhook'})`，无鉴权、靠 URL 令牌。
- 管理路由：`connection.fetch.register({path:'/api/session-webhook-rpc', methods:['POST']})`，
  由 Connection 做 cookie 准入；业务方法在 payload 里（该路由是**精确路径**，不是前缀）。
- 方法：`hooks/list|create|update|reveal|revoke` + `config/get|config/set`。
- 设置页注册 `settings.section`（整页），用 GUI 改 `publicBaseUrls` / `defaultBase` / 三个限额。

### 5.1 配置来源与优先级（2026-10-28 定）

界面保存的配置写 **`$DSH_HOME/session-webhook/settings.json`**，不写 profile 的
`cordis.patch.yml`。理由：`ctx.configEditor.edit` 会触发该 loader entry 重建，且只有
`.volatile()` 字段是无损热更新；而本功能改动的只是 URL 拼接与限额，不值得为此牵动 Loader。

优先级是**确定的三层**，不允许"两处都能配、谁赢不知道"：

```
生效值 = settings.json（键存在时） > YAML Config > 隐式默认（direct = getOrigin()）
```

`config/get` 因此返回 `yaml` / `settings` / `effective` 三层视图，设置页据此显示
"YAML 设了 X，被界面覆盖为 Y"，避免配置来源被藏起来。`direct`（监听地址）取不到时
返回 `null` + `directError`，**不静默成空串**。

## 6. 投递语义（不变）

| mode | 行为 | UI 标签 |
|---|---|---|
| `steer` | 最近步骤边界插入；空闲则立即开一轮 | 插话 |
| `queue` | 不打断，排成下一整轮 | 排队 |
| `passive` | 只进上下文，不唤醒 | 静默 |

消息 `source` 是 `kind:'webhook'`（不是 `user`），UI 渲染成「收到外部事件」卡片；
正文首行 `[webhook: <name>]` 标明来源端点。副作用：webhook 投递不触发会话标题生成。

## 6a. raw 投递（v0.3 新增）

**动机**：envelope 契约要求调用方能 POST `{text,...}` 的 JSON 信封，但 GitHub webhook、
发往 Slack 式系统的 outbound URL 只会发**固定 schema** 的 payload——这类调用方在 v0.2 之前
根本接不进来。raw 格式让端点接受任意 content-type 与任意 body。

**四个关键决定**：

1. **格式是端点属性，不做请求级探测**：GitHub 没法往 payload 里加字段说「我是 raw」；
   自动探测会在「恰好长得像信封的业务 payload」上产生歧义。建端点时定 `format`。
2. **body 原样字节单独落文件**（`<deliveryId>.body`，不解析不转码）：
   - GitHub `X-Hub-Signature-256` 一类 HMAC 验签以「服务端收到的原始字节」为输入，
     重序列化的 JSON 验签必败；
   - `jq '.x' <body文件>` 直接可用；
   - 元数据（method、完整 path、全部请求头原值、sha256）在 `<deliveryId>.json`，
     恒小、可整读，是取证与验签的真相源。
3. **通知消息只含位置，不含内容**：`[webhook: <name>] (raw)` + method/content-type/字节数 +
   事件头白名单（`x-github-event`/`x-gitlab-event`/`x-event-key`）的值 + 两个文件绝对路径 +
   sha256 前 12 位 + deliveryId + jq 提示。**绝不进 URL/token**（token 在 path 里，消息会发
   给模型供应商），也绝不进 body 内容——防上下文撑爆正是这个设计的出发点；其余请求头只给
   名字（签名头是秘密，值只在磁盘上）。
4. **写盘在请求路径内同步完成**：失败回 5xx（`payload-write-failed`），GitHub 这类调用方
   会重试；绝不出现「202 已受理但文件不存在」。

**请求级参数走查询串**：`?mode=`（非法 400）、`?idempotencyKey=`、`?wait=1` 与既有机制
同款——raw 的 payload 不可控，URL 是调用方唯一能带参数的地方。

**留存**：TTL（`rawRetentionHours`，默认 72h）+ 每端点上限（`rawFilesPerHook`，默认 200），
每次 raw 投递惰性清扫（异步、失败只告警）+ apply 时全量清扫（对齐 urlFile 的自愈模式）；
撤销端点删除整个 `raw/<hookId>/` 目录（control 与 tools 两处 revoke 都接了）。

**沙箱与读面**：DSH 沙箱三档只管控写、不限制读（宿主文档实证）——载荷写入与清扫都在
host 进程，会话侧任何档位都能读；路径含不可猜的 hookId/deliveryId（事实 capability），
0600 挡其他系统用户。管理员可用 `rawDir` 把载荷挪到会话工作区（远端 SSH 会话场景）。

**per-hook `maxBodyBytes`**：`HookRecord.maxBodyBytes`（undefined=跟随全局），取值域
`[1024, 全局上限]`——全局值是管理员护栏，要接更大的文件先抬全局。envelope 与 raw 两种
格式共用这个上限（envelope 的 `maxTextBytes` 仍全局）。

## 6b. 插件 skill（v0.3 新增）

`ctx.skills.register()` 注册 `dsh-session-webhook`（运行时 skill 贡献，无 skills 服务的
profile 跳过）。正文是内嵌 markdown 常量（不打包文件、构建零改动），内容为稳定契约：
三工具速查、envelope vs raw 选型、raw 读载荷姿势、安全纪律、留存与模式建议。目的：让
agent 一次 `skill` 调用就拿到全部行为契约，省掉读源码的 token。

## 6c. 全层改名（v0.3 破坏性变更）

v0.2 只改了包名（`dsh-session-webhook`），运行时标识整层仍是 `session-inject`（basePath、
RPC 路由、cordis `name`、数据目录）。v0.3 借用户量近零的窗口把整层理顺：**旧 URL 失效**
（token 不变只换前缀）、数据目录一次性 `mv`。迁移文档 `docs/MIGRATION-v0.2-to-v0.3.md`
随包发布，用户可以让 agent 照做。决定性理由：再晚改，破坏面只会更大。

## 7. 工程约定

- **TypeScript**，`strict: true`；**注释与文档中文为主**，英文摘要一屏。
- 构建：host 用 `tsc` 直出 ESM（无第三方 CJS 依赖）；client 用 esbuild 打单文件并包
  `window.__ModuleLoader__.load({id, factory})`。
- 产物路径固定 `lib/index.js` / `lib/client.js`（profile 是 `link:` 安装，路径变了就断）。
- 验证：`scripts/verify-host.mjs` + `scripts/verify-client.mjs` 离线桩测试；真机验证由 Lead 统一做。
- 生效：先 `npm run build`。改 Host 半 → 重新 import 该 entry：有管理权限的会话用
  `plugin_manager` 工具 `set_plugin` 关→开即可（无需重启进程，dsh 0.2.2-rc.5 实测；
  也可 `dsh plugin remove/add` 或一次进程重启）；
  改 Client 半 → 已打开的页面由常驻的 `client-hmr`（500ms stat 产物 + SSE）自动换 bundle，
  **整页刷新 / 新标签页**在重启前仍可能取到启动时缓存的旧产物 URL（改过 `exports` 时尤其明显）。
  **不要自行重启 dsh-web**（会打断所有在跑的会话）：安装与重载窗口由维护者统一安排。

## 8. 工具错误契约

三个 agent 工具**共用一个错误出口**：失败消息固定为 `[<稳定错误码>] <中文说明>`，details 追加为
`（k=v，…）`。原因：`defineTool` 的 execute 抛错后，框架转 isError 结果时**只把 message 给模型**
（`dsh-tools/lib/index.js:1044`、`:3591`），`code` 与 `details` 不会进上下文，所以必须把 code 编进文本。

真实 bug（非业务错误）以 `[internal]` 开头，不冒充业务错误。

`revoke`/`update` 的目标查找是**会话作用域**的：跨会话端点一律报 `[unknown-endpoint]`，
**有意不区分**「存在但不属于你」——区分就等于提供跨会话枚举通道（可拿名字探测别人有没有该端点）。

## 9. 待办与已知限制

- 设置页保存后**立即生效**（见 §5.1）：原地替换 `RuntimeConfig`、重建投递 handler（限流器/上限）、
  按新入口重写 urlFile；不需要插件重载、更不需要重启 dsh-web。YAML 层同键的新值会被
  `settings.json` 覆盖，这是刻意的单向优先级。
- UI 的多入口展示：v2 先只在「已创建」区块按入口名列路径，完整 URL 仍只在界面「显示」时揭示 default 入口。
- 场景与验收见 `README.md`。
