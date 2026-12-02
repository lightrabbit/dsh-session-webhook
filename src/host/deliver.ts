/**
 * 目标解析与收件箱投递。
 *
 * 注册表里只存一个会话 id，所以每次投递都要现场判断目标处在六种状态里的哪一种：
 * 活着、已存（磁盘上有）、已归档、被别的 writer 占用、当前组合里恢复不了、已删除。
 * 前两种可以投；其余一律明确失败——一个回 2xx 却永远不执行的 webhook，比一个当场
 * 拒绝的 webhook 更糟。
 */
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm';
import type { Message } from '@deepseek-ai/dsh-llm';
import type { Context } from '@deepseek-ai/cordis';

import { fail } from './errors.js';
import type { DeliveryMode, HookRecord } from './store.js';
import type {
    AgentDefaultModelService,
    AgentEventBus,
    AgentPresetsService,
    AgentsService,
    AssembledPrompt,
    LiveAgent,
    ModelSelection,
    ResolvedAgentRequest,
    SessionPersistenceService,
    SessionProjectionsService,
    WorkspaceRegistryService,
} from './types.js';

/**
 * 投递来源的类型声明（模块扩充）。
 *
 * 宿主把「消息来源 kind」做成可合并的封闭联合：每个生产者在自己模块里补一格，
 * 没有兜底的 `plugin` kind。这里补 `webhook` 一格，字段与 wire 上写出去的一致。
 */
type WebhookMessageSource = {
    readonly kind: 'webhook';
    readonly provider: string;
    readonly source: string;
    readonly deliveryId: string;
    readonly ruleId: string;
} & ContextFormedFields;

/** 只借用 dsh-llm 的 `ContextFormed` 形状（notice 需要 summary）。 */
type ContextFormedFields = { readonly form: 'notice'; readonly summary: string };

declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        webhook: WebhookMessageSource;
    }
}

/**
 * 目标会话当前是否被某个活 Agent 占用。
 * @param agents agents 服务。
 * @param sessionId 会话 id。
 */
export function isLive(agents: AgentsService, sessionId: string): boolean {
    return agents.get(sessionId) !== undefined;
}

/**
 * 工作区注册表是否把该会话标为已归档。
 * @param ctx 插件上下文。
 * @param sessionId 会话 id。
 */
export function isArchived(ctx: Context, sessionId: string): boolean {
    const registry = ctx.get('workspaceRegistry') as WorkspaceRegistryService | undefined;
    const ids = registry?.archivedSessionIds;
    return Array.isArray(ids) && ids.includes(sessionId);
}

/**
 * 把冷恢复的拒绝映射到 wire 词汇。
 * @param sessionId 会话 id。
 * @param error 捕获到的任意值。
 */
function resumeFailure(sessionId: string, error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error);
    const name = error instanceof Error ? error.name : '';
    if (name === 'SessionAlreadyOwnedError' || /already owned|ownership/i.test(message)) {
        return fail(409, 'session-busy', `会话 ${sessionId} 被另一个写入方占用`, { cause: message });
    }
    if (/preset/i.test(message) || /does not compose/i.test(message)) {
        return fail(409, 'preset-unavailable', `会话 ${sessionId} 无法在当前组合里恢复：${message}`);
    }
    return fail(409, 'resume-failed', `会话 ${sessionId} 恢复失败：${message}`);
}

/**
 * 投递前的廉价检查：决定「这条投递能不能受理」。
 * 跑在 202 之前，脚本能当场知道链接目标死了；只有慢的冷恢复留在请求路径之外。
 * @param ctx 插件上下文。
 * @param agents agents 服务。
 * @param hook 端点记录。
 * @param mode 本次投递方式。
 * @returns 目标是活着的还是需要冷恢复。
 */
