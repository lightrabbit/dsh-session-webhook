# 从 v0.2.x 迁移到 v0.3.0（agent 可执行）

> v0.3.0 把运行时标识从 `session-inject` 全面改名为 `session-webhook`（URL 路径前缀、
> 数据目录、管理 RPC 路由）。**旧端点的 URL 会失效**——token 不变，只换路径前缀。
> 本文档写给 agent 执行：用户说「按迁移文档升级」时照下面做即可。

## 前置检查

```bash
# 1. 当前在用 v0.2.x 且数据目录是旧名
ls "$DSH_HOME/session-inject/hooks.json" 2>/dev/null && echo "需要迁移" || echo "无需迁移（或已迁）"
# 2. 插件版本
grep '"version"' "$(npm root -g 2>/dev/null)/dsh-session-webhook/package.json" 2>/dev/null || true
```

## 步骤

### 1. 升级插件本体

```bash
# npm 安装的用户：
npm install -g dsh-session-webhook@0.3
# link: 本地开发的用户：仓库拉到 v0.3.0 后构建
cd <仓库> && npm run build
```

### 2. 迁移数据目录（旧目录 → 新目录）

**在停投递的窗口内做**（`mv` 是原子的，但插件正在写时换目录有竞态；停 dsh 或确认没有
活跃投递再动）：

```bash
mv "$DSH_HOME/session-inject" "$DSH_HOME/session-webhook"
```

搬过去的内容：`hooks.json`（端点与 token）、`settings.json`（设置页覆盖层）、
`urls/`（URL 文件）。token 全部不变，注册表文档无需手工改。

### 3. 更新 profile 配置里的 basePath

编辑 profile 的 `cordis.patch.yml`（web profile 通常是 `~/.dsh/profiles/web/cordis.patch.yml`
里 `dsh-session-webhook` 条目，或插件包自带的 `cordis.patch.yml`）：

```diff
       config:
-        basePath: /api/session-inject
+        basePath: /api/session-webhook
```

### 4. 重装 / 重载插件并重启

```bash
dsh plugin --profile web remove dsh-session-webhook
dsh plugin --profile web add <插件路径或包名>
# Host 侧改动需要整个进程重启才完全生效（遵循该机器的运维惯例）
```

插件 `apply()` 会：读新目录的 `hooks.json`、按新 basePath 全量重写 `urls/*.url`、
做一次 raw 载荷全量清扫。验证：

```bash
curl -s http://127.0.0.1:3080/api/session-webhook | head -c 300   # 期望 200 能力表
ls "$DSH_HOME/session-webhook/urls/"                                # urlFile 已重写
```

### 5. 更新外部脚本里的旧 URL

**token 不变，只换路径前缀**：`/api/session-inject/hooks/si_xxx` →
`/api/session-webhook/hooks/si_xxx`。从 urlFile 重新取完整 URL 最稳妥：

```bash
url=$(cat "$DSH_HOME/session-webhook/urls/<hookId>.url")
# 如果脚本里硬编码了旧 URL，用 sed 批量换前缀：
sed -i 's#/api/session-inject/hooks/#/api/session-webhook/hooks/#g' <脚本>
```

不知道哪些脚本在用？`urls/` 下每个文件就是一条在役链路（按文件名 hookId 对照
`hooks/list` 的端点名），逐一确认调用方。

### 6.（可选）体验 v0.3 新能力

- raw 端点（接收 GitHub/Slack 等任意 schema）：`session_webhook_create` 传 `format: 'raw'`，
  或界面创建时选「raw」；per-hook 请求体上限传 `maxBodyBytes`。
- 插件 skill：新会话里 `skill dsh-session-webhook` 即得使用指南。

## 回滚

```bash
mv "$DSH_HOME/session-webhook" "$DSH_HOME/session-inject"
cd <插件仓库> && git revert <v0.3 提交> && npm run build
dsh plugin --profile web remove dsh-session-webhook && dsh plugin --profile web add <路径>
# profile patch 的 basePath 改回 /api/session-inject
```

注意：v0.3 之后创建的端点如果记录了 `format: 'raw'`，回滚到 v0.2 会把该字段当未知字段
忽略（端点退回 envelope 行为）；raw 载荷目录留在新目录下不影响 v0.2 运行。
