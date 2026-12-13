/**
 * 三个 agent 工具：`session_webhook_create` / `session_webhook_list` / `session_webhook_revoke`。
 *
 * 与 UI 管理面共用同一份 store、同一套入口解析与 urlFile 重写；区别只在两处访问约束：
 *
 *   1. **没有 `sessionId` 参数**：会话一律取 `exec.agent.id`。跨会话给端点等于向别的
 *      agent 上下文注入消息，这条路径在 v2 不存在（不是默认关，是没有）。
 *   2. **没有 `reveal` 参数**：完整 URL 永不进 tool result（会进 transcript 并发给模型
 *      供应商），只回 `maskedUrl`（前 4 后 4）与 urlFile 路径。这不是"禁止 agent 看到"
 *      （它有 fs 工具，读一下就能看到），而是默认路径不经过模型。
 *
 * 撤销权限：工具只能撤 `createdBy === 'agent'` 的端点；UI 建的要报错并提示去界面撤销
 * ——避免 agent 静默拆掉人手工配的链路（如 GitHub 通知脚本的 `github-notify`）。
 *
 * **错误出口（所有工具共用 `withToolErrors`）**：`defineTool` 把 execute 的抛出物转成
 * isError 时只保留 message 文本（`@deepseek-ai/dsh-tools` 的 failure 归一化），`code` 与
 * `details` 都不会进模型上下文。所以这里统一把领域错误重抛成
 * `[<code>] <中文说明>（details 进文本）`，真实 bug 重抛成 `[internal] <原始说明>`：
 * 模型因此能用固定前缀解析 code 决定「换名字 / 去界面撤销 / 重试」，同时不把内部异常
 * 伪装成业务错误。
 *
 * `@deepseek-ai/dsh-tools` 是**可选**依赖：没有 tools 服务的 profile 也要能起来。
 * 因此本模块不写进 `inject`，由 index.ts 用 `ctx.get('tools')` 拿到后按需注册，
 * 并用结构化类型守卫窄化（cordis 的 `get` 返回 `any`，这里立刻收成 `unknown`）。
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { InjectError, fail } from './errors.js';
import type { ErrorDetails } from './errors.js';
import { hookView, normalizeFormat, normalizeHookBodyLimit, normalizeMode, normalizeName, normalizeTags, type HookRecord, type HookStore } from './store.js';
import type { RawPayloadStore } from './payload.js';
import type { RuntimeConfig } from './bases.js';
import type { Logger } from './types.js';
import type { UrlFiles } from './urlfile.js';

/**
 * 工具错误出口的载体：`message` 形如 `[<code>] <中文说明>`，同时保留结构化的 `code`
 * 供离线测试断言（框架只把 message 交给模型，`code` 字段本身到不了模型）。
 */
export class ToolError extends Error {
    /** 稳定错误码（`internal` 表示真实 bug，不是业务错误）。 */
    readonly code: string;
    /** 原始异常，便于宿主日志排查（不透给模型）。 */
    readonly cause: unknown;

    /**
     * @param code 稳定错误码。
     * @param message 已经带 `[<code>]` 前缀的完整 message。
     * @param cause 原始抛出物。
     */
    constructor(code: string, message: string, cause?: unknown) {
        super(message);
        this.name = 'ToolError';
        this.code = code;
        this.cause = cause;
    }
}

/**
 * 把一个 `InjectError` 折成模型可见的错误文本（`details` 一并进文本）。
 * @param error 领域错误。
 * @returns 带 `[<code>]` 前缀的新错误。
 */
function toolErrorFromInject(error: InjectError): ToolError {
    return new ToolError(error.code, `[${error.code}] ${error.message}${formatDetails(error.message, error.details)}`, error);
}

/**
 * 把细节字段拼成人类可读后缀；**已经出现在 message 里的值不重复拼**（例如 `name-taken`
 * 的 message 本来就带 id 与打码地址）。
 * @param message 原始中文说明。
 * @param details 领域错误的附加细节。
 * @returns `"（k=v，k2=v2）"` 或空串。
 */
function formatDetails(message: string, details: ErrorDetails): string {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(details)) {
        if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
        const text = String(value);
        if (text === '' || message.includes(text)) continue;
        parts.push(`${key}=${text}`);
    }
    return parts.length === 0 ? '' : `（${parts.join('，')}）`;
}

