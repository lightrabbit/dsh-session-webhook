# 发布手册：签名 tag + 人工审批

本仓的发布物是公共 npm 包 `dsh-session-webhook`。发布采用 **签名版本提交、签名 tag、
不可变候选包、GitHub 人工审批、npm OIDC** 五层约束；禁止从开发机直接 `npm publish`。

## 1. 一次性配置

### GitHub

1. 仓库 Settings → Environments → `npm-publish`，启用 **Required reviewers**，指定维护者。
2. **Deployment branches and tags** 选择受保护的 tag，并添加 `v*.*.*`。
3. `master` 分支保护启用 **Require signed commits**、禁止 force-push / 删除和线性历史；
   本仓是单人维护模型，普通签名提交可以直接推送，不要求单人无法满足的 PR 自审。
   **PR 中的 squash / rebase 合并不保留原作者签名，不应使用**；本地签名提交或 merge commit
   才符合本仓约束。普通 CI 在 push / PR 上独立运行，分支策略不能代替人工发布审批。
4. `v*.*.*` tag ruleset 必须禁止 update 和 deletion；Environment 的 tag 白名单不是防改写规则。
4. 签名私钥仅保存在维护者的安全存储中；GitHub Actions 不需要、也绝不能取得签名私钥。

### npm

在包的 Settings → Trusted Publisher 配置：

| 字段 | 值 |
|---|---|
| Provider | GitHub Actions |
| Organization or user | `lightrabbit` |
| Repository | `dsh-session-webhook` |
| Workflow filename | `release.yml` |
| Environment name | `npm-publish` |
| Allowed actions | 显式勾选 **npm publish**（不能只保留默认的 stage publish） |

这里 **不能留空 Environment**，Allowed actions 也不能只保留默认的 stage 权限。发布 job 只有在 `npm-publish` 环境审批通过后才会获得
`id-token: write` 与 npm 的短期 OIDC 身份；本仓不保存 `NPM_TOKEN`。npm 包的版本不可覆盖，
不要尝试重发同版本。

## 2. 准备签名版本提交

维护者先配置本地签名（公钥必须已经作为 **Signing key** 添加到 GitHub，而不是仅作为
Authentication key）：

```bash
git config --global user.signingkey /path/to/public-signing-key.pub
git config --global gpg.format ssh
git config --global commit.gpgsign true
git config --global tag.gpgsign true
# 本机校验签名时，需在 gpg.ssh.allowedsignersfile 中列出签名邮箱和对应公钥。
```

在正常提交已签名推送、CI 全绿后，运行：

```bash
npm run release:prepare -- patch   # 或 minor / major
```

脚本要求工作区干净、位于 `master`，且远端没有本地未包含的提交；检查提交签名、执行 `npm ci` 和
`npm run check`，更新 `package.json` / `package-lock.json` / `docs/TOOL-CONTRACT.md`，
创建**签名版本提交**与**签名 annotated tag**，但不推送、不发布。

先审查，再按固定顺序推送：

```bash
git log --show-signature -1
git verify-tag vX.Y.Z
git push origin master
git push origin vX.Y.Z
```

**必须先推 `master` 再推 tag。** 发布 CI 要求 tag 指向的提交就是远端 `master` 的 HEAD，
防止给游离提交或未合入代码发包。用 `--follow-tags` 一次性推送不符合本流程。

## 3. 人工审批前能确认什么

tag 只触发 `Release → 校验签名并构建发布候选`，并不授予 npm 发包能力。该 job 会：

1. 验证 tag 必须是 `vX.Y.Z`、指向远端 `master` HEAD，且包版本等于 tag 版本。
2. 通过 GitHub REST API 确认 HEAD 提交显示 `verified: true`、`reason: valid`。
3. 拉取维护者登记在 GitHub 的 **SSH Signing keys**，离线验证 HEAD 和 annotated tag 的签名；
   作者、提交者、tag 签名者必须属于同一签名身份。
4. 查询 npm，确认目标版本尚未发布。
5. 用锁文件执行 `npm ci`，跑 build / typecheck / host / client / health 全套离线用例；
   在构建产物生成后再检查 npm pack 的必要文件，避免误用 checkout 前的空 `lib/`。
6. 生成 `.tgz` 候选包，检查必要文件，计算 SHA-256，并保存为 Actions artifact。
7. 在运行摘要中列出版本、commit、包哈希和本次提交。

核对摘要和 diff 后，到 Actions 的该次运行点击 **Review deployments → Approve and deploy**。
拒绝审批不会产生 npm 版本或 GitHub Release。

## 4. 批准后发生什么

`publish` job 才进入 `npm-publish` 环境并取得最小权限。它只下载候选 artifact、检查
SHA-256 和包内版本，再执行 `npm publish <候选包> --provenance`：**不重新构建、不运行
项目依赖安装或 prepare**。随后用同一个 tarball 创建 GitHub Release。为支持 npm OIDC，
发布 job 会以 `--ignore-scripts` 单独安装固定版本的 npm CLI，不安装本插件的依赖。

Actions 使用固定 commit SHA，构建 job 只有 `contents: read`；发布 job 具有
`contents: read` / `id-token: write`，独立 Release job 才取得 `contents: write` 且无 OIDC。
审批人能确认的字节就是最终发布的字节。

## 5. 边界与故障处理

- **候选包必须放在仓库工作区之外**（`${{ runner.temp }}/release-candidate`）。
  `actions/checkout` 会先清空工作区再克隆；v0.3.8 曾因 download 在 checkout 之前、
  候选包被顺手删掉而在审批后 ENOENT。任何往 job 里加 checkout / clean / 缓存恢复的
  改动都要重新审视这条边界。
- 人工审批降低恶意 tag 直接发供应链包的风险，但不能替代分支保护、安全的私钥存储、
  GitHub 账户 2FA 或另一人的独立代码审查。
- 若已推送错误 tag，先拒绝审批；不要删除已发布版本。代码缺陷通过新的签名 patch 版本修复。
- npm 成功而 Release 失败时，重跑失败的 `release` job：复用原候选 artifact 与哈希，不重新
  执行 npm 发布，也不要求 master 永远停在原提交。`release` 单独使用无 OIDC 的 `github-release`
  环境；npm 发布 job 的完整性恢复检查是额外防线。
- 发布只交付 npm / GitHub Release，**不安装到任何 DSH 实例，也不重启宿主服务**。
- 发布后检查 npm 的版本与 provenance、GitHub Release 附件、tag/commit 的 `Verified` 状态。
