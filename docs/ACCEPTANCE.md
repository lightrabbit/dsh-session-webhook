# 验收清单（v2）

> 由 Lead 执行。**每一步都要有可复核的输出**，不允许"看起来正常"。
> 前置：`npm run check` 三绿（host 27 / client 9）。

## 0. 改动前快照

```bash
cd dsh-session-webhook
git log --oneline | head -5
git status --short
# 记住：线上正在给审计会话投递，reload 会打断进行中的回合，挑空档做
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080/api/session-webhook   # 期望 200
```

## 1. 静态门禁

```bash
npm run build && npm run typecheck && npm test
node -e "const s=require('fs').readFileSync('lib/client.js','utf8');
  if(/#[0-9a-fA-F]{3,8}\b/.test(s)||/rgba?\(/.test(s)) throw new Error('client 里出现字面颜色');
  if(!s.includes('__ModuleLoader__.load')) throw new Error('缺 loader 壳');
  if(!s.includes('settings.section')) throw new Error('设置页未进 bundle');
  console.log('bundle ok')"
grep -c "requestHeader" lib/index.js || true   # 冷恢复路由修复仍在
ls -l lib/index.js lib/client.js client.js
```

## 2. Reload（唯一的"破坏性"一步）

```bash
dsh plugin --profile web remove dsh-session-webhook
dsh plugin --profile web add ./dsh-session-webhook
# 期望：插件重新激活；日志里出现 session-webhook ready 行
tail -20 ~/.dsh/web.log | grep -i "session-webhook"
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080/api/session-webhook   # 期望 200
```

失败即回滚：`git revert` 对应提交 → 重装 → 复跑第 1 步。

## 3. 工具面（不需要浏览器）

```bash
# 用一个新会话/子会话验证（避免污染正在工作的会话）
# 期望 Tool.listTools / agent 侧能看到三个工具
# create → 返回 only maskedUrl + urlFiles；list → 能看到自己端点；revoke 自己建的 → 成功
# revoke UI 建的（如 github-notify）→ 必须失败并提示去界面撤销
```

断言点：
- [ ] create 返回值**不含**任何完整 URL / token
- [ ] `urlFiles` 路径存在、权限 600、内容是一行 URL
- [ ] `list` 能看到人类建的端点，但 `createdBy === 'ui'`
- [ ] `revoke` 拒绝撤 `createdBy === 'ui'` 的端点（错误码明确）
- [ ] 同名 create 且 `reuse:false` → `name-taken`，details 带 `{hookId, maskedUrl}`

## 4. 投递闭环（真机）

```bash
URL=$(cat ~/.dsh/session-webhook/urls/<hookId>.url)
curl -s -X POST "$URL" -H 'content-type: application/json' \
  -d '{"text":"验收测试：无需处理","source":"lead-verify"}'
# 期望 202；随后会话日志出现 user/message，source.kind = 'webhook'
```

断言点：
- [ ] 会话确实开始处理（日志有 `turn/start`）
- [ ] `source.kind === 'webhook'`、`provider === 'session-webhook'`、`summary` ≤120
- [ ] 冷恢复路径（目标会话当时不 live）不再出现 `prompt variable "{{model}}" has no value`

## 5. 设置页（浏览器）

```bash
# Playwright：打开 设置 → 插件区 → 本插件页面
```

断言点：
- [ ] 页面出现，标题与 locale 一致（中文）
- [ ] 显示三层配置（YAML / 界面覆盖 / 生效值），`direct` 显示监听地址
- [ ] 新增一个入口（如 `proxy = https://example.test/dsh`）→ 保存 → 重新加载后仍在
- [ ] 保存后 `~/.dsh/session-webhook/settings.json` 内容符合预期，且 **YAML 未被改写**
- [ ] 非法输入（URL 非法 / 默认入口不存在）在本地被拦，中文错误
- [ ] 样式仍是宿主 token（无字面色），控件高度 36px

## 6. urlFile 自愈

```bash
# 在 settings.json 里加一个新入口 → remove/add reload → 检查所有端点都多出该入口的文件
ls ~/.dsh/session-webhook/urls/
# 删掉某个入口 → reload → 对应文件消失，其余不受影响
```

## 7. 回归（原有能力不许退化）

- [ ] 菜单「Webhook 端点…」仍能打开、能建/改名/停用/删除
- [ ] 端点弹层显示 `createdBy` 标注
- [ ] 停用端点 → 403；删除 → 404；限流 → 429；超限 → 413
- [ ] 宿主其它路由未受影响（管理 RPC 通道 `/api` 正常）

