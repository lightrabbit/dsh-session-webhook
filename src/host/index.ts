/**
 * dsh-session-webhook —— 每个会话一份的 webhook 端点。
 *
 * Host 半边。注册一条 prefix HTTP 路由（按 token 寻址的投递）和一条已认证的 RPC
 * 通道（Web UI 的管理面）。注册表是 `$DSH_HOME/session-webhook/` 下一份 0600 的 JSON。
 *
 * 设计契约：投递正文不带业务字段、也不带会话 id。哪条会话收到消息由 URL 里的 token
 * 决定，所以泄露一条链接只交出恰好一个会话，吊销（删除）也只删一个。
 *
 * 服务一律经 `ctx.get()` 取，而不是读属性：entry 级的 `inject` 导出仍然负责激活顺序，
 * 但若某条加载路径挂上了 entry 却没应用 inject 映射，属性读会在本插件还来不及说明
 * 「缺什么服务」之前就先抛错了。
 *
 * 生效模型（v2）：
 *   - 命名入口与限额来自「插件 Config（YAML，启动基线）⊕ settings.json（设置页全量覆盖层）」；
 *   - `apply` 时算出 `RuntimeConfig` 快照，并按入口集合全量重写 urlFile（自愈）；
 *   - `config/set` 保存后原地替换快照、重建投递 handler、重写 urlFile —— 立即生效，不需要重启；
 *   - 投递 handler 外面包一层可替换的委派函数，是因为限流器在构造时就把 ratePerMinute
 *     定死了（http.ts 不改），重建 handler 才能让新限额立刻生效。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';

import { InjectError } from './errors.js';
import { createWebhookHandler } from './http.js';
import { registerControl } from './control.js';
import { HookStore } from './store.js';
import { RawPayloadStore, rawDirectoryFor, type RawRetention } from './payload.js';
import { isSkillsService, registerWebhookSkill } from './skill.js';
import {
    DEFAULT_LIMITS,
    RuntimeConfig,
    SettingsStore,
    normalizeLimits,
    resolveBaseConfig,
} from './bases.js';
import type { ConfigLayerView, Limits } from './bases.js';
import { UrlFiles, urlsDirectoryFor } from './urlfile.js';
import { isToolRegistry, registerWebhookTools } from './tools.js';
import type {
    AgentsService,
    ConnectionService,
    InjectConfig,
    InjectConfigInput,
    Logger,
    WebServerService,
} from './types.js';

export const name = 'session-webhook';
export const inject = ['agents', 'webServer', 'connection'];

export const Config = z.object({
    /** 入站路由所在的前缀；必须避开 `/api`。 */
    basePath: z.string().default('/api/session-webhook'),
    /** 单个请求体的硬上限（字节；per-hook maxBodyBytes 只能在此顶内调）。 */
    maxBodyBytes: z.natural().default(1024 * 1024),
    /** 单条投递 `text` 的硬上限（字节）。 */
    maxTextBytes: z.natural().default(64 * 1024),
    /** 每个端点每分钟接受的投递数。 */
    ratePerMinute: z.natural().default(60),
    /** 覆盖注册表文档路径（默认 `$DSH_HOME/session-webhook/hooks.json`）。 */
    storeFile: z.string(),
    /**
     * raw 载荷留存小时数；过期文件在后续投递/重启时被清扫（默认 72）。
     */
    rawRetentionHours: z.natural().default(72),
    /** 每个端点保留的最大 raw 投递数（默认 200，超出删最旧）。 */
    rawFilesPerHook: z.natural().default(200),
    /**
     * raw 载荷目录覆盖（管理员级；默认 `<storeFile 所在目录>/raw`）。
     * agent 不可指定——同 publicBaseUrls 的理由：写错路径等于一次外泄加一次静默断链。
     */
    rawDir: z.string(),
    /**
     * 命名入口：`名称 → base URL`。`direct` 恒存在（默认取 `webServer.getOrigin()`，
     * 显式配置则覆盖）。设置页保存的值写进 settings.json，覆盖这一层。
     */
    publicBaseUrls: z.dict(z.string()),
    /** 默认入口名；必须存在于入口表中（缺省 `direct`），否则启动即报错。 */
    defaultBase: z.string(),
});

