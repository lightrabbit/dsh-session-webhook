/**
 * 管理面：客户端通过共享的 `/api` Connection 通道调这些方法，所以每次调用都是
 * 已认证的浏览器 owner 身份。这里没有任何东西能从 webhook URL 访问到。
 *
 * 本轮（v2）新增：
 *   - `config/get` / `config/set`：设置页读写命名入口与限额；
 *   - 多入口：端点 URL 由 `RuntimeConfig` 现算（默认入口 + 其余入口），不再缓存 origin；
 *   - 每个端点的 urlFile 路径随列表/创建返回，撤销时删除文件；
 *   - `createdBy` 透传给界面（agent 建的端点会显示「由 agent 创建」）。
 *
 * origin 的取法：原型在注册时 `webServer.getOrigin()` 一次并 catch 成空串缓存，会静默
 * 产出相对路径 URL。现在只在**用到时**取（`RuntimeConfig.bases`），取不到抛
 * `direct-origin-unavailable`，由界面显示明确原因。
 */
import type { Context } from '@deepseek-ai/cordis';

import { asFailure, fail } from './errors.js';
import { isArchived } from './deliver.js';
import { hookView, normalizeFormat, normalizeHookBodyLimit, normalizeMode, normalizeName, normalizeTags } from './store.js';
import type { HookPatch, HookStore } from './store.js';
import type { RawPayloadStore } from './payload.js';
import {
    normalizeDefaultBase,
    normalizeLimits,
    normalizePublicBaseUrls,
} from './bases.js';
import type { ConfigLayerView, RuntimeConfig, SettingsStore } from './bases.js';
import type { UrlFiles } from './urlfile.js';
import type {
    AgentsService,
    ConnectionService,
    Logger,
    SessionPersistenceService,
} from './types.js';

const ROUTE_PATH = '/api/session-webhook-rpc';
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** `config/reset` 允许回退到 YAML 的三个覆盖键。 */
const RESETTABLE_KEYS = ['publicBaseUrls', 'defaultBase', 'limits'] as const;

/** 一个可重置的配置键。 */
type ResettableKey = (typeof RESETTABLE_KEYS)[number];

/**
 * 校验 `config/reset` 的 keys 入参。
 * @param value 任意 JSON 值；缺省表示重置全部覆盖。
 * @returns 去重后的键列表。
 */
function resetKeysOf(value: unknown): ResettableKey[] {
    if (value === undefined) return [...RESETTABLE_KEYS];
    if (!Array.isArray(value)) {
        throw fail(400, 'bad-request', 'keys 必须是字符串数组');
    }
    const keys: ResettableKey[] = [];
    for (const entry of value) {
        if (typeof entry !== 'string' || !(RESETTABLE_KEYS as readonly string[]).includes(entry)) {
            throw fail(400, 'bad-request',
                `未知的配置键 ${JSON.stringify(entry)}（可用：${RESETTABLE_KEYS.join('、')}）`);
        }
        const key = entry as ResettableKey;
        if (!keys.includes(key)) keys.push(key);
    }
    return keys;
}

/** 判断一个 JSON 值是不是普通对象（数组与 null 都不算）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 要求 payload 是对象。
 * @param payload wire 上的 payload。
 */
function payloadOf(payload: unknown): Record<string, unknown> {
    if (!isRecord(payload)) {
        throw fail(400, 'bad-request', 'payload 必须是 JSON 对象');
    }
    return payload;
}

/**
 * 要求一个「有可能存在」的会话 id。
 * @param value 任意 JSON 值。
 */
function sessionIdOf(value: unknown): string {
    if (typeof value !== 'string' || !SESSION_ID_PATTERN.test(value)) {
        throw fail(400, 'bad-request', 'sessionId 必须是 1–128 位的会话 id');
    }
    return value;
}

/** 管理 RPC 需要的一次性依赖。 */
export interface ControlOptions {
    ctx: Context;
    agents: AgentsService;
    connection: ConnectionService;
    store: HookStore;
    /** 现取生效配置：`config/set` 之后返回新对象，读 URL 的路径永远看最新值。 */
    getConfig: () => RuntimeConfig;
    /** 现取 urlFile 管理器（defaultBase 变了会换实例）。 */
    getUrlFiles: () => UrlFiles;
    /** raw 载荷管理器；revoke 时清理该端点的载荷目录。 */
    payloads?: RawPayloadStore | null;
    /** 设置页写入的持久化层。 */
    settings: SettingsStore;
    /** `config/set` 成功后的重新生效回调（重建投递 handler + 重写 urlFile）。 */
    onConfigChanged: () => Promise<void>;
    logger?: Logger | null;
}

