# dsh-session-webhook 开发约定

本仓是对外发布的插件：**任何入库文件都不得出现特定机器的环境信息**——家目录绝对路径、
内网 IP、机器名、profile 名、用户名等。示例一律用占位符：`$DSH_HOME`、`127.0.0.1:3080`、
`dsh.example`、`wh_xxx` / `dl_yyy`。本文只写与本仓代码、构建、发布相关的内容。

## 提交信息

- **所有提交都必须使用维护者已登记到 GitHub 的 SSH 公钥签名。** 保持
  `commit.gpgsign=true`、`tag.gpgsign=true`、`gpg.format=ssh`；推送前用
  `git log --show-signature` 检查。禁止把未签名提交合入 `master`。
- 发布必须走 `docs/RELEASING.md` 的签名 tag + 人工审批链，禁止手工 `npm publish`。
- **必须用简体中文。** 格式 `type(scope): 中文描述`，`type` 与 `scope` 保留英文，例如
  `fix(delivery): 修正 raw 端点 415 判定`、`docs(migration): 补充数据目录迁移步骤`。
- 正文也用中文；可夹代码标识符、路径、协议字段的原文。
- 多行正文用 `-` 列表，讲清「改了什么 / 为什么 / 怎么验证」，不要只留一行标题。
- 提交信息同样受上面的脱敏约束：不写具体机器的路径、IP、机器名。

## 语言与代码

- `README.md` 与 `docs/` 主语言是简体中文，英文只保留短摘要、代码与字段名。
- 源码注释用中文；**标识符、协议字段、命令、路径保持英文**。
- 面向用户的文案随 UI 语言走（`locale/` 有 zh/en 两份，勿只改一侧）。

## 工程门禁

- 改完跑 `npm run check`（build + typecheck + host / client / health 三套离线用例）。
- `lib/`、`client.js` 是构建产物不入库，勿手改；构建用 `npm run build`。
- 真实 URL、token、webhook 载荷不入库、不进会话日志（见 `.gitignore` 与 `docs/ACCEPTANCE.md`）。
- 新增对外文档示例前自检：不该出现家目录绝对路径、内网地址段、真实端点数量或流水条数。