/**
 * 应用配置的输入形状：`publicBaseUrls` / `defaultBase` 是 v2 新增字段，
 * 直接调用 `apply()` 的离线测试不经过 schema，因此这里显式声明。
 */
export interface SessionInjectConfigInput extends InjectConfigInput {
    readonly publicBaseUrls?: unknown;
    readonly defaultBase?: unknown;
    /** raw 载荷留存小时数（v0.3 新增，同上理由显式声明）。 */
    readonly rawRetentionHours?: unknown;
    readonly rawFilesPerHook?: unknown;
    readonly rawDir?: unknown;
}

/** raw 留存的默认值（与 Config default 一致，离线测试用）。 */
const DEFAULT_RAW_RETENTION_HOURS = 72;
const DEFAULT_RAW_FILES_PER_HOOK = 200;

/**
 * 按 CLI 同一口径解析 harness home 目录。
 * @returns `$DSH_HOME`，缺失时是 `~/.dsh`。
 */
function dshHome(): string {
    return process.env.DSH_HOME ?? join(homedir(), '.dsh');
}

/**
 * 归一化并校验路由前缀。
 * @param value 任意 JSON 值。
 * @returns 不含尾斜杠的绝对路径。
 */
function resolveBasePath(value: unknown): string {
    const basePath = String(value ?? '').trim().replace(/\/+$/, '');
    if (!basePath.startsWith('/') || basePath === '/') {
        throw new TypeError(`session-webhook: basePath 必须是以 / 开头的绝对路径，实际 ${JSON.stringify(value)}`);
    }
    if (basePath === '/api') {
        throw new TypeError('session-webhook: basePath 不能是 /api 本身（归浏览器 Connection 通道所有）');
    }
    return basePath;
}

/**
 * 取一个可选 logger 面，且不写会抛错的属性读。
 * @param ctx 插件上下文。
 * @returns 具名 logger，或 null。
 */
function resolveLogger(ctx: Context): Logger | null {
    const logger = ctx.get('logger');
    if (typeof logger === 'function') {
        try {
            return logger('session-webhook') as Logger;
        } catch {
            return null;
        }
    }
    return typeof logger === 'object' && logger !== null ? logger as Logger : null;
}

/**
 * 配置层是否给了任何一个限额字段（决定三层视图的 `yaml.limits` 是否出现）。
 * @param rawConfig 配置层解析后的原始配置。
 * @returns 是否至少给了一个限额字段。
 */
function hasAnyLimitField(rawConfig: SessionInjectConfigInput | undefined): boolean {
    return rawConfig?.maxBodyBytes !== undefined
        || rawConfig?.maxTextBytes !== undefined
        || rawConfig?.ratePerMinute !== undefined;
}

/**
 * 激活插件。
 * @param ctx 宿主插件上下文。
 * @param rawConfig Loader 解析后的配置行（或离线测试直接传入的对象）。
 */