export async function preflight(
    ctx: Context,
    agents: AgentsService,
    hook: HookRecord,
    mode: DeliveryMode,
): Promise<{ live: boolean }> {
    if (isLive(agents, hook.sessionId)) return { live: true };
    if (mode === 'passive') {
        throw fail(400, 'passive-requires-live',
            'passive 只能进入活会话的上下文；已存会话被冷恢复后也不会被唤醒');
    }
    const persistence = ctx.get('sessionPersistence') as SessionPersistenceService | undefined;
    if (persistence === undefined) {
        throw fail(501, 'stored-unsupported',
            `会话 ${hook.sessionId} 不活着，且本 profile 没有组合 sessionPersistence`);
    }
    if (isArchived(ctx, hook.sessionId)) {
        throw fail(409, 'session-archived',
            `会话 ${hook.sessionId} 已归档：它会受理这条投递但永远不会执行`);
    }
    const snapshot = await persistence.stat(hook.sessionId);
    if (snapshot === undefined) {
        throw fail(404, 'unknown-session', `会话 ${hook.sessionId} 已不存在`);
    }
    return { live: false };
}

/**
 * 冷恢复时按会话记录重新挂上它原来的组合（preset）。
 *
 * 为什么必须做：preset 不是「会话的属性」，而是**挂在 agentCtx 上的一整套插件**。
 * 冷恢复只把会话日志读回来，不会自动重挂那套组合——漏掉的后果是目标会话用一份残缺的
 * 组合继续跑：工具集从 78 掉到 50（`bash`、`read`、`write` 等全没了），
 * 连 `compaction-basic` 都不在（宿主在 `dsh-web-app` 的 cordis.patch 里**故意**禁用了
 * host 层的压缩，把家放在 preset 里），于是该会话永久失去自动压缩能力——上下文涨过
 * 窗口后每轮被 provider 400 拒绝，且它自己修不好（没有工具去压缩）。
 *
 * 权威来源必须是 Session 投影，不能是 header：header 是**创建时**的事实，会话可以在
 * blank 期换 preset，改动记在 `agent-preset/selected` 事件里、由投影推进。
 * 用 `stateOf() ?? header` 会在改过 preset 的会话上**静默挂错**组合——比直接失败更糟。
 * 上游契约见 `@deepseek-ai/dsh-agent-preset-registry/lib/types/session.d.ts`：
 * 「Reconstruction reads the `agentPreset` Session projection, never the header alone.」
 *
 * 服务用 `ctx.get()` 而不是加进插件 `inject`：把 `agentPresets` 写进 inject 会让
 * **没有 preset 的 profile 整个插件都加载不了**，包括「只给活会话投递」这种根本不需要
 * preset 的场景。按 harness 的规矩（配置问题要么加载时炸、否则在最早可解析点炸），
 * 冷恢复就是最早可解析点，所以在这里显式抛错。
 *
 * @param ctx 插件上下文（读取宿主服务）。
 * @param agentCtx 刚铸造出来的 agent 上下文（组合挂在这里）。
 * @param agent 正在恢复的 agent（用于读会话投影）。
 */
async function mountResumedPreset(ctx: Context, agentCtx: Context, agent: LiveAgent): Promise<void> {
    const presets = ctx.get('agentPresets') as AgentPresetsService | undefined;
    if (presets === undefined) {
        throw fail(409, 'preset-unavailable',
            '冷恢复需要一个 agentPresets 注册表来重建会话的 preset，但当前 profile 没有组合它');
    }
    const projections = ctx.get('sessionProjections') as SessionProjectionsService | undefined;
    if (projections === undefined) {
        throw fail(409, 'preset-unavailable',
            '冷恢复需要 sessionProjections 读取会话记录的 preset，但当前 profile 没有组合它');
    }
    // 投影缺省（会话创建时没记 preset）时传 undefined，交给注册表用 profile 默认值。
    await presets.mount(agentCtx, projections.stateOf(agent.session, 'agentPreset') ?? undefined);
}

/** 冷恢复时传给 Agent 的路由种子。 */
interface RouteSeed {
    readonly provider?: string;
    readonly model?: string;
}