## 7.5 验收结果（2026-10-28 23:52–00:11，Lead 执行）
| 项 | 结果 | 证据 |
|---|---|---|
| `npm run check` 前置 | ✅ | host 45 / client 35 / tsc 0 error |
| reload（remove+add） | ✅ | `application: applied`；removed 期间路由 401，重装后 200 |
| urlFile 自愈 | ✅ | 4 条端点各生成 `<id>.url`；目录 700、文件 600、内容单行完整 URL |
| `config/get` 三层 | ✅ | yaml/settings/effective 正确，`directOrigin` 有值 |
| `config/set` | ✅ | settings.json 写入（600）；urlFile 立刻多出 `.proxy.url`；`<id>.url` 随 defaultBase 切换 |
| 限额立即生效 | ✅ | rate 改 2 → capability 立刻 2 → 投递 `202/202/429`（验后已 reset 回 60） |
| `config/reset` 逐键/全量 | ✅ | 逐键只删该组；全量后 settings.json 删除、urlFile 回单入口 |
| 设置页渲染 | ✅ | 导航出现「Webhook 端点」；入口卡/限额卡/来源小字/恢复继承 YAML 均正常 |
| 投递闭环（steer） | ✅ | `resumed:true`；日志 `source.kind=webhook`、`form=notice`、`summary` 正确；`turn/end completed` |
| 冷恢复模型路由 | ✅ | 未出现 `{{model}}` 组装失败 |
| `passive` 守卫 | ✅ | 休眠会话报 `passive-requires-live`（中文文案） |
| 工具隔离 | ✅ | agent 的 `list`/`revoke` 只看/只动自己会话；跨会话报「本会话没有名为 X 的端点」 |
| 菜单弹层回归 | ✅ | 「Webhook 端点…」仍在，弹层三态选择器正常 |
| HTTP 错误码回归 | ✅ | 停用 403、超限 413 |

## 7.6 冷恢复 preset 修复的真机验证（2026-10-29 03:15）

**无需重启 dsh-web** —— 本插件是 `link:` 安装，`dsh plugin remove/add` 会重新 import
`lib/index.js`，Host 侧修复即时生效（本会话此前 3 次 Host 改动都靠这条路径部署）。
注意这与「manifest/client 路径级改动必须重启」不是一回事（见坑九）。

端到端证据：向已降级的 `session-1a2b3c4d`（stored）投递一条消息触发冷恢复，
从会话日志的 `request/header` 事件直接读工具集：

| seq | reason | 工具数 | bash | 说明 |
|---|---|---|---|---|
| 15 | initial | 77 | ✅ | 事故前 |
| 112 | resume | **53** | ❌ | 2026-10-28 冷恢复被降级（本插件所致） |
| 143 | resume | **80** | ✅ | **修复后**：27 个丢失工具全部恢复 |

- 「initial 有而修复后没有的」= **0 个**；
- 修复后比 initial 多 3 个 = 之后新增的 `session_webhook_create/list/revoke`。

另一受害会话 `spawn-5e6f7a8b`（51→26，由外部投递方的真实投递触发）当前是 **live**，
其组合仍是降级态 —— 活着时投递只 `steer` 不 `resume`，要等它变 stored 后再次被恢复
（或重启后首次投递）才会修好。

### 已知问题（待修）

1. ~~工具错误码不进模型上下文~~ ✅ **已修并复验**（`a476e05`）：统一错误出口，失败消息固定
   `[<code>] <中文>`。reload 后真机复验 3/3：`[unknown-endpoint]`、`[bad-request]` ×2。
   注：空的 `name` 由运行时校验兜住（非 schema）——`dsh-tools` 支持的 schema 关键字子集里
   **没有 `minLength`**（`dsh-tools/lib/index.js:34-50`），这是框架限制，不是缺口。
2. **bundle rev 缓存**（见下）：`dsh-client-modules` 的 `pkgMeta` 是进程级永久缓存
   （`dsh-client-modules/lib/index.js:522`、`:722`，全文件无 `.clear()`），**只在进程启动时解析
   `exports["./client"]`**。我们把 client 从根 `client.js` 改到 `lib/client.js` 后，仅 remove/add
   不足以让宿主换路径——验收时临时把新产物镜像回根 `client.js` 才生效。
   **结论：`exports`/`dsh.client` 这类 manifest 级改动必须重启 dsh-web 才生效**（Host 代码改动
   仍可 remove/add）。根 `client.js` 因此**暂不删除**，等一次重启窗口后再删。

## 8. 收尾

