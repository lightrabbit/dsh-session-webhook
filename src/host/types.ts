/**
 * Host 侧共享类型：宿主服务的最小结构契约 + 插件配置的解析后形状。
 *
 * 为什么不直接引用 `@deepseek-ai/dsh-agent` 等包的完整类型：插件在 profile 里是
 * `link:` 安装，自带一份 `@deepseek-ai/*` 依赖副本（peerDependencies 由宿主链接
 * 进来），跨包引用会把类型解析链拉长到那些包的全部传递依赖（它们不在本插件的
 * node_modules 里，装进来反而可能把宿主的运行时解析搅乱）。
 *
 * 契约约定：
 *  1. 所有宿主服务都是可选的——不同 profile 组合不一定 compose 它；
 *  2. 读取一律走 `ctx.get(name)`，绝不写 `ctx.agents` 这种属性读：属性读在没
 *     inject 的 fiber 上会直接抛错，连「到底缺哪个服务」都解释不了；
 *  3. 只声明插件真正调用到的方法，多一个都不写，避免契约漂移。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Message } from '@deepseek-ai/dsh-llm';
import type { Context } from '@deepseek-ai/cordis';

/** 宿主 logger 面：插件只用到 info/warn 两个级别。 */
export interface Logger {
    info?(line: string): void;
    warn?(line: string): void;
}

/** 插件配置的原始输入：schema default 由 Loader 填充，直接调用 apply()（测试/工具）时可能缺字段。 */
export interface InjectConfigInput {
    /** 入站路由前缀；必须是以 `/` 开头、且不是 `/api` 本身的路径。 */
    readonly basePath?: unknown;
    readonly maxBodyBytes?: number;
    readonly maxTextBytes?: number;
    readonly ratePerMinute?: number;
    /** 覆盖注册表文件路径（默认 `$DSH_HOME/session-webhook/hooks.json`）。 */
    readonly storeFile?: string;
}

/** apply() 归一化之后的配置：basePath/storeFile 一定有值，其余沿用 schema default。 */
export interface InjectConfig {
    readonly basePath: string;
    readonly maxBodyBytes: number;
    readonly maxTextBytes: number;
    readonly ratePerMinute: number;
    readonly storeFile: string;
}

/**
 * WebServer.register 的入参：一条 prefix 路由。
 *
 * `auth` 声明路由的鉴权档：本插件端点以 URL 内 token 为唯一凭证，必须匿名可达。
 * 宿主 0.2.3 起 WebServer 新增该字段且缺省为 required（走浏览器登录态），不传会使
 * 外部脚本 POST 全部 401；更早的宿主（≤0.2.2-rc.x）没有该字段，register 对未知
 * 属性不做校验，多余字段被原样忽略。因此无条件传 `auth: 'anonymous'` 在两个
 * 版本上都安全，并提前排掉升级后的潜伏雷。
 */
export interface PrefixRoute {
    readonly kind: 'prefix';
    readonly path: string;
    readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
    readonly auth: 'anonymous';
}

/** 宿主 WebServer 服务：注册 prefix 路由 + 读取本进程对外 origin。 */
export interface WebServerService {
    register(route: PrefixRoute): () => void;
    getOrigin(): string;
}

/** Connection 服务里的 Fetch 路由注册项（共享 `/api` 通道上的精确路由）。 */
export interface FetchRoute {
    readonly path: string;
    readonly methods: readonly string[];
    readonly requestBody: 'buffered';
    fetch(request: Request): Promise<Response> | Response;
}

/** 宿主 Connection 服务：浏览器侧已认证通道的 fetch 路由注册面。 */
export interface ConnectionService {
    readonly fetch: {
        register(route: FetchRoute): () => Promise<void> | void;
    };
}

/** 会话持久化服务：只用到 stat（判断某个会话是否还存在）。 */
export interface SessionPersistenceService {
    stat(sessionId: string): Promise<unknown | undefined>;
}

/** 工作区注册表：只用到已归档会话 id 列表。 */
export interface WorkspaceRegistryService {
    readonly archivedSessionIds?: readonly string[];
}

/** 一次模型路由选择（provider/model/推理强度三件套）。 */
export interface ModelSelection {
    readonly provider?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
}

/** agentDefaultModel 服务：读取 profile 当前的默认模型选择。 */
export interface AgentDefaultModelService {
    currentSelection(): ModelSelection | undefined;
}

/** `system-prompt/assemble` 的组装结果里插件需要读写的那部分。 */
export interface AssembledPrompt {
    readonly variables?: Record<string, unknown>;
    readonly [key: string]: unknown;
}

