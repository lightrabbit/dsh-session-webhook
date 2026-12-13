# 配置参考

> 本文是 dsh-session-webhook 的配置参考文档，入门与安装见 [README.md](../README.md)。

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