/**
 * 给冷恢复的 Agent 补上它这个会话上次用的模型路由。
 *
 * driver 从 AgentOptions 解析 provider/model，并从同一份 options 渲染 `{{model}}`，
 * 所以不带路由的 resume 会在第一轮就挂在 'prompt variable "{{model}}" has no value'。
 * 下面这两个 Agent 作用域监听器与 Web 会话控制器装的是同一套（installModelSelection），
 * 差别只有一点：它们只在「下游还没有人选定」时兜底。
 *
 * 传给 resume 的种子就是循环后面每次请求的路由，因此「请求里的值还等于种子」等价于
 * 「还没有后来的权威改过它」。等 Web 会话控制器挂上自己的选择（例如用户打开这个会话
 * 切了模型），请求就不再等于种子，这两个监听器自动让位，不会把旧路由钉死。
 *
 * 内联而不是从 `@deepseek-ai/dsh-agent` import：插件解析的是自己那份 `@deepseek-ai/*`
 * 依赖副本，不依赖 dsh-agent。
 */
function installSessionRoute(ctx: Context, agent: LiveAgent, seed: RouteSeed): void {
    const header = agent.session.requestHeader();
    const config = header?.config;
    const route: ModelSelection | undefined = config === undefined
        ? (ctx.get('agentDefaultModel') as AgentDefaultModelService | undefined)?.currentSelection()
        : {
            provider: config.provider,
            model: config.model,
            ...(config.reasoningEffort === undefined || header?.adapterDefaults?.reasoningEffort === true
                ? {} : { reasoningEffort: config.reasoningEffort }),
        };
    if (route === undefined) return;

    /** 值缺失、或仍等于 resume 传下去的种子。 */
    const untouched = (value: unknown, seeded: string | undefined): boolean => value === undefined || value === seeded;
    const bus: AgentEventBus = agent.ctx;

    bus.on('system-prompt/assemble', async (_assembly: AssembledPrompt, _context: unknown, next) => {
        const assembled = await next();
        const variables = assembled.variables ?? {};
        if (!untouched(variables.provider, seed.provider) || !untouched(variables.model, seed.model)) return assembled;
        return {
            ...assembled,
            variables: {
                ...variables,
                provider: variables.provider ?? route.provider,
                model: variables.model ?? route.model,
            },
        };
    });

    bus.on('agent/request', async (_payload: unknown, next) => {
        const resolved: ResolvedAgentRequest = await next();
        if (!untouched(resolved.provider, seed.provider) || !untouched(resolved.model, seed.model)) return resolved;
        // 只丢掉继承来的 reasoningEffort，由下面按 route 重新决定；其余字段原样透传。
        const { reasoningEffort: _inherited, ...rest } = resolved;
        const rebound: ResolvedAgentRequest = {
            ...rest,
            provider: route.provider,
            model: route.model,
            ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
        };
        return rebound;
    });
}

/**
 * 把端点绑定的会话解析成本进程里的活 Agent；会话已存则冷恢复。
 * @param ctx 插件上下文。
 * @param agents agents 服务。
 * @param hook 端点记录。
 * @returns Agent 句柄与「是不是冷恢复出来的」。
 */