/**
 * 在共享的 `/api` 通道上注册管理路由。
 * @param options 上下文与各服务。
 * @returns 交给调用方 effect 持有的 disposer。
 */
export function registerControl(
    {
        ctx, agents, connection, store, getConfig, getUrlFiles, payloads, settings, onConfigChanged, logger,
    }: ControlOptions,
): () => void | Promise<void> {
    /**
     * 绑定 URL 之前确认会话确实存在。
     * @param sessionId 会话 id。
     */
    async function assertSessionExists(sessionId: string): Promise<void> {
        if (agents.get(sessionId) !== undefined) return;
        const persistence = ctx.get('sessionPersistence') as SessionPersistenceService | undefined;
        if (persistence === undefined) {
            throw fail(501, 'stored-unsupported',
                '本 profile 没有组合 sessionPersistence，只有活着的会话可以拥有端点');
        }
        const snapshot = await persistence.stat(sessionId);
        if (snapshot === undefined) throw fail(404, 'unknown-session', `会话 ${sessionId} 不存在`);
    }

    /**
     * `config/set`：全量覆盖语义（不是 merge-patch）。
     *
     * 入参三键都可缺省（缺省=沿用当前生效值），但一旦给了 `publicBaseUrls` 就是
     * **整表替换**（`{}` / `null` 表示清空显式入口，只剩隐式 direct）；给了 `limits`
     * 就要求三个字段齐全。这样界面删行才删得掉。
     *
     * 保存后立即生效（替换 `RuntimeConfig` 快照 + 重建投递 handler + 重写 urlFile）。
     * `directOrigin` 取不到时保存**仍然成功**（settings.json 只是覆盖层）：urlFile 重写
     * 由 index 侧记 warn，返回体里的 `directError` 会让界面显示原因。
     * @param body 设置页提交的配置。
     */
    async function saveConfig(body: Record<string, unknown>): Promise<unknown> {
        const config = getConfig();
        const publicBaseUrls = body.publicBaseUrls === undefined
            ? config.explicitBases
            : normalizePublicBaseUrls(body.publicBaseUrls);
        // defaultBase 缺省时沿用当前值；但它在新的入口表里必须仍然存在（删掉当前默认
        // 入口时必须同时指定新的 defaultBase），否则明确报 unknown-base。
        const defaultBase = normalizeDefaultBase(
            body.defaultBase === undefined ? config.effectiveDefaultBase : body.defaultBase,
            publicBaseUrls,
        );
        const limits = body.limits === undefined
            ? normalizeLimits(config.limits)
            : normalizeLimits(body.limits);
        // 三个键全量写：界面保存即「整表接管」这三个键（reset 才逐键回退）。
        const document: ConfigLayerView = { publicBaseUrls, defaultBase, limits };
        // 顺序很重要：先落盘（设置页的持久化事实），再替换生效值，最后重建
        // 投递 handler + 重写 urlFile。中途失败时配置仍然已保存，下次重载自愈。
        await settings.save(document);
        config.replaceSettings(document);
        try {
            await onConfigChanged();
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw fail(500, 'urlfile-failed',
                `配置已保存并已生效，但 URL 文件（urlFile）写入失败：${reason}（下次插件重载会自动对齐）`);
        }
        // 返回体与 `config/get` 同形（多一个 saved），界面可直接复渲染。
        return { saved: true, ...getConfig().describe() };
    }

    /**
     * `config/reset`：把指定键的界面覆盖删除，回落到 YAML 层。
     *
     * 存在的理由：设置文件是「整表接管」的覆盖层，界面保存一次之后 YAML 就永久失效。
     * 没有回退口，用户想回到 YAML 只能手改 `settings.json`——这正好违背「不用改配置文件」。
     *
     * 语义：`keys` 缺省 = 清空全部覆盖（删掉 settings.json）；否则逐键删除、其余键保留。
     * 删除覆盖可能让 `defaultBase` 指向一个只存在于被删层里的入口，因此**先校验再落盘**：
     * 校验失败时 settings.json 与生效值都保持原样。
     * @param body 设置页提交的 `{ keys? }`。
     */
    async function resetConfig(body: Record<string, unknown>): Promise<unknown> {
        const keys = resetKeysOf(body.keys);
        const config = getConfig();
        const next: ConfigLayerView = config.settingsLayer;
        for (const key of keys) delete next[key];
        config.validateSettings(next);
        if (Object.keys(next).length === 0) {
            await settings.clear();
        } else {
            await settings.save(next);
        }
        config.replaceSettings(next);
        try {
            await onConfigChanged();
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw fail(500, 'urlfile-failed',
                `配置覆盖已回退并生效，但 URL 文件（urlFile）写入失败：${reason}（下次重载会自动对齐）`);
        }
        return { saved: true, ...getConfig().describe() };
    }

    /**
     * 派发一个管理方法。
     * @param endpoint 方法名（`hooks/list` 等）。
     * @param payload 方法入参。
     */
    async function invoke(endpoint: string, payload: unknown): Promise<unknown> {
        const body = payloadOf(payload);
        switch (endpoint) {
            case 'hooks/list': {
                const sessionId = body.sessionId === undefined ? undefined : sessionIdOf(body.sessionId);
                const config = getConfig();
                const urlFiles = getUrlFiles();
                const baseNames = config.bases.names();
                const hooks = [];
                for (const hook of store.list(sessionId)) {
                    hooks.push({
                        ...hookView(hook),
                        archived: isArchived(ctx, hook.sessionId),
                        urlFiles: await urlFiles.existing(hook.id, baseNames),
                    });
                }
                return { hooks };
            }
            case 'hooks/create': {
                const sessionId = sessionIdOf(body.sessionId);
                await assertSessionExists(sessionId);
                const config = getConfig();
                // 先确认入口集合可解析（direct origin 现取），避免「建了端点却返回不了 URL」。
                config.bases.bases();
                const hook = await store.create({
                    sessionId,
                    name: normalizeName(body.name),
                    tags: normalizeTags(body.tags),
                    defaultMode: normalizeMode(body.defaultMode),
                    format: normalizeFormat(body.format),
                    maxBodyBytes: body.maxBodyBytes === undefined ? undefined
                        : normalizeHookBodyLimit(body.maxBodyBytes, config.limits.maxBodyBytes),
                    // 界面创建 → 'ui'；工具创建走 tools.ts 显式传 'agent'。
                    createdBy: 'ui',
                });
                const urlFiles = await getUrlFiles().write(
                    hook.id, config.bases.urlsFor(config.basePath, hook.token));
                return {
                    hook: hookView(hook),
                    // `url` 是默认入口的完整 URL（管理面与浏览器同源，允许揭示）。
                    url: config.bases.urlFor(config.basePath, hook.token),
                    defaultBase: config.bases.defaultBase,
                    urlFiles,
                };
            }
            case 'hooks/update': {
                if (typeof body.hookId !== 'string') throw fail(400, 'bad-request', 'hookId 是必填项');
                const globalBodyMax = getConfig().limits.maxBodyBytes;
                const patch: HookPatch = {
                    ...(body.name === undefined ? {} : { name: body.name }),
                    ...(body.tags === undefined ? {} : { tags: body.tags }),
                    ...(body.defaultMode === undefined ? {} : { defaultMode: body.defaultMode }),
                    ...(body.format === undefined ? {} : { format: body.format }),
                    ...(body.maxBodyBytes === undefined ? {} : { maxBodyBytes: body.maxBodyBytes }),
                    ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
                };
                const hook = await store.update(body.hookId, patch, globalBodyMax);
                return { hook: hookView(hook) };
            }
            case 'hooks/reveal': {
                if (typeof body.hookId !== 'string') throw fail(400, 'bad-request', 'hookId 是必填项');
                const hook = store.get(body.hookId);
                if (hook === undefined) throw fail(404, 'unknown-endpoint', '没有这个 id 的端点');
                const config = getConfig();
                // 多入口下揭示默认入口；其余入口的完整 URL 只在各自的 urlFile 里。
                return { url: config.bases.urlFor(config.basePath, hook.token) };
            }
            case 'hooks/revoke': {
                if (typeof body.hookId !== 'string') throw fail(400, 'bad-request', 'hookId 是必填项');
                const hook = await store.revoke(body.hookId);
                // UI 撤销不受 createdBy 限制；工具撤销的权限判定在 tools.ts。
                await getUrlFiles().remove(hook.id);
                // raw 端点还要删掉它的载荷目录（清理失败只告警，撤销本身已成功）。
                if (payloads !== undefined && payloads !== null) {
                    await payloads.remove(hook.id);
                }
                return { revoked: true };
            }
            case 'config/get': {
                return getConfig().describe();
            }
            case 'config/set': {
                return saveConfig(body);
            }
            case 'config/reset': {
                return resetConfig(body);
            }
            default:
                throw fail(404, 'unknown-method', `未知的管理方法 ${endpoint}`);
        }
    }

    /**
     * 管理入口：把领域失败折成 `{ok:false}` 包络。
     * @param endpoint 方法名。
     * @param payload 方法入参。
     */
    const handler = async (endpoint: string, payload: unknown): Promise<Record<string, unknown>> => {
        try {
            return { ok: true, value: await invoke(endpoint, payload) };
        } catch (error) {
            const failure = asFailure(error);
            if (failure.code === 'delivery-failed') {
                logger?.warn?.(`[session-webhook] 管理调用 ${endpoint} 失败：${failure.message}`);
            }
            return { ok: false, error: failure };
        }
    };

    // 共享 `/api` 通道上的一条精确 Fetch 路由。
    //
    // 不用 `rpc.handle()`：那个 helper 经 Connection 服务自己的 context 注册 web 路由，
    // 而那个 fiber 并不 inject `webServer`，对任何插件都会抛
    // `cannot get property "webServer" without inject`。
    // 也不用 `rpc.intercept('/api')`：那个座位是排他的，API gateway 已经占着。
    return connection.fetch.register({
        path: ROUTE_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: createManagementFetch(handler, logger),
    });
}

