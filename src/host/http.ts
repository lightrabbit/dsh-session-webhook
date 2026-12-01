/**
 * 入站 HTTP 面。
 *
 * `config.basePath` 下的一条 prefix 路由处理三件事：
 *   GET  <base>            恒定能力表（不读 token、不读注册表）
 *   GET  <base>/hooks/<t>  单个端点的自述
 *   POST <base>/hooks/<t>  把一条消息投进它绑定的会话
 *
 * 能力表刻意是编译期常量：这条路由不需要 token 就能访问，任何从注册表读出来的值
 * 都会变成枚举泄漏（端点名、标签、会话标题、数量）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Context } from '@deepseek-ai/cordis';

import { asFailure, fail, statusOf } from './errors.js';
import { buildMessage, deliver, isArchived, preflight, resolveTarget } from './deliver.js';
import type { DeliveryMode, HookStore } from './store.js';
import type { AgentsService, InjectConfig, Logger } from './types.js';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const RATE_WINDOW_MS = 60_000;

/** 判断一个 JSON 值是不是普通对象（数组与 null 都不算）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 写一个 JSON 响应；已经结束的 socket 直接放过。
 * @param res 响应对象。
 * @param status HTTP 状态码。
 * @param body 可序列化的响应体。
 * @param extraHeaders 额外响应头。
 */
function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
    if (res.writableEnded || res.destroyed) return;
    const text = JSON.stringify(body);
    res.writeHead(status, {
        ...JSON_HEADERS,
        'content-length': String(Buffer.byteLength(text)),
        ...extraHeaders,
    });
    res.end(text);
}

/**
 * 用共享的错误包络失败掉一个请求。
 * @param res 响应对象。
 * @param error 捕获到的任意值。
 */
function sendFailure(res: ServerResponse, error: unknown): void {
    sendJson(res, statusOf(error), { ok: false, error: asFailure(error) });
}

/**
 * 恒定能力表——绝不从已存状态派生。
 * @param config 归一化后的配置。
 */
function capabilityBody(config: InjectConfig): Record<string, unknown> {
    return {
        ok: true,
        service: 'session-inject',
        version: 1,
        addressing: 'url-token',
        modes: ['steer', 'queue', 'passive'],
        limits: {
            bodyBytes: config.maxBodyBytes,
            textBytes: config.maxTextBytes,
            ratePerMinute: config.ratePerMinute,
        },
    };
}

/**
 * 读一个有上限的 JSON 请求体；超限的请求在读满之前就停下。
 * @param req 请求对象（可异步迭代）。
 * @param limit 字节上限。
 * @returns 解析出的任意 JSON 值。
 */
async function readJsonBody(req: IncomingMessage, limit: number): Promise<unknown> {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
        throw fail(413, 'payload-too-large', `请求体最多 ${limit} 字节`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        total += buffer.length;
        if (total > limit) throw fail(413, 'payload-too-large', `请求体最多 ${limit} 字节`);
        chunks.push(buffer);
    }
    const text = Buffer.concat(chunks, total).toString('utf8');
    try {
        return JSON.parse(text) as unknown;
    } catch {
        throw fail(400, 'bad-request', '请求体不是合法 JSON');
    }
}

/** 滑窗限流器，每个端点一个桶。 */
class RateLimiter {
    #perMinute: number;
    #buckets = new Map<string, number[]>();

    /**
     * @param perMinute 每分钟允许的投递数（非正数或非法值等于不限流）。
     */
    constructor(perMinute: number) {
        this.#perMinute = perMinute;
    }

