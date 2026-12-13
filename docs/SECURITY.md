# 安全模型

> 本文是 dsh-session-webhook 的安全模型参考文档，入门与安装见 [README.md](../README.md)。

## 为什么「URL 即会话」

把 `sessionId` 放进请求体，等于让所有调用方共用一份全局凭据；而本机唯一便宜的全局校验
——「同机 / 同局域网」——**根本不是凭据**：只要 Host 监听在被局域访问的地址上，同网段任何一台
机器都能驱动一个带 `bash` 的 agent。

于是把寻址放进 URL 的令牌里：**持有链接 = 可以向这一个会话投递**。投递体里没有任何路由信息，
泄露一条链接只损失一个会话，吊销就是删掉那一条端点。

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