/**
 * 三个工具共用的错误出口。
 *
 * - `InjectError` → `[<code>] <中文说明>`（details 追加进文本）；
 * - 其它异常 → `[internal] <原始说明>`，code 固定 `internal`：真实 bug 不冒充业务错误，
 *   但模型仍能看出「这不是你调用方式的问题」。
 * @param action 工具主体。
 * @returns 工具主体的返回值。
 */
export async function withToolErrors<T>(action: () => Promise<T>): Promise<T> {
    try {
        return await action();
    } catch (error) {
        if (error instanceof InjectError) throw toolErrorFromInject(error);
        const message = error instanceof Error ? error.message : String(error);
        throw new ToolError('internal', `[internal] ${message}`, error);
    }
}

/** 工具注册面的最小结构（只有 register；用于可选服务窄化）。 */
export interface ToolRegistryLike {
    register(definition: ToolDefinition): () => void;
}

/** 注册三个工具所需的宿主面。 */
export interface WebhookToolsOptions {
    /** 已确认存在的 tools 服务。 */
    tools: ToolRegistryLike;
    /** 端点注册表。 */
    store: HookStore;
    /** 现取生效配置：`config/set` 之后这里返回新对象，工具无需重启。 */
    getConfig: () => RuntimeConfig;
    /** 现取 urlFile 管理器（defaultBase 变了会换实例）。 */
    getUrlFiles: () => UrlFiles;
    /** raw 载荷管理器；revoke 时清理该端点的载荷目录。 */
    payloads?: RawPayloadStore | null;
    logger?: Logger | null;
}

/**
 * 结构化窄化 `ctx.get('tools')`：只认「有 register 函数」的服务。
 * 原因：cordis 的 `get` 签名返回 `any`，直接把 `any` 传下去会让本工程的
 * `strict` 约束失效；这里用 unknown + 类型守卫，把判断写在一个地方。
 * @param value 任意宿主返回值。
 * @returns 是否是工具注册面。
 */
export function isToolRegistry(value: unknown): value is ToolRegistryLike {
    if (value === null || typeof value !== 'object') return false;
    const candidate = value as { register?: unknown };
    return typeof candidate.register === 'function';
}

/** 每次工具返回都只带这些字段的端点投影（不含 token / 完整 URL）。 */
interface ToolEndpointView {
    id: string;
    sessionId: string;
    name: string;
    mode: string;
    format: string;
    /** 该端点的请求体上限；缺省表示跟随全局。 */
    maxBodyBytes?: number;
    tags: string[];
    enabled: boolean;
    maskedUrl: string;
}

/**
 * 取调用会话 id；工具没有 sessionId 参数，这是唯一来源。
 * @param exec 工具执行上下文。
 * @returns 会话 id。
 */
function sessionIdOf(exec: { agent?: { id: string } }): string {
    const agent = exec.agent;
    if (agent === undefined || typeof agent.id !== 'string' || agent.id === '') {
        throw fail(400, 'no-session', '该工具只能由会话内的 agent 调用（缺少 exec.agent.id）');
    }
    return agent.id;
}

/** 端点投影：store 视图 + 工具口径的 `mode` 字段名。 */
function endpointView(hook: HookRecord): ToolEndpointView {
    const view = hookView(hook);
    return {
        id: view.id,
        sessionId: view.sessionId,
        name: view.name,
        mode: view.defaultMode,
        format: view.format,
        ...(view.maxBodyBytes === undefined ? {} : { maxBodyBytes: view.maxBodyBytes }),
        tags: [...view.tags],
        enabled: view.enabled,
        maskedUrl: view.maskedUrl,
    };
}

/** 端点公共字段的 schema 片段（create 与 list 共用）。maxBodyBytes 可选（缺省=跟随全局）。 */
function endpointFields(): {
    id: { type: 'string'; required: true };
    sessionId: { type: 'string'; required: true };
    name: { type: 'string'; required: true };
    mode: { type: 'string'; required: true };
    format: { type: 'string'; required: true };
    maxBodyBytes: { type: 'integer' };
    tags: { type: 'array'; items: { type: 'string' }; required: true };
    enabled: { type: 'boolean'; required: true };
    maskedUrl: { type: 'string'; required: true };
} {
    return {
        id: { type: 'string', required: true },
        sessionId: { type: 'string', required: true },
        name: { type: 'string', required: true },
        mode: { type: 'string', required: true },
        format: { type: 'string', required: true },
        maxBodyBytes: { type: 'integer' },
        tags: { type: 'array', items: { type: 'string' }, required: true },
        enabled: { type: 'boolean', required: true },
        maskedUrl: { type: 'string', required: true },
    };
}