export async function resolveTarget(
    ctx: Context,
    agents: AgentsService,
    hook: HookRecord,
): Promise<{ agent: LiveAgent; resumed: boolean }> {
    const live = agents.get(hook.sessionId);
    if (live !== undefined) return { agent: live, resumed: false };

    const persistence = ctx.get('sessionPersistence') as SessionPersistenceService | undefined;
    if (persistence === undefined) {
        throw fail(501, 'stored-unsupported',
            `会话 ${hook.sessionId} 不活着，且本 profile 没有组合 sessionPersistence`);
    }
    if (isArchived(ctx, hook.sessionId)) {
        throw fail(409, 'session-archived',
            `会话 ${hook.sessionId} 已归档：它会受理这条投递但永远不会执行`);
    }
    const snapshot = await persistence.stat(hook.sessionId);
    if (snapshot === undefined) {
        throw fail(404, 'unknown-session', `会话 ${hook.sessionId} 已不存在`);
    }
    // 冷恢复必须带模型路由；profile 默认值就是 Web 会话控制器在装自己的选择之前用的那个种子。
    const fallback = (ctx.get('agentDefaultModel') as AgentDefaultModelService | undefined)?.currentSelection();
    const seed: RouteSeed = {
        provider: fallback?.provider,
        model: fallback?.model,
    };
    const handle = await (async () => {
        try {
            return await agents.resume({
                resumeSessionId: hook.sessionId,
                ...(fallback === undefined ? {} : {
                    agentOptions: {
                        provider: fallback.provider,
                        model: fallback.model,
                        ...(fallback.reasoningEffort === undefined ? {} : { reasoningEffort: fallback.reasoningEffort }),
                    },
                }),
                // 组合必须在发布 agent 之前挂好，否则目标会话会以残缺组合继续跑（见函数注释）。
                setup: async (agentCtx, agent) => { await mountResumedPreset(ctx, agentCtx, agent); },
            });
        } catch (error) {
            throw resumeFailure(hook.sessionId, error);
        }
    })();
    installSessionRoute(ctx, handle.agent, seed);
    return { agent: handle.agent, resumed: true };
}

/**
 * 构造目标会话看到的那条用户消息。
 *
 * 来源是 `webhook` 记录而不是 `user`：Chat 面把任何非 user 来源渲染成注入的上下文行，
 * 一条唤醒回合的消息会显示成「收到外部事件」的触发卡并带 webhook 图标。若写成 `user`，
 * 它会渲染成普通人发的气泡——那正是这个端点绝不能做的冒充。
 *
 * 声明成 `webhook` 来源还要带上 rule-runtime 的 id 与 `form: 'notice'` 的一行摘要。
 * 这些 id 是不透明的品牌字符串、没有运行时注册表，所以本生产者自己铸：端点 id 顶替
 * rule/source，投递 id 用注册表里记下的那个。摘要用宿主自己的 helper 截断，因为它会
 * 落进会话日志并在不展开时直接展示。
 *
 * 正文第一行保留 `[webhook: <名字>]`：卡片头已经说明这是外部事件，这个标签仍然告诉
 * 模型（以及后来的读者）是哪一个端点投进来的。
 *
 * @param hook 端点记录（只用到 id 与 name，测试里可以只给这两个字段）。
 * @param text 投递正文。
 * @param source 调用方自报的来源（可选，最多 100 字符）。
 * @param deliveryId 投递 id；省略时用端点 id 顶替。
 */
export function buildMessage(
    hook: Pick<HookRecord, 'id' | 'name'>,
    text: string,
    source: string | undefined,
    deliveryId: string | undefined,
): Message {
    const label = source === undefined || source === '' || source === hook.name
        ? `[webhook: ${hook.name}]`
        : `[webhook: ${hook.name}] (source: ${source})`;
    const firstLine = text.split('\n', 1)[0]?.trim() ?? '';
    const summary = boundContextSummary(
        firstLine === '' ? `webhook ${hook.name}` : `${hook.name}: ${firstLine}`,
    );
    return createUserMessage({
        content: [{ type: 'text', text: `${label}\n${text}` }],
        source: {
            kind: 'webhook',
            provider: 'session-webhook',
            source: hook.id,
            deliveryId: deliveryId ?? hook.id,
            ruleId: hook.id,
            form: 'notice',
            summary,
        },
    });
}

/**
 * 按投递方式把一条消息交给 Agent 收件箱。
 * @param agent 目标 Agent。
 * @param mode 投递方式。
 * @param message 构造好的消息。
 */
export function deliver(agent: LiveAgent, mode: DeliveryMode, message: Message): void {
    if (mode === 'queue') agent.followup(message);
    else if (mode === 'passive') agent.inject(message);
    else agent.steer(message);
}