/** 浏览器 RPC 客户端期望的响应包络。 */
interface RpcEnvelope {
    type: 'server-response';
    rpcId: string;
    result: unknown;
}

/**
 * 组一个服务端响应包络。
 * @param rpcId 关联 id。
 * @param result 处理结果。
 */
function envelope(rpcId: string, result: unknown): RpcEnvelope {
    return { type: 'server-response', rpcId, result };
}

/**
 * 把 RPC handler 适配到 Fetch 路由契约：解客户端包络、派发、回带关联 id。
 * @param handler 管理方法分发器。
 * @param logger 可选 logger。
 */
export function createManagementFetch(
    handler: (endpoint: string, payload: unknown) => Promise<Record<string, unknown>>,
    logger?: Logger | null,
): (request: Request) => Promise<Response> {
    return async function managementFetch(request: Request): Promise<Response> {
        if (request.method !== 'POST') {
            return new Response('method not allowed', { status: 405, headers: { allow: 'POST' } });
        }
        let message: unknown;
        try {
            message = await request.json() as unknown;
        } catch {
            return Response.json(envelope('invalid-request', {
                ok: false,
                error: { code: 'bad-request', message: 'body 不是 JSON', details: {} },
            }));
        }
        const rpcId = isRecord(message) && typeof message.rpcId === 'string' ? message.rpcId : 'invalid-request';
        if (!isRecord(message) || message.type !== 'client-request') {
            return Response.json(envelope(rpcId, {
                ok: false,
                error: { code: 'bad-request', message: '期望 client-request 包络', details: {} },
            }));
        }
        const call = message.payload;
        if (!isRecord(call) || typeof call.method !== 'string') {
            return Response.json(envelope(rpcId, {
                ok: false,
                error: { code: 'bad-request', message: 'payload 必须带字符串 method', details: {} },
            }));
        }
        try {
            return Response.json(envelope(rpcId, await handler(call.method, call.payload)));
        } catch (error) {
            logger?.warn?.(`[session-webhook] 管理包络失败：${error instanceof Error ? error.message : String(error)}`);
            return Response.json(envelope(rpcId, {
                ok: false,
                error: { code: 'delivery-failed', message: error instanceof Error ? error.message : String(error), details: {} },
            }), { status: 500 });
        }
    };
}
