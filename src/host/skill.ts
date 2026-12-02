/**
 * 插件自带的 skill：告诉模型这个插件怎么用，省掉「读一遍插件代码来理解行为」的 token。
 *
 * 用宿主的 `ctx.skills.register()`（运行时 skill 贡献）注册一条 `dsh-session-webhook`：
 * 同步注册、返回 disposer，随插件 dispose 一起消失。没有 skills 服务的 profile
 * 跳过并 info 一行（与 agent tools 同一模式），不写进 `inject`。
 *
 * 正文是内嵌 markdown 常量：不打包额外文件，构建零改动；内容只描述稳定契约
 * （工具、格式、磁盘布局、安全纪律），不引用实现细节。
 */
import type { Logger } from './types.js';

/** skill 名（kebab-case，与包名一致）。 */
export const SKILL_NAME = 'dsh-session-webhook';

/**
 * skills 服务的最小结构契约（只有 register）。
 *
 * 与 tools 服务同款理由：插件自带 `@deepseek-ai/*` 依赖副本，跨包引用完整类型
 * 会把类型链拉到不在本插件 node_modules 里的传递依赖上；只声明真正调用的方法。
 */
export interface SkillsService {
    register(skill: {
        name: string;
        description: string;
        content: string;
    }): () => void;
}

/** 目录摘要里的一段描述（≤500 字符，dsh-tool-skill 的目录描述上限）。 */
const SKILL_DESCRIPTION = 'Use when wiring external systems (GitHub, GitLab, CI, monitoring scripts, Slack-style webhooks) into the current DSH session, or when a session receives a [webhook: ...] notification to process. Covers creating/revoking per-session webhook endpoints (session_webhook_create/list/revoke), choosing envelope vs raw format, reading raw payloads from disk with jq, and the safety rules (never leak URLs/tokens into the conversation, never bulk-read large payloads).';

/** skill 正文（markdown 指令体）。 */
const SKILL_CONTENT = `# dsh-session-webhook 使用指南

给**当前 DSH 会话**开可撤销的入站 webhook 端点：外部系统（CI、监控脚本、GitHub/Slack 等）POST 一个 URL，就有一条消息进会话。URL 里的 token 决定投给哪个会话；持有 URL 只能投递，不能读会话、不能列其它端点。

## 工具速查

- \`session_webhook_create\`：为**当前会话**建端点（不能跨会话）。参数 \`name\`（会话内唯一）、\`tags\`、\`mode\`、\`format\`、\`maxBodyBytes\`、\`reuse\`。完整 URL 只落本机 urlFile（返回值里是打码地址+文件路径），把文件内容交给外部脚本即可。
- \`session_webhook_list\`：列当前会话全部端点（含 UI 建的）。
- \`session_webhook_revoke\`：撤销端点（URL 立即失效、urlFile 与 raw 载荷目录一起删除）。只能撤 agent 建的；UI 建的报 \`[ui-owned-endpoint]\`，需用户在界面删。
- 同名端点已存在时 create 报 \`[name-taken]\`（错误里带 id 与打码地址）；传 \`reuse: true\` 复用。
- 工具错误消息固定以 \`[<稳定错误码>]\` 开头，可据此决定下一步。

## 端点格式怎么选

- **envelope**（默认）：调用方能控制请求体时用。POST \`{text, source?, mode?, idempotencyKey?}\`，\`text\` 就是进会话的消息正文。
- **raw**：调用方 schema 不可控（GitHub webhook、发往 Slack 式固定 payload）时用。任意 content-type、任意 body 都收，原样落盘成两个本机文件，会话只收到一条事件通知（含文件路径）。请求级参数走 URL 查询串：\`?mode=steer|queue|passive\`、\`?idempotencyKey=...\`。

## raw 通知怎么处理

通知消息形如：

\`\`\`
[webhook: <端点名>] (raw)
收到原始投递：POST，application/json，2389 字节。
event: x-github-event=push
载荷已存本机：元数据 <dir>/<hookId>/<deliveryId>.json；原始字节 <dir>/<hookId>/<deliveryId>.body（sha256=abc123def456，2389 字节）。
用 jq / python3 按需读取所需字段，勿整读大文件进上下文。deliveryId=dl_xxx。
\`\`\`

正确姿势：
- 只读需要的字段：\`jq '.action' /path/to/dl_xxx.body\`（body 是**原样字节**，JSON 直接可解析）。
- 请求头、完整 path、sha256 在同名 \`.json\` 元数据文件里；GitHub HMAC 验签（\`X-Hub-Signature-256\`）以 \`.body\` 的原始字节为输入。
- 二进制载荷（图片/音频等）不要用 read 文本工具整读；用 \`file\`/\`xxd\` 或 python3 处理。
- **不要把整个 payload 读进上下文**——这正是 raw 模式落盘的原因；按需取字段、必要时摘录关键值后即可继续。

## 安全纪律（重要）

- **绝不在会话里复述 webhook 完整 URL 或 token**：会话消息会发给模型供应商，token 在 URL path 里。引用端点用 name/id。读 urlFile 取 URL 时，URL 只进 shell 命令（如 \`curl $(cat file)\`），不进回复文本。
- 载荷文件 0600、目录按不可猜的 hookId/deliveryId 分层；元数据里有全部请求头（含签名 secret），同样不要整读进上下文。
- raw 载荷有留存策略（默认 72h / 每端点 200 条），到期自动清理：收到通知后**尽快处理或摘录关键字段**，别指望文件永远在。

## 投递模式

- \`steer\`：插话——最近步骤边界进来，空闲则立即开一轮（默认，事件处理用它）。
- \`queue\`：排队成下一整轮（不抢占当前回合）。
- \`passive\`：只进上下文不唤醒（仅活会话有效）。

## per-hook 请求体上限

create 时 \`maxBodyBytes\`（字节）可为端点单独设限：≥1024 且 ≤全局上限；缺省跟随全局。要接更大的文件，先让管理员在设置页抬全局上限。
`;

/**
 * 注册插件 skill。
 * @param options skills 服务（已确认存在）、可选 logger。
 * @returns 交给调用方 effect 持有的 disposer。
 */
export function registerWebhookSkill(
    { skills, logger }: { skills: SkillsService; logger?: Logger | null },
): () => void {
    const dispose = skills.register({
        name: SKILL_NAME,
        description: SKILL_DESCRIPTION,
        content: SKILL_CONTENT,
    });
    logger?.info?.('[session-webhook] skill dsh-session-webhook 已注册（会话经 skill 目录自然发现）');
    return dispose;
}

/**
 * 结构化窄化 `ctx.get('skills')`：只认「有 register 函数」的服务。
 * @param value 任意宿主返回值。
 * @returns 是否是 skill 注册面。
 */
export function isSkillsService(value: unknown): value is SkillsService {
    if (value === null || typeof value !== 'object') return false;
    const candidate = value as { register?: unknown };
    return typeof candidate.register === 'function';
}

/** 仅供测试引用的导出（避免测试里复制正文）。 */
export const SKILL_EXPORTS = {
    SKILL_NAME,
    SKILL_DESCRIPTION,
    SKILL_CONTENT,
} as const;