export async function apply(ctx: Context, rawConfig: SessionInjectConfigInput): Promise<void> {
    const webServer = ctx.get('webServer') as WebServerService | undefined;
    if (webServer === undefined || typeof webServer.register !== 'function') {
        throw new TypeError('session-webhook: 需要宿主 WebServer 服务（ctx.webServer.register）');
    }
    const connection = ctx.get('connection') as ConnectionService | undefined;
    if (connection === undefined || typeof connection.fetch?.register !== 'function') {
        throw new TypeError('session-webhook: 需要宿主 Connection 服务（ctx.connection.fetch.register）');
    }
    const agents = ctx.get('agents') as AgentsService | undefined;
    if (agents === undefined || typeof agents.get !== 'function' || typeof agents.resume !== 'function') {
        throw new TypeError('session-webhook: 需要宿主 Agent 服务（ctx.agents）');
    }

    const basePath = resolveBasePath(rawConfig?.basePath ?? '/api/session-webhook');
    const storeFile = rawConfig?.storeFile ?? join(dshHome(), 'session-webhook', 'hooks.json');
    const logger = resolveLogger(ctx);

    // 限额：YAML 值先校验（边界与设置页一致，越界启动即失败）。
    const yamlLimits: Limits = normalizeLimits({
        maxBodyBytes: rawConfig?.maxBodyBytes ?? DEFAULT_LIMITS.maxBodyBytes,
        maxTextBytes: rawConfig?.maxTextBytes ?? DEFAULT_LIMITS.maxTextBytes,
        ratePerMinute: rawConfig?.ratePerMinute ?? DEFAULT_LIMITS.ratePerMinute,
    });
    // 入口：YAML 层（键是否出现决定三层视图里 yaml 层显示什么）。
    const yamlBases = resolveBaseConfig({
        publicBaseUrls: rawConfig?.publicBaseUrls,
        defaultBase: rawConfig?.defaultBase,
    });
    const yamlLayer: ConfigLayerView = {
        ...(rawConfig?.publicBaseUrls === undefined ? {} : { publicBaseUrls: yamlBases.explicit }),
        ...(rawConfig?.defaultBase === undefined ? {} : { defaultBase: yamlBases.defaultBase }),
        ...(hasAnyLimitField(rawConfig) ? { limits: yamlLimits } : {}),
    };

    // 界面写入层：settings.json 存在时它就是覆盖层（缺字段=该键没有覆盖）。
    const dataDirectory = dirname(storeFile);
    const settings = new SettingsStore({ file: join(dataDirectory, 'settings.json'), logger });
    const stored = await settings.load();
    const settingsLayer: ConfigLayerView = stored ?? {};

    const runtime = new RuntimeConfig({
        basePath,
        yaml: yamlLayer,
        settings: settingsLayer,
        // 用时现取：绝不在激活时缓存 origin（监听未绑定时会抛，缓存会静默产出相对路径 URL）。
        directOrigin: () => webServer.getOrigin(),
    });

    const store = new HookStore({ file: storeFile, logger });
    await store.load();

    // raw 留存策略：YAML 配置（v0.3 起生效，不进设置页——留存是运维语义不是用户偏好）。
    const rawRetention: RawRetention = {
        ttlMs: Math.max(1, Number(rawConfig?.rawRetentionHours ?? DEFAULT_RAW_RETENTION_HOURS)) * 60 * 60 * 1000,
        maxFiles: Math.max(1, Number(rawConfig?.rawFilesPerHook ?? DEFAULT_RAW_FILES_PER_HOOK)),
    };
    // raw 载荷目录：显式 rawDir 覆盖，缺省在插件数据目录下（与 hooks.json 同居，0700）。
    const rawDirectory = typeof rawConfig?.rawDir === 'string' && rawConfig.rawDir !== ''
        ? rawConfig.rawDir
        : rawDirectoryFor(dataDirectory);
    const payloads = new RawPayloadStore({ directory: rawDirectory, logger });

    /** 投递 handler 的配置：限额取自生效快照，重建时换新对象。 */
    const deliverConfig = (current: Limits): InjectConfig => ({
        basePath,
        maxBodyBytes: current.maxBodyBytes,
        maxTextBytes: current.maxTextBytes,
        ratePerMinute: current.ratePerMinute,
        storeFile,
    });

    let urlFiles = new UrlFiles({
        directory: urlsDirectoryFor(dataDirectory),
        defaultBase: runtime.bases.defaultBase,
        logger,
    });

    /**
     * 按当前入口集合全量重写 urlFile（同时会清理已不存在的端点/入口文件）。
     * 也是「配置改了重启即对齐」和「保存后立即对齐」共用的唯一实现。
     */
    const rewriteUrlFiles = async (): Promise<void> => {
        urlFiles = new UrlFiles({
            directory: urlsDirectoryFor(dataDirectory),
            defaultBase: runtime.bases.defaultBase,
            logger,
        });
        await urlFiles.rewriteAll(
            store.list().map((hook) => ({ id: hook.id, token: hook.token })),
            (token) => runtime.bases.urlsFor(runtime.basePath, token),
        );
    };

    // 激活时先写 urlFile：direct origin 取不到就在这里 fail-loud（不产出相对路径 URL）。
    await rewriteUrlFiles();

    // 激活时全量清扫 raw 载荷（重启自愈：停机期间过期的文件一并用掉）。
    await payloads.sweepAll(rawRetention);

    let currentHandler = createWebhookHandler({
        ctx, agents, config: deliverConfig(runtime.limits), store, payloads, rawRetention, logger,
    });
    // 委派层：`config/set` 后换掉 currentHandler，路由注册不用动（(kind,path) 不能重复注册）。
    const handler = (req: IncomingMessage, res: ServerResponse): Promise<void> => currentHandler(req, res);
    // auth:'anonymous'：URL 即凭证，端点必须对外部脚本匿名可达（见 PrefixRoute 注释）。
    ctx.effect(() => webServer.register({ kind: 'prefix', path: basePath, handler, auth: 'anonymous' }),
        `session-webhook: ${basePath}`);

    /**
     * `config/set` 成功后的重新生效：重建投递 handler（限流器/上限全部换新）+ 重写 urlFile。
     *
     * `direct-origin-unavailable` 在这里**不算失败**：设置项已经保存，只是 urlFile 暂时
     * 写不出来（origin 不可用）；返回体的 `directError` 会让界面显示原因。
     */
    const applyRuntimeChanges = async (): Promise<void> => {
        currentHandler = createWebhookHandler({
            ctx, agents, config: deliverConfig(runtime.limits), store, payloads, rawRetention, logger,
        });
        try {
            await rewriteUrlFiles();
        } catch (error) {
            if (error instanceof InjectError && error.code === 'direct-origin-unavailable') {
                logger?.warn?.(`[session-webhook] 配置已保存，但直连 origin 暂不可用，urlFile 未重写：${error.message}`);
                return;
            }
            throw error;
        }
    };

    ctx.effect(() => registerControl({
        ctx,
        agents,
        connection,
        store,
        getConfig: () => runtime,
        getUrlFiles: () => urlFiles,
        payloads,
        settings,
        onConfigChanged: applyRuntimeChanges,
        logger,
    }), 'session-webhook: management RPC');

    // 三个 agent 工具是可选的：没有 tools 服务的 profile 照样要能起来，所以不写进 `inject`。
    // `ctx.get` 的返回值先收成 `unknown` 再用结构守卫窄化（cordis 的 get 签名是 any）。
    const toolsCandidate: unknown = ctx.get('tools');
    if (isToolRegistry(toolsCandidate)) {
        const tools = toolsCandidate;
        ctx.effect(() => registerWebhookTools({
            tools,
            store,
            getConfig: () => runtime,
            getUrlFiles: () => urlFiles,
            payloads,
            logger,
        }), 'session-webhook: agent tools');
    } else {
        logger?.info?.('[session-webhook] 本 profile 没有 tools 服务，跳过 3 个 agent 工具的注册');
    }

    // 插件 skill 同样可选：没有 skills 服务的 profile 照样要能起来，所以不写进 `inject`。
    // skill 告诉模型三工具/两种格式/raw 载荷读法与安全纪律，省掉读源码理解行为的 token。
    const skillsCandidate: unknown = ctx.get('skills');
    if (isSkillsService(skillsCandidate)) {
        ctx.effect(() => registerWebhookSkill({ skills: skillsCandidate, logger }),
            'session-webhook: skill');
    } else {
        logger?.info?.('[session-webhook] 本 profile 没有 skills 服务，跳过插件 skill 的注册');
    }

    logger?.info?.(
        `[session-webhook] ${basePath}/hooks/<token> 就绪：${String(store.list().length)} 个端点，`
        + `入口 ${runtime.bases.names().join('/')}（默认 ${runtime.bases.defaultBase}），`
        + `urlFile 在 ${urlsDirectoryFor(dataDirectory)}，raw 载荷在 ${payloads.directory}，`
        + `注册表 ${store.file}`,
    );
}

export { HookStore } from './store.js';
export { createWebhookHandler } from './http.js';
export { registerControl } from './control.js';
export { resolveTarget, buildMessage, buildRawMessage, deliver, preflight } from './deliver.js';
export { RawPayloadStore, rawDirectoryFor } from './payload.js';
export { registerWebhookSkill, isSkillsService, SKILL_NAME } from './skill.js';
export { normalizeFormat, normalizeHookBodyLimit } from './store.js';