- [ ] 删除根 `client.js`（旧产物路径，reload 验证通过后）
- [ ] 更新 `docs/DESIGN.md` 的"已验证/未验证"表
- [ ] 向用户/协调方回执：落盘位置、验证了什么、**没验证什么**、怎么回滚

## 9. v0.3 追加验收（raw 投递 + skill + 改名迁移）

### 9.1 静态门禁

```bash
npm run check   # 期望 host 61 / client 42 / health 9 全绿
# 改名零残留断言（源码/脚本/文档里不再有 session-inject；MIGRATION 文档里允许出现旧名）
! grep -rn "session-inject" src/ scripts/ locale/ package.json cordis.patch.yml
grep -c "session-inject" docs/MIGRATION-v0.2-to-v0.3.md README.md   # 仅迁移/破坏性变更说明里出现
```

### 9.2 本机迁移（按 MIGRATION 文档，reload 窗口内执行）

```bash
# 0. 改动前快照：记下在役端点数量与流水条数（供迁移后对比），数据在 ~/.dsh/session-inject/
# 1. 卸载插件（dsh plugin --profile web remove dsh-session-webhook）
# 2. mv ~/.dsh/session-inject ~/.dsh/session-webhook
# 3. 更新 profile patch 里 basePath: /api/session-inject → /api/session-webhook
# 4. 重装插件（remove/add 或按维护者安排的重启窗口）
# 5. 验证：
curl -s http://127.0.0.1:3080/api/session-webhook | grep -o '"formats":\[[^]]*\]'   # 期望 ["envelope","raw"]
ls ~/.dsh/session-webhook/urls/ | wc -l    # 期望等于第 0 步记下的端点数量（urlFile 已按新前缀重写）
# 6. 外部脚本引用：按 urls/ 的 hookId 对照端点名，逐一确认调用方已换新 URL
```

断言点：
- [ ] 迁移后 `hooks.json` 在新目录、端点数量与迁移前一致、各端点 token 未变、投递幂等键未丢
- [ ] 旧目录消失；`settings.json`/`urls/` 随迁
- [ ] 旧前缀 `/api/session-inject/hooks/<token>` 返回 404（确认断链），新前缀 200/202
- [ ] 回滚演练（可选）：目录 mv 回 + profile patch 改回 + git revert → v0.2 行为恢复

### 9.3 raw 投递闭环（真机）

```bash
URL=$(cat ~/.dsh/session-webhook/urls/<rawHookId>.url)
# JSON：
curl -s -X POST "$URL" -H 'content-type: application/json' -H 'x-github-event: push' \
  -d '{"action":"opened","number":1}'    # 期望 202 {format:"raw"}
# form：
curl -s -X POST "$URL" -H 'content-type: application/x-www-form-urlencoded' -d 'a=1'
# 会话里检查通知消息 → 找到 deliveryId → 磁盘：
jq '.sha256' ~/.dsh/session-webhook/raw/<hookId>/<deliveryId>.json
jq '.action' ~/.dsh/session-webhook/raw/<hookId>/<deliveryId>.body    # 期望 "opened"
sha256sum ~/.dsh/session-webhook/raw/<hookId>/<deliveryId>.body       # 与 sha256 一致
```

断言点：
- [ ] 通知消息含两个文件路径、sha256 前缀、`x-github-event=push`；**不含 token、不含 body 内容**
- [ ] `.json` 元数据含完整 path（含 token）与 `x-hub-signature` 类请求头原值
- [ ] `.body` 与请求字节一致（sha256 校验）；form 投递同样落盘
- [ ] `?mode=queue` 生效；`?idempotencyKey=` 重复投递回 duplicate；`?mode=telepathy` 400
- [ ] envelope 端点回归：`content-type: text/plain` 仍 415；`text` 投递照常
- [ ] 撤销 raw 端点 → `raw/<hookId>/` 目录消失
- [ ] per-hook `maxBodyBytes`：设 1024 后发 2048 字节 → 413

### 9.4 skill 注册

- [ ] 新会话或本会话的 skill 目录里出现 `dsh-session-webhook`
- [ ] `skill dsh-session-webhook` 加载成功，正文含工具速查/raw 读法/安全纪律
- [ ] 没有 skills 服务的 profile（headless 按需验证）启动不报错、日志有跳过行

### 9.5 回归（v0.2 能力不许退化）

- [ ] envelope 投递、幂等、限流、冷恢复（含 preset/模型路由修复）全部照旧
- [ ] 管理面 RPC（`/api/session-webhook-rpc`）与设置页正常
- [ ] 宿主其它路由未受影响