/** 可空字符串字段的 schema 片段（最近使用时间等未使用过时为 null）。 */
function nullableString(): { oneOf: readonly [{ type: 'string' }, { type: 'null' }]; required: true } {
    return {
        oneOf: [{ type: 'string' }, { type: 'null' }] as const,
        required: true,
    };
}

/** list 返回的单个端点（公共字段 + 归属与使用情况 + urlFile 路径）。 */
function listedEndpointFields() {
    return {
        ...endpointFields(),
        createdBy: { type: 'string', required: true },
        createdAt: { type: 'string', required: true },
        lastUsedAt: nullableString(),
        lastStatus: nullableString(),
        deliveryCount: { type: 'integer', required: true },
        urlFiles: { type: 'object', additionalProperties: true, required: true },
    } as const;
}

/**
 * 注册三个工具。
 * @param options 宿主面（tools / store / 现行配置 / urlFile 管理器）。
 * @returns 一次性的 disposer，撤销全部三个注册。
 */
export function registerWebhookTools(options: WebhookToolsOptions): () => void {
    const { tools, store, getConfig, getUrlFiles, payloads, logger } = options;

    const create = defineTool({
        name: 'session_webhook_create',
        description: '为**当前会话**创建一条入站 webhook 端点，并把完整 URL 写到本机 urlFile（返回值里只给打码地址与文件路径，'
            + '不返回完整 URL）。端点的用途是让外部脚本（CI、监控、通知）向本会话投递一条消息：持有该 URL 即可投递，'
            + '但不能读会话、不能列/改其它端点。一个会话可以有多条端点，按 name 区分。'
            + '同名端点已存在时默认报 name-taken（错误里带 id 与打码地址）；传 reuse: true 可复用已有端点（created: false），'
            + '复用不会修改它的标签/模式/格式/创建者。本工具创建的端点（createdBy: agent）只能由本工具撤销，UI 建的需在界面撤销。'
            + 'format 选 envelope（默认）时外部脚本 POST 一个 {text, source?, mode?, idempotencyKey?} 的 JSON 信封；'
            + '选 raw 时接受任意 content-type 与任意 body（GitHub/Slack 等 Schema 不可控的调用方用它），'
            + '插件把请求原样字节落成本机文件（元数据 .json + 原始字节 .body），会话只收到一条含文件路径的事件通知，'
            + '收到后用 jq/python3 按需读文件，避免大 payload 撑爆上下文。'
            + 'maxBodyBytes 可为端点单独设请求体上限（字节，不小于 1024、不大于全局上限；缺省跟随全局）。'
            + '失败时返回的错误消息固定以 `[<稳定错误码>]` 开头（例如 `[ui-owned-endpoint]`、`[name-taken]`），可据此决定下一步（换名字 / 去界面撤销 / 重试）。',
        parameters: {
            name: {
                type: 'string',
                required: true,
                description: '端点名（当前会话内唯一，如 github-notify、gitlab-ci）。用作消息标签与 urlFile 文件名的一部分。',
            },
            tags: {
                type: 'array',
                items: { type: 'string' },
                description: '可选标签，最多 6 个（如 ["github","notify"]），只用于列表过滤与可读性。',
            },
            mode: {
                type: 'string',
                enum: ['steer', 'queue', 'passive'],
                description: '端点默认投递模式：steer 插话（最近步骤边界，空闲则立即开一轮）、queue 排队（下一整轮）、'
                    + 'passive 静默（只进上下文，不唤醒）。默认 steer。raw 端点也可以在 URL 上用 ?mode= 每次覆盖。',
            },
            format: {
                type: 'string',
                enum: ['envelope', 'raw'],
                description: '端点格式。envelope（默认）：调用方 POST 固定 JSON 信封 {text,...}，消息正文就是 text；'
                    + 'raw：接受任意 schema/任意 content-type（GitHub、Slack 等），请求原样字节落盘为两个本机文件，'
                    + '会话收到的是含文件路径与 sha256 的事件通知（不含 URL/token）。发固定 schema 的外部系统选 raw。',
            },
            maxBodyBytes: {
                type: 'integer',
                description: '该端点自己的请求体上限（字节）。有效域：≥1024 且 ≤全局 maxBodyBytes（上限值见 list 的全局配置；'
                    + '要接更大的文件需先让管理员在设置页抬高全局上限）。缺省跟随全局上限。',
            },
            reuse: {
                type: 'boolean',
                description: '同名端点已存在时是否直接复用（true）还是报错（默认 false）。复用不会修改已有端点的配置。',
            },
        },
        output: {
            schema: {
                type: 'object',
                properties: {
                    created: { type: 'boolean', required: true },
                    endpoint: {
                        type: 'object',
                        properties: endpointFields(),
                        additionalProperties: false,
                        required: true,
                    },
                    defaultBase: { type: 'string', required: true },
                    urlFiles: { type: 'object', additionalProperties: true, required: true },
                },
                additionalProperties: false,
            },
            render: (_args, value) => [{
                type: 'text',
                text: value.created
                    ? `已创建 webhook 端点「${value.endpoint.name}」（id: ${value.endpoint.id}，模式 ${value.endpoint.mode}，格式 ${value.endpoint.format}，`
                        + `打码地址 ${value.endpoint.maskedUrl}）。完整 URL 已写到本机 urlFile（默认入口 ${value.defaultBase}）：`
                        + `${formatUrlFiles(value.urlFiles)}。把该文件内容交给外部脚本即可投递；撤销用 session_webhook_revoke。`
                        + (value.endpoint.format === 'raw'
                            ? '该端点是 raw 格式：任意 content-type/body 都会被原样落盘，会话收到的是含文件路径的通知。'
                            : '')
                    : `已复用当前会话已有的 webhook 端点「${value.endpoint.name}」（id: ${value.endpoint.id}，`
                        + `创建者见 list，模式 ${value.endpoint.mode}，格式 ${value.endpoint.format}，打码地址 ${value.endpoint.maskedUrl}）。urlFile：`
                        + `${formatUrlFiles(value.urlFiles)}。`,
            }],
        },
        async execute(args, exec) {
            return withToolErrors(async () => {
                const sessionId = sessionIdOf(exec);
                const name = normalizeName(args.name);
                const tags = normalizeTags(args.tags);
                const defaultMode = normalizeMode(args.mode);
                const format = normalizeFormat(args.format);
                const config = getConfig();
                const urlFiles = getUrlFiles();
                // 先确认入口集合可解析（direct origin 现取）：取不到就别建端点，
                // 避免「建了却写不出 urlFile」。显式配置了 direct 时不依赖 origin。
                config.bases.bases();

                const existing = store.list(sessionId).find((hook) => hook.name === name);
                let hook: HookRecord;
                let created: boolean;
                if (existing !== undefined) {
                    if (args.reuse !== true) {
                        const maskedUrl = hookView(existing).maskedUrl;
                        throw fail(409, 'name-taken',
                            `当前会话已有名为「${name}」的端点（id: ${existing.id}，打码地址：${maskedUrl}）。`
                            + '如需直接复用它，请传 reuse: true；要新建请换一个名字。',
                            { hookId: existing.id, maskedUrl });
                    }
                    hook = existing;
                    created = false;
                } else {
                    hook = await store.create({
                        sessionId,
                        name,
                        tags,
                        defaultMode,
                        format,
                        // per-hook 上限受全局顶约束（要更大先抬全局）。
                        ...(args.maxBodyBytes === undefined ? {} : {
                            maxBodyBytes: normalizeHookBodyLimit(args.maxBodyBytes, config.limits.maxBodyBytes),
                        }),
                        // UI 建的是 'ui'，工具建的是 'agent'；撤销权限按这个字段判定。
                        createdBy: 'agent',
                    });
                    created = true;
                }

                const urls = config.bases.urlsFor(config.basePath, hook.token);
                // 写是幂等的，并且会顺手清掉该端点已失效的入口文件：复用分支也重写一次。
                const written = await urlFiles.write(hook.id, urls);
                const expected = Object.keys(urls).length;
                if (Object.keys(written).length < expected) {
                    logger?.warn?.(`[session-webhook] 端点 ${hook.id} 的 urlFile 未全部写入（${Object.keys(written).length}/${expected}）`);
                }
                return {
                    created,
                    endpoint: endpointView(hook),
                    defaultBase: config.bases.defaultBase,
                    urlFiles: written,
                };
            });
        },
    });

    const list = defineTool({
        name: 'session_webhook_list',
        description: '列出**当前会话**的全部 webhook 端点（包括在 Web 界面里创建的）。返回每条端点的 id、名称、模式、标签、'
            + '是否启用、创建者（ui/agent）、打码地址、最近使用情况与已存在的 urlFile 路径；不返回完整 URL。'
            + '只有 createdBy 为 agent 的端点可以用 session_webhook_revoke 撤销。'
            + '失败时返回的错误消息固定以 `[<稳定错误码>]` 开头（例如 `[ui-owned-endpoint]`、`[name-taken]`），可据此决定下一步（换名字 / 去界面撤销 / 重试）。',
        parameters: {},
        output: {
            schema: {
                type: 'object',
                properties: {
                    endpoints: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: listedEndpointFields(),
                            additionalProperties: false,
                        },
                        required: true,
                    },
                },
                additionalProperties: false,
            },
            render: (_args, value) => {
                if (value.endpoints.length === 0) {
                    return [{ type: 'text', text: '当前会话还没有 webhook 端点；可用 session_webhook_create 创建。' }];
                }
                const lines = value.endpoints.map((endpoint) => {
                    const files = formatUrlFiles(endpoint.urlFiles);
                    return `- ${endpoint.name}（id: ${endpoint.id}，${endpoint.mode}，${endpoint.format}，${endpoint.createdBy} 建，`
                        + `${endpoint.enabled ? '启用' : '停用'}，投递 ${endpoint.deliveryCount} 次`
                        + `${endpoint.lastStatus === null ? '' : `，最近 ${endpoint.lastStatus}`}）urlFile：${files}`;
                });
                return [{ type: 'text', text: `当前会话共 ${value.endpoints.length} 个 webhook 端点：\n${lines.join('\n')}` }];
            },
        },
        async execute(_args, exec) {
            return withToolErrors(async () => {
                const sessionId = sessionIdOf(exec);
                const config = getConfig();
                const urlFiles = getUrlFiles();
                const baseNames = config.bases.names();
                const endpoints: ListedEndpoint[] = [];
                for (const hook of store.list(sessionId)) {
                    const endpoint = endpointView(hook);
                    endpoints.push({
                        ...endpoint,
                        createdBy: hook.createdBy ?? 'ui',
                        createdAt: hook.createdAt,
                        lastUsedAt: hook.lastUsedAt ?? null,
                        lastStatus: hook.lastStatus ?? null,
                        deliveryCount: hook.deliveryCount ?? 0,
                        urlFiles: await urlFiles.existing(hook.id, baseNames),
                    });
                }
                return { endpoints };
            });
        },
    });

    const revoke = defineTool({
        name: 'session_webhook_revoke',
        description: '撤销**当前会话**的一条 webhook 端点（URL 立即失效，同会话其它端点不受影响），并删除它的 urlFile。'
            + '参数 id 与 name 只能给一个。只能撤销 createdBy 为 agent（即本工具或同会话 agent 创建）的端点；'
            + 'UI 里创建的端点会报 ui-owned-endpoint，请在侧边栏会话行的菜单「Webhook 端点…」里删除。'
            + '失败时返回的错误消息固定以 `[<稳定错误码>]` 开头（例如 `[ui-owned-endpoint]`、`[name-taken]`），可据此决定下一步（换名字 / 去界面撤销 / 重试）。',
        parameters: {
            id: { type: 'string', description: '端点 id（与 name 二选一）。' },
            name: { type: 'string', description: '端点名（与 id 二选一）。' },
        },
        output: {
            schema: {
                type: 'object',
                properties: {
                    revoked: { type: 'boolean', required: true },
                    id: { type: 'string', required: true },
                    name: { type: 'string', required: true },
                },
                additionalProperties: false,
            },
            render: (_args, value) => [{
                type: 'text',
                text: `已撤销 webhook 端点「${value.name}」（id: ${value.id}）：该 URL 立即失效，对应的 urlFile 已删除。`,
            }],
        },
        async execute(args, exec) {
            return withToolErrors(async () => {
                const sessionId = sessionIdOf(exec);
                const id = args.id === undefined ? undefined : args.id.trim();
                const name = args.name === undefined ? undefined : args.name.trim();
                // schema 不能表达互斥，这里做运行时校验并给出明确报错。
                if (id !== undefined && name !== undefined) {
                    throw fail(400, 'bad-request', 'id 与 name 只能提供一个');
                }
                if (id === undefined && name === undefined) {
                    throw fail(400, 'bad-request', '必须提供 id 或 name 之一');
                }
                const hook = resolveOwnedEndpoint(store, sessionId, { id, name });
                if ((hook.createdBy ?? 'ui') !== 'agent') {
                    throw fail(409, 'ui-owned-endpoint',
                        `端点「${hook.name}」由界面创建，工具不能撤销。请在侧边栏会话行的菜单「Webhook 端点…」里删除它。`);
                }
                await store.revoke(hook.id);
                // 端点已经删了（URL 立即失效）：urlFile / raw 载荷清理失败只告警，不让工具报「撤销失败」
                // 诱导模型重试（重试只会拿到 unknown-endpoint）。
                try {
                    await getUrlFiles().remove(hook.id);
                } catch (error) {
                    const reason = error instanceof Error ? error.message : String(error);
                    logger?.warn?.(`[session-webhook] 端点 ${hook.id} 已撤销，但 urlFile 清理失败：${reason}`);
                }
                if (payloads !== undefined && payloads !== null) {
                    try {
                        await payloads.remove(hook.id);
                    } catch (error) {
                        const reason = error instanceof Error ? error.message : String(error);
                        logger?.warn?.(`[session-webhook] 端点 ${hook.id} 已撤销，但 raw 载荷清理失败：${reason}`);
                    }
                }
                return { revoked: true, id: hook.id, name: hook.name };
            });
        },
    });

    const disposers = [tools.register(create), tools.register(list), tools.register(revoke)];
    return () => {
        for (const dispose of disposers.reverse()) dispose();
    };
}