    /**
     * 消耗一个配额，或带着 Retry-After 提示失败。
     * @param hookId 端点 id。
     */
    take(hookId: string): void {
        if (!Number.isFinite(this.#perMinute) || this.#perMinute <= 0) return;
        const now = Date.now();
        const recent = (this.#buckets.get(hookId) ?? []).filter((stamp) => now - stamp < RATE_WINDOW_MS);
        if (recent.length >= this.#perMinute) {
            const waitMs = RATE_WINDOW_MS - (now - (recent[0] ?? now));
            throw fail(429, 'rate-limited', `该端点超过每分钟 ${String(this.#perMinute)} 次投递的限制`, {
                retryAfterMs: Math.max(0, waitMs),
            });
        }
        recent.push(now);
        this.#buckets.set(hookId, recent);
    }

    /**
     * 忘掉一个端点的历史（吊销时）。
     * @param hookId 端点 id。
     */
    forget(hookId: string): void {
        this.#buckets.delete(hookId);
    }
}

/** 校验过的投递正文。 */
interface DeliveryBody {
    text: string;
    source: string | undefined;
    mode: DeliveryMode | undefined;
    idempotencyKey: unknown;
}

/**
 * 校验自由文本的投递正文。
 * @param body 解析出的任意 JSON 值。
 * @param config 归一化后的配置。
 */
function readDeliveryBody(body: unknown, config: InjectConfig): DeliveryBody {
    if (!isRecord(body)) {
        throw fail(400, 'bad-request', '请求体必须是 JSON 对象');
    }
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (text === '') throw fail(400, 'bad-request', 'text 必须是非空字符串');
    if (Buffer.byteLength(text, 'utf8') > config.maxTextBytes) {
        throw fail(413, 'payload-too-large', `text 最多 ${config.maxTextBytes} 字节`);
    }
    let source: string | undefined;
    if (body.source !== undefined && body.source !== null) {
        if (typeof body.source !== 'string' || body.source.length > 100) {
            throw fail(400, 'bad-request', 'source 必须是最多 100 字符的字符串');
        }
        source = body.source.trim();
    }
    let mode: DeliveryMode | undefined;
    if (body.mode !== undefined && body.mode !== null) {
        if (body.mode !== 'steer' && body.mode !== 'queue' && body.mode !== 'passive') {
            throw fail(400, 'bad-request', 'mode 必须是 steer、queue、passive 之一');
        }
        mode = body.mode;
    }
    return { text, source, mode, idempotencyKey: body.idempotencyKey };
}

/** 注册 handler 需要的依赖。 */
export interface WebhookHandlerOptions {
    ctx: Context;
    agents: AgentsService;
    config: InjectConfig;
    store: HookStore;
    logger?: Logger | null;
}

/**
 * 构造挂在 web server 上的 `(req, res)` handler。
 * @param options 上下文、agents、配置、注册表与可选 logger。
 * @returns 处理一次 HTTP 请求的异步函数。
 */
export function createWebhookHandler(
    { ctx, agents, config, store, logger }: WebhookHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
    const limiter = new RateLimiter(config.ratePerMinute);
    const basePath = config.basePath.replace(/\/+$/, '');

    return async function handleWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
        try {
            const url = new URL(req.url ?? '/', 'http://localhost');
            if (!url.pathname.startsWith(basePath)) throw fail(404, 'not-found', '未知路径');
            const suffix = url.pathname.slice(basePath.length);
            if (suffix === '' || suffix === '/') {
                if (req.method !== 'GET') {
                    sendJson(res, 405, {
                        ok: false,
                        error: { code: 'method-not-allowed', message: '方法不允许', details: {} },
                    }, { allow: 'GET' });
                    return;
                }
                sendJson(res, 200, capabilityBody(config));
                return;
            }
            if (!suffix.startsWith('/hooks/')) throw fail(404, 'not-found', '未知路径');

            const rawToken = suffix.slice('/hooks/'.length).replace(/\/+$/, '');
            if (!TOKEN_PATTERN.test(rawToken)) throw fail(404, 'unknown-endpoint', '没有端点匹配该 URL');
            const hook = store.findByToken(rawToken);
            if (hook === undefined) throw fail(404, 'unknown-endpoint', '没有端点匹配该 URL');

            if (req.method === 'GET') {
                sendJson(res, 200, {
                    ok: true,
                    endpoint: {
                        name: hook.name,
                        tags: hook.tags,
                        defaultMode: hook.defaultMode,
                        enabled: hook.enabled,
                        createdAt: hook.createdAt,
                    },
                    session: { archived: isArchived(ctx, hook.sessionId) },
                    limits: {
                        bodyBytes: config.maxBodyBytes,
                        textBytes: config.maxTextBytes,
                        ratePerMinute: config.ratePerMinute,
                    },
                });
                return;
            }
            if (req.method !== 'POST') {
                sendJson(res, 405, {
                    ok: false,
                    error: { code: 'method-not-allowed', message: '方法不允许', details: {} },
                }, { allow: 'GET, POST' });
                return;
            }

            if (hook.enabled !== true) throw fail(403, 'endpoint-disabled', '该端点已停用');
            const contentType = String(req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase();
            if (contentType !== 'application/json') {
                throw fail(415, 'unsupported-media-type', 'content-type 必须是 application/json');
            }
            const body = readDeliveryBody(await readJsonBody(req, config.maxBodyBytes), config);
            const mode = body.mode ?? hook.defaultMode;
            // 在 202 之前就拒掉死目标：一个受理了却永远跑不起来的投递，正是这个端点要避免的失败模式。
            await preflight(ctx, agents, hook, mode);

            limiter.take(hook.id);
            const { deliveryId, existing } = await store.beginDelivery(hook, body.idempotencyKey);
            if (existing) {
                sendJson(res, 202, { ok: true, deliveryId, mode, acceptedAt: new Date().toISOString(), duplicate: true });
                return;
            }

            const acceptedAt = new Date().toISOString();
            const run = (async () => {
                const target = await resolveTarget(ctx, agents, hook);
                deliver(target.agent, mode, buildMessage(hook, body.text, body.source, deliveryId));
                return target;
            })();
            const settle = (status: string, error?: string): void => {
                store.settleDelivery(hook.id, deliveryId, status, error).catch((writeError: unknown) => {
                    logger?.warn?.(`[session-inject] could not record delivery ${deliveryId}: ${writeError instanceof Error ? writeError.message : String(writeError)}`);
                });
            };

            if (url.searchParams.get('wait') === '1') {
                try {
                    const target = await run;
                    await settle('delivered');
                    sendJson(res, 200, { ok: true, deliveryId, mode, resumed: target.resumed, delivered: true, acceptedAt });
                } catch (error) {
                    await settle('failed', asFailure(error).code);
                    sendFailure(res, error);
                }
                return;
            }

            sendJson(res, 202, { ok: true, deliveryId, mode, acceptedAt });
            run.then(
                () => settle('delivered'),
                (error: unknown) => {
                    const failure = asFailure(error);
                    settle('failed', failure.code);
                    logger?.warn?.(`[session-inject] delivery ${deliveryId} failed: ${failure.code} ${failure.message}`);
                },
            );
        } catch (error) {
            sendFailure(res, error);
        }
    };
}