/**
 * raw 投递里允许把**值**放进通知消息的请求头白名单。
 *
 * 只收「事件类型」类头部：值短、无凭据、足以让模型不看文件就知道发生了什么。
 * 其余请求头（含 GitHub 的签名头、Slack 的鉴权头）一律只在磁盘 envelope 里给值；
 * 通知里最多出现名字（见 buildRawMessage）。
 */
export const RAW_EVENT_HEADERS = Object.freeze([
    'x-github-event',
    'x-gitlab-event',
    'x-event-key',
] as const);

/** buildRawMessage 的输入：载荷落盘结果 + 请求侧的描述信息。 */
export interface RawNoticeInput {
    /** 端点记录（名字进标签）。 */
    hook: Pick<HookRecord, 'id' | 'name'>;
    /** 请求方法（如 POST）。 */
    method: string;
    /** content-type 原样（空串表示未带）。 */
    contentType: string;
    /** body 字节数。 */
    bodyBytes: number;
    /** body 是否无法按 UTF-8 解码（二进制载荷）。 */
    binary: boolean;
    /** 事件头（已按白名单过滤，键→值）。 */
    eventHeaders: Readonly<Record<string, string>>;
    /** 其余请求头的名字列表（只有名字，没有值）。 */
    otherHeaderNames: readonly string[];
    /** 落盘结果（两个文件的路径与 sha256）。 */
    stored: { metaFile: string; bodyFile: string; sha256: string };
    /** 投递 id。 */
    deliveryId: string;
}

/**
 * 构造 raw 投递的目标会话消息：事件描述 + 载荷位置，不进任何 body 内容。
 *
 * 与 buildMessage 的关键差异：通知里**没有请求正文**，也没有 URL/token——
 * token 在 URL path 里，而这条消息会发给模型供应商。磁盘上的 envelope
 * （0600）才有完整 path 与全部请求头；消息里只给 method、content-type、
 * 字节数、事件头白名单的值、两个文件的绝对路径、sha256 前缀与 deliveryId，
 * 让模型自己用 jq/python3 按需去读，避免大 payload 撑爆上下文。
 *
 * @param input 见 RawNoticeInput。
 */
export function buildRawMessage(input: RawNoticeInput): Message {
    const { hook, method, contentType, bodyBytes, binary, stored, deliveryId } = input;
    const eventLines = Object.entries(input.eventHeaders)
        .map(([name, value]) => `${name}=${value}`);
    const lines: string[] = [
        `[webhook: ${hook.name}] (raw)`,
        `收到原始投递：${method}${contentType === '' ? '' : `，${contentType}`}，${String(bodyBytes)} 字节${binary ? '（二进制载荷）' : ''}。`,
    ];
    if (eventLines.length > 0) {
        lines.push(`event: ${eventLines.join('，')}`);
    }
    if (input.otherHeaderNames.length > 0) {
        lines.push(`其余请求头（值见元数据文件）：${input.otherHeaderNames.join('、')}`);
    }
    lines.push(
        `载荷已存本机：元数据 ${stored.metaFile}；原始字节 ${stored.bodyFile}（sha256=${stored.sha256.slice(0, 12)}，${String(bodyBytes)} 字节）。`,
        `用 jq / python3 按需读取所需字段，勿整读大文件进上下文。deliveryId=${deliveryId}。`,
    );
    const text = lines.join('\n');
    const summaryParts = [
        hook.name,
        method,
        ...Object.entries(input.eventHeaders).map(([name, value]) => `${name}=${value}`),
    ];
    return createUserMessage({
        content: [{ type: 'text', text }],
        source: {
            kind: 'webhook',
            provider: 'session-webhook',
            source: hook.id,
            deliveryId,
            ruleId: hook.id,
            form: 'notice',
            summary: boundContextSummary(summaryParts.join(' ')),
        },
    });
}
