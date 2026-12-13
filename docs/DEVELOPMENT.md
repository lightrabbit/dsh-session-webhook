# 开发与维护

> 本文是 dsh-session-webhook 的开发与维护参考文档，入门与安装见 [README.md](../README.md)。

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
插件加载失败。`$DSH_HOME/profiles/web/node_modules/dsh-session-webhook` 是指向本目录的符号链接，
改文件立即落盘——但「落盘」不等于「生效」（见下节）。

### 生效纪律

| 改了什么 | 怎么生效 | 说明 |
|---|---|---|
| Host 半（`src/host/**`） | `npm run build` → **重新 import 该插件 entry** | 三条路任选：① 有管理权限的会话里用 `plugin_manager` 工具对插件 `set_plugin` 关→开——一步 evict + 重新求值 + fiber 重启，**无需重启进程**（dsh 0.2.2-rc.5 实测）；② `dsh plugin --profile web remove/add`；③ 由维护者统一重启 `dsh-web`。被动 HMR 的 `root: []` 不监听源码模块（改 `lib/index.js` 不会自动重载），但 ① 的管理操作走显式 `hmr.reconcileProfile()`，其比对根包含 `link:` 符号链接目标，磁盘上的变化会被看见 |
| Client 半（`src/client/**`） | `npm run build` → 已打开的页面由 `client-hmr` 自动换 bundle；**整页刷新 / 新标签页**要等一次 `dsh-web` 重启 | 启动时缓存的产物 URL 不会变；产物必须原子替换（本仓 `build.mjs` 用 tmp+rename） |
| `package.json`（`exports` / `dsh.*`） | **必须重启进程** | 这些字段只在**启动扫描**时读一次 |

> **纪律**：本机常有多个会话在跑，重启会打断所有进行中的回合。**不要自己重启**——
> 由维护者 / 总协调统一安排 reload 窗口。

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