/** list 元素的运行时结构（与上面的 schema 等价，供 execute 内部数组标注）。 */
interface ListedEndpoint extends ToolEndpointView {
    createdBy: string;
    createdAt: string;
    lastUsedAt: string | null;
    lastStatus: string | null;
    deliveryCount: number;
    urlFiles: Record<string, string>;
}

/**
 * 按 id 或 name 找到当前会话内的端点。
 *
 * **查找是有意会话作用域的**：别的会话的端点一律报 `unknown-endpoint`，不区分
 * 「存在但不属于你」。这是刻意的安全选择——一旦区分两者，就提供了跨会话枚举通道
 * （拿名字或 id 逐个试探，就能问出别的会话有没有这个端点）。不要为了「报错更准」
 * 把这个语义优化掉。
 * @param store 端点注册表。
 * @param sessionId 调用方会话 id。
 * @param selector 已校验互斥的选择器。
 * @returns 命中的端点记录。
 */
function resolveOwnedEndpoint(
    store: HookStore,
    sessionId: string,
    selector: { id?: string; name?: string },
): HookRecord {
    if (selector.id !== undefined) {
        const hook = store.get(selector.id);
        if (hook === undefined || hook.sessionId !== sessionId) {
            throw fail(404, 'unknown-endpoint', `当前会话没有 id 为 ${selector.id} 的端点`);
        }
        return hook;
    }
    const name = normalizeName(selector.name);
    const hook = store.list(sessionId).find((entry) => entry.name === name);
    if (hook === undefined) {
        throw fail(404, 'unknown-endpoint', `当前会话没有名为「${name}」的端点`);
    }
    return hook;
}

/** 把 urlFile 路径表压成一行可读文本（没有文件时明确说没有）。 */
function formatUrlFiles(files: Record<string, unknown>): string {
    const entries = Object.entries(files);
    if (entries.length === 0) return '（暂无 urlFile，可能是入口未配置或写入失败，见插件日志）';
    return entries.map(([base, path]) => `${base}=${String(path)}`).join('，');
}