/** 一次模型请求经过 Agent 层解析之后的结果；插件只关心路由三字段，其余原样透传。 */
export interface ResolvedAgentRequest {
    readonly provider?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly [key: string]: unknown;
}

/** system-prompt 组装 waterfall 的 next()：放行并拿到下游结果。 */
export type PromptAssembleNext = () => Promise<AssembledPrompt>;

/** agent/request waterfall 的 next()：放行并拿到下游解析结果。 */
export type AgentRequestNext = () => Promise<ResolvedAgentRequest>;

/** Agent 作用域事件总线：只声明插件真正订阅的两个事件。 */
export interface AgentEventBus {
    on(
        event: 'system-prompt/assemble',
        listener: (assembly: AssembledPrompt, context: unknown, next: PromptAssembleNext) => Promise<AssembledPrompt>,
    ): void;
    on(
        event: 'agent/request',
        listener: (payload: unknown, next: AgentRequestNext) => Promise<ResolvedAgentRequest>,
    ): void;
}

/** 会话最近一次请求头：冷恢复后用它判断「模型路由是否还没人选定」。 */
export interface SessionRequestHeader {
    readonly config?: {
        readonly provider?: string;
        readonly model?: string;
        readonly reasoningEffort?: string;
    };
    readonly adapterDefaults?: {
        readonly reasoningEffort?: boolean;
    };
}

/** 一个活着（已在本进程内）的 Agent 的最小面：收消息 + 会话头 + 事件总线。 */
export interface LiveAgent {
    readonly id: string;
    readonly session: {
        requestHeader(): SessionRequestHeader | undefined;
    };
    readonly ctx: AgentEventBus;
    steer(message: Message): void;
    followup(message: Message): void;
    inject(message: Message): void;
}

/**
 * 冷恢复时重建会话组合的回调。
 *
 * 宿主契约（`dsh-agent` 的 `ResumeAgentOptions.setup`）：persistence 先把会话读回来，
 * factory 随后铸造 `agentCtx`，并在**发布 agent 之前** await 这个回调。
 * 也就是说这是唯一能在「会话已恢复、agent 对别人还不可见」这个窗口里挂组合的时机。
 */
export type ResumeSetup = (agentCtx: Context, agent: LiveAgent) => Promise<void> | void;

/** agents.resume 的入参：会话 id、可选的模型路由种子，以及重建组合的 setup。 */
export interface ResumeInput {
    readonly resumeSessionId: string;
    readonly agentOptions?: {
        readonly provider?: string;
        readonly model?: string;
        readonly reasoningEffort?: string;
    };
    readonly setup?: ResumeSetup;
}

/** agents 服务：按 id 查活 Agent，或冷恢复一个已存会话。 */
export interface AgentsService {
    get(sessionId: string): LiveAgent | undefined;
    resume(input: ResumeInput): Promise<{ readonly agent: LiveAgent }>;
}

// 注意：这里刻意 **不** 用 `declare module '@deepseek-ai/cordis'` 把上面的服务挂到
// Context 上。一旦 host 侧有文件 import `@deepseek-ai/dsh-tools`（T3 就会），
// 它的类型链会把 `@deepseek-ai/dsh-agent` 的 d.ts 一起拉进编译图，而后者已经声明
// 了 `Context.agents: AgentService`（非可选）；我们若再声明 `agents?`，tsc 会报
// 「All declarations of 'agents' must have identical modifiers」。
// 因此服务读取统一收敛成 `ctx.get(name) as XService | undefined`：
// 一处显式断言，边界可见，也不和宿主的类型图打架。

/**
 * agent 预设注册表：把某个 preset 的组合挂到给定上下文中。
 *
 * 只需要 `mount` 一个方法：冷恢复要做的正是「按会话记录重新挂上它原来的组合」。
 * `id` 缺省表示 profile 的默认预设。
 */
export interface AgentPresetsService {
    mount(ctx: Context, id?: string): Promise<unknown>;
}

/**
 * 会话投影：从会话日志推导出的、可重建的状态。
 *
 * `stateOf` 的 `agentPreset` 是「这个会话实际运行在哪个预设」的**权威**来源：
 * 它从创建时的 header 初始化，再被 `agent-preset/selected` 事件推进，
 * 所以会话在 blank 期换过预设也能读对。
 */
export interface SessionProjectionsService {
    stateOf(session: unknown, key: 'agentPreset'): string | undefined;
}
