/**
 * 持久化注册表（HookStore）。
 *
 * 一份 JSON 文档落在 `$DSH_HOME/session-webhook/hooks.json`，写入方式是同目录
 * tmp + rename（同文件系统内原子）且权限 0600；读全在内存，所有变更串行排在一
 * 条写链上，所以并发 HTTP 投递与管理 RPC 不会交错写。
 *
 * token 按原文存（能力 URL，威胁模型与 `$DSH_HOME/.credentials.yaml` 同级）；
 * 查找走 SHA-256 索引，请求路径上永远不比较明文密钥。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { fail } from './errors.js';
import type { Logger } from './types.js';

/** 注册表文档版本；形状不匹配直接拒绝启动（fail-loud），绝不「当成空表」。 */
export const STORE_VERSION = 1;
/** 令牌随机字节数：32 字节 base64url 后 43 个字符。 */
export const TOKEN_BYTES = 32;
/** 令牌前缀，方便一眼认出这是 session-webhook 的凭据。 */
export const TOKEN_PREFIX = 'si_';

/** 三种投递方式（插话 / 排队 / 静默），顺序即 UI 展示顺序。 */
export const MODES = Object.freeze(['steer', 'queue', 'passive'] as const);

/** 投递方式。 */
export type DeliveryMode = (typeof MODES)[number];

/** 两种端点格式：envelope（结构化 JSON 契约）/ raw（原样载荷落盘）。 */
export const FORMATS = Object.freeze(['envelope', 'raw'] as const);

/** 端点格式。 */
export type HookFormat = (typeof FORMATS)[number];

const MODE_SET: ReadonlySet<string> = new Set(MODES);
const FORMAT_SET: ReadonlySet<string> = new Set(FORMATS);
const NAME_MAX = 48;
const TAGS_MAX = 6;
const TAG_MAX = 20;
const DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
const DELIVERY_MAX = 4000;
/** per-hook 请求体上限的下界（与全局 LIMIT_BOUNDS 的 min 一致）。 */
const HOOK_BODY_BYTES_MIN = 1024;

/** 端点创建者：界面建的是 `ui`，agent 工具建的是 `agent`（撤销权限按它判定）。 */
export type CreatedBy = 'ui' | 'agent';

/** 一条持久化的端点记录（含明文 token，只在进程内使用）。 */
export interface HookRecord {
    id: string;
    sessionId: string;
    name: string;
    tags: string[];
    token: string;
    defaultMode: DeliveryMode;
    /** 端点格式（envelope / raw）；存量记录缺这个字段时归一成 `envelope`。 */
    format: HookFormat;
    /** 该端点自己的请求体上限（字节）；缺省表示跟随全局 maxBodyBytes。 */
    maxBodyBytes?: number;
    enabled: boolean;
    /** 谁建的端点（`ui` / `agent`）；存量记录缺这个字段时归一成 `ui`。 */
    createdBy: CreatedBy;
    createdAt: string;
    lastUsedAt: string | null;
    lastStatus: string | null;
    lastError: string | null;
    deliveryCount: number;
}

/** 一条投递流水（幂等键与最近状态都记在这里，按 24h / 4000 条裁剪）。 */
export interface DeliveryRecord {
    hookId: string;
    /** 调用方给的幂等键；只有带键的投递才有。 */
    key?: string;
    deliveryId: string;
    status: string;
    createdAt: number;
}

/** 对外投影：绝不携带明文 token。 */
export interface HookView {
    id: string;
    sessionId: string;
    name: string;
    tags: string[];
    defaultMode: DeliveryMode;
    format: HookFormat;
    /** 该端点的请求体上限；undefined 表示跟随全局。 */
    maxBodyBytes?: number;
    enabled: boolean;
    createdBy: CreatedBy;
    maskedUrl: string;
    createdAt: string;
    lastUsedAt: string | null;
    lastStatus: string | null;
    lastError: string | null;
    deliveryCount: number;
}

/** 创建一个端点的入参；name/tags/defaultMode 允许是任意 JSON 值，由下面的规范化函数校验。 */
export interface CreateHookInput {
    sessionId: string;
    name: unknown;
    tags?: unknown;
    defaultMode?: unknown;
    /** 端点格式（envelope / raw）；省略按 envelope。 */
    format?: unknown;
    /** 端点自己的请求体上限；省略表示跟随全局。 */
    maxBodyBytes?: unknown;
    /** 创建者；省略或不认识的值一律按 `ui`（浏览器管理面不传这个字段）。 */
    createdBy?: unknown;
}

/** 局部更新端点的入参；`undefined` 表示该字段不动。 */
export interface HookPatch {
    name?: unknown;
    tags?: unknown;
    defaultMode?: unknown;
    format?: unknown;
    maxBodyBytes?: unknown;
    enabled?: unknown;
}

/** HookStore 的构造参数。 */
export interface HookStoreOptions {
    /** 绝对路径的注册表文档。 */
    file: string;
    logger?: Logger | null;
}

/** 认幂等键时回给调用方的结果。 */
export interface DeliveryClaim {
    deliveryId: string;
    existing: boolean;
}

/** 判断一个 JSON 值是不是普通对象（数组与 null 都不算）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 计算 bearer token 的索引摘要；注册表从不按明文建索引。 */
function digest(token: string): string {
    return createHash('sha256').update(token, 'utf8').digest('base64url');
}

/** 铸造一个不可猜的能力令牌。 */
function mintToken(): string {
    return TOKEN_PREFIX + randomBytes(TOKEN_BYTES).toString('base64url');
}

/**
 * 校验端点格式。
 * @param value 任意 JSON 值。
 * @param fallback 缺省时用的格式（默认 envelope）。
 */
export function normalizeFormat(value: unknown, fallback: HookFormat = 'envelope'): HookFormat {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'string' || !FORMAT_SET.has(value)) {
        throw fail(400, 'bad-request', `format 必须是 ${FORMATS.join('、')} 之一`);
    }
    return value as HookFormat;
}

/**
 * 校验 per-hook 请求体上限。
 *
 * 上界是调用方传入的全局 maxBodyBytes：全局值是管理员定死的硬顶，端点只能
 * 在顶内调；要接更大的文件，先由管理员在设置页 / YAML 把全局顶抬高。
 * @param value 任意 JSON 值；undefined/null 表示「跟随全局」。
 * @param globalMax 全局 maxBodyBytes（上界）。
 * @returns 合法上限，或 undefined（跟随全局）。
 */
export function normalizeHookBodyLimit(value: unknown, globalMax: number): number | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw fail(400, 'bad-request', 'maxBodyBytes 必须是整数（字节）');
    }
    if (value < HOOK_BODY_BYTES_MIN || value > globalMax) {
        throw fail(400, 'bad-request', `maxBodyBytes 必须在 ${HOOK_BODY_BYTES_MIN} 与全局上限 ${globalMax} 之间（要更大请先抬高全局上限）`);
    }
    return value;
}

/**
 * 修剪并限定用户给的名称。
 * @param value 任意 JSON 值。
 * @returns 合法名称。
 */
export function normalizeName(value: unknown): string {
    if (typeof value !== 'string') throw fail(400, 'bad-request', 'name 必须是字符串');
    const name = value.trim();
    if (name === '') throw fail(400, 'bad-request', 'name 不能为空');
    if ([...name].length > NAME_MAX) throw fail(400, 'bad-request', `name 最多 ${NAME_MAX} 个字符`);
    return name;
}

/**
 * 修剪、限定并去重标签列表；字符串按逗号切分（兼容 curl 里图省事写 `a,b`）。
 * @param value 任意 JSON 值。
 */
export function normalizeTags(value: unknown): string[] {
    if (value === undefined || value === null) return [];
    const list = Array.isArray(value) ? value : String(value).split(',');
    const tags: string[] = [];
    for (const entry of list) {
        if (typeof entry !== 'string') throw fail(400, 'bad-request', 'tags 必须是字符串数组');
        const tag = entry.trim();
        if (tag === '') continue;
        if ([...tag].length > TAG_MAX) throw fail(400, 'bad-request', `每个 tag 最多 ${TAG_MAX} 个字符`);
        if (!tags.includes(tag)) tags.push(tag);
    }
    if (tags.length > TAGS_MAX) throw fail(400, 'bad-request', `最多支持 ${TAGS_MAX} 个 tag`);
    return tags;
}

/**
 * 校验投递方式。
 * @param value 任意 JSON 值。
 * @param fallback 缺省时用的方式（默认 steer）。
 */
export function normalizeMode(value: unknown, fallback: DeliveryMode = 'steer'): DeliveryMode {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'string' || !MODE_SET.has(value)) {
        throw fail(400, 'bad-request', `mode 必须是 ${MODES.join('、')} 之一`);
    }
    return value as DeliveryMode;
}

/**
 * 一条端点的对外投影。
 * @param hook 持久化记录。
 * @returns 不含 token 的视图（maskedUrl 只留前缀与末 4 位）。
 */
export function hookView(hook: HookRecord): HookView {
    return {
        id: hook.id,
        sessionId: hook.sessionId,
        name: hook.name,
        tags: [...hook.tags],
        defaultMode: hook.defaultMode,
        format: hook.format ?? 'envelope',
        ...(hook.maxBodyBytes === undefined ? {} : { maxBodyBytes: hook.maxBodyBytes }),
        enabled: hook.enabled,
        createdBy: hook.createdBy ?? 'ui',
        maskedUrl: `${TOKEN_PREFIX}${hook.token.slice(TOKEN_PREFIX.length, TOKEN_PREFIX.length + 4)}…${hook.token.slice(-4)}`,
        createdAt: hook.createdAt,
        lastUsedAt: hook.lastUsedAt ?? null,
        lastStatus: hook.lastStatus ?? null,
        lastError: hook.lastError ?? null,
        deliveryCount: hook.deliveryCount ?? 0,
    };
}

/** 一个插件激活周期内独占的注册表实例。 */
export class HookStore {
    /** 注册表文档的绝对路径（README/运维与测试都用）。 */
    readonly file: string;
    #hooks = new Map<string, HookRecord>();
    #byToken = new Map<string, string>();
    #deliveries: DeliveryRecord[] = [];
    /** 写链：每个变更挂在上一次写之后，保证落盘顺序与内存顺序一致。 */
    #chain: Promise<void> = Promise.resolve();
    /** 幂等键 → deliveryId 的内存索引（文档里同时有持久副本）。 */
    #pendingKeys = new Map<string, string>();
    #logger: Logger | null;

    /**
     * @param options 注册表绝对路径与可选 logger。
     */
    constructor({ file, logger }: HookStoreOptions) {
        if (typeof file !== 'string' || file === '') throw new TypeError('HookStore 需要文件路径');
        this.file = file;
        this.#logger = logger ?? null;
    }

    /** 载入并校验文档；文件不存在时从空表开始。 */
    async load(): Promise<this> {
        let text: string;
        try {
            text = await readFile(this.file, 'utf8');
        } catch (error) {
            if (isRecord(error) && error.code === 'ENOENT') return this;
            throw error;
        }
        let document: unknown;
        try {
            document = JSON.parse(text);
        } catch {
            throw new Error(`session-webhook: ${this.file} 不是合法 JSON`);
        }
        if (!isRecord(document) || document.version !== STORE_VERSION || !Array.isArray(document.hooks)) {
            throw new Error(`session-webhook: ${this.file} 的形状不受支持`);
        }
        for (const entry of document.hooks) {
            // 与原型一致：只校验 token/sessionId 两个键，其余字段按存量记录原样信任。
            if (!isRecord(entry) || typeof entry.token !== 'string' || typeof entry.sessionId !== 'string') continue;
            const hook = entry as unknown as HookRecord;
            // 存量记录没有 createdBy（任务书口径）：归一成 'ui'，这样下一次落盘就补齐，
            // 撤销权限判定也不会把老端点误判成 agent 建的。
            hook.createdBy = hook.createdBy === 'agent' ? 'agent' : 'ui';
            // 同理：format 缺省归一成 'envelope'（v0.3 之前只有这一种格式）。
            hook.format = hook.format === 'raw' ? 'raw' : 'envelope';
            // maxBodyBytes 不归一：undefined 就是「跟随全局」的语义，落盘时保持缺省。
            this.#hooks.set(hook.id, hook);
            this.#byToken.set(digest(hook.token), hook.id);
        }
        this.#deliveries = Array.isArray(document.deliveries) ? document.deliveries as unknown as DeliveryRecord[] : [];
        this.#pruneDeliveries();
        return this;
    }

    /**
     * 列出端点，新的在前。
     * @param sessionId 只列该会话的端点（省略则列全部）。
     */
    list(sessionId?: string): HookRecord[] {
        const hooks = [...this.#hooks.values()]
            .filter((hook) => sessionId === undefined || hook.sessionId === sessionId)
            .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
        return hooks;
    }

    /**
     * 按公开 id 取一条端点。
     * @param id 端点 id。
     */
    get(id: string): HookRecord | undefined {
        return this.#hooks.get(id);
    }

    /**
     * 用 webhook URL 里的 bearer token 反查端点。
     * @param token URL 路径里的原始 token。
     * @returns 命中的记录，或 undefined。
     */
    findByToken(token: string): HookRecord | undefined {
        if (typeof token !== 'string' || token.length === 0 || token.length > 128) return undefined;
        const id = this.#byToken.get(digest(token));
        return id === undefined ? undefined : this.#hooks.get(id);
    }

    /**
     * 建一个绑定到某会话的端点。
     * @param input 会话 id、名称、可选标签、默认投递方式、格式与请求体上限。
     * @param globalBodyMax 全局请求体上限（校验 per-hook 覆盖；undefined 表示本入口不校验，
     *   调用方须自行归一 maxBodyBytes）。
     * @returns 新建的记录（含明文 token，只在进程内流转）。
     */
    async create(input: CreateHookInput, globalBodyMax?: number): Promise<HookRecord> {
        const sessionId = input.sessionId;
        if (typeof sessionId !== 'string' || sessionId.trim() === '') {
            throw fail(400, 'bad-request', 'sessionId 是必填项');
        }
        const name = normalizeName(input.name);
        const tags = normalizeTags(input.tags);
        const defaultMode = normalizeMode(input.defaultMode);
        const format = normalizeFormat(input.format);
        const maxBodyBytes = input.maxBodyBytes === undefined || input.maxBodyBytes === null
            ? undefined
            : normalizeHookBodyLimit(input.maxBodyBytes, globalBodyMax ?? Number.MAX_SAFE_INTEGER);
        const createdBy: CreatedBy = input.createdBy === 'agent' ? 'agent' : 'ui';
        const clash = this.list(sessionId).find((hook) => hook.name === name);
        if (clash !== undefined) {
            throw fail(409, 'name-taken', `当前会话已有名为「${name}」的端点`);
        }
        const token = mintToken();
        const hook: HookRecord = {
            id: `wh_${randomUUID()}`,
            sessionId,
            name,
            tags,
            token,
            defaultMode,
            format,
            ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
            enabled: true,
            createdBy,
            createdAt: new Date().toISOString(),
            lastUsedAt: null,
            lastStatus: null,
            lastError: null,
            deliveryCount: 0,
        };
        this.#hooks.set(hook.id, hook);
        this.#byToken.set(digest(token), hook.id);
        await this.#flush();
        return hook;
    }

    /**
     * 局部更新一条端点。
     * @param id 端点 id。
     * @param patch 只带要改的字段。
     * @returns 更新后的记录。
     */
    async update(id: string, patch: HookPatch, globalBodyMax?: number): Promise<HookRecord> {
        const hook = this.#require(id);
        const next: HookRecord = { ...hook };
        if (patch.name !== undefined) {
            const name = normalizeName(patch.name);
            const clash = this.list(hook.sessionId).find((other) => other.id !== id && other.name === name);
            if (clash !== undefined) throw fail(409, 'name-taken', `当前会话已有名为「${name}」的端点`);
            next.name = name;
        }
        if (patch.tags !== undefined) next.tags = normalizeTags(patch.tags);
        if (patch.defaultMode !== undefined) next.defaultMode = normalizeMode(patch.defaultMode);
        if (patch.format !== undefined) next.format = normalizeFormat(patch.format);
        if (patch.maxBodyBytes !== undefined) {
            if (globalBodyMax === undefined) {
                throw fail(400, 'bad-request', '本入口不支持修改 maxBodyBytes');
            }
            const limit = normalizeHookBodyLimit(patch.maxBodyBytes, globalBodyMax);
            // 显式传 null = 清掉覆盖、回到跟随全局；与「字段不动」(undefined) 区分开。
            if (limit === undefined) delete next.maxBodyBytes;
            else next.maxBodyBytes = limit;
        }
        if (patch.enabled !== undefined) {
            if (typeof patch.enabled !== 'boolean') throw fail(400, 'bad-request', 'enabled 必须是布尔值');
            next.enabled = patch.enabled;
        }
        this.#hooks.set(id, next);
        await this.#flush();
        return next;
    }

    /**
     * 永久删除一条端点；它的 URL 立刻失效。
     * @param id 端点 id。
     * @returns 被删掉的记录。
     */
    async revoke(id: string): Promise<HookRecord> {
        const hook = this.#require(id);
        this.#hooks.delete(id);
        this.#byToken.delete(digest(hook.token));
        this.#deliveries = this.#deliveries.filter((record) => record.hookId !== id);
        await this.#flush();
        return hook;
    }

    /**
     * 占一次投递，并按调用方给的幂等键去重（键按端点隔离）。
     * @param hook 目标端点。
     * @param key 调用方幂等键（省略/空串表示不去重）。
     * @returns 投递 id 与「是不是重复投递」。
     */
    async beginDelivery(hook: HookRecord, key: unknown): Promise<DeliveryClaim> {
        if (key !== undefined && key !== null && key !== '') {
            if (typeof key !== 'string' || key.length > 200) {
                throw fail(400, 'bad-request', 'idempotencyKey 必须是最多 200 字符的字符串');
            }
            const memoryKey = `${hook.id}\u0000${key}`;
            const pending = this.#pendingKeys.get(memoryKey);
            if (pending !== undefined) return { deliveryId: pending, existing: true };
            const stored = this.#deliveries.find((record) => record.hookId === hook.id && record.key === key);
            if (stored !== undefined) {
                this.#pendingKeys.set(memoryKey, stored.deliveryId);
                return { deliveryId: stored.deliveryId, existing: true };
            }
            const deliveryId = `dl_${randomUUID()}`;
            this.#pendingKeys.set(memoryKey, deliveryId);
            this.#deliveries.push({
                hookId: hook.id,
                key,
                deliveryId,
                status: 'pending',
                createdAt: Date.now(),
            });
            this.#pruneDeliveries();
            await this.#flush();
            return { deliveryId, existing: false };
        }
        return { deliveryId: `dl_${randomUUID()}`, existing: false };
    }

    /**
     * 记录一次投递的结局，并刷新端点上的最近使用列。
     * @param hookId 端点 id。
     * @param deliveryId 投递 id。
     * @param status 结局（delivered / failed …）。
     * @param error 失败 code（成功时省略）。
     */
    async settleDelivery(hookId: string, deliveryId: string, status: string, error?: string): Promise<void> {
        const hook = this.#hooks.get(hookId);
        if (hook !== undefined) {
            this.#hooks.set(hookId, {
                ...hook,
                lastUsedAt: new Date().toISOString(),
                lastStatus: status,
                lastError: error ?? null,
                deliveryCount: (hook.deliveryCount ?? 0) + (status === 'delivered' ? 1 : 0),
            });
        }
        const record = this.#deliveries.find((entry) => entry.deliveryId === deliveryId);
        if (record !== undefined) record.status = status;
        await this.#flush();
    }

    /** 按 id 取记录，取不到即 404。 */
    #require(id: string): HookRecord {
        const hook = typeof id === 'string' ? this.#hooks.get(id) : undefined;
        if (hook === undefined) throw fail(404, 'unknown-endpoint', '没有这个 id 的端点');
        return hook;
    }

    /** 按 24h / 4000 条裁剪投递流水，并清掉悬浮的幂等键索引。 */
    #pruneDeliveries(): void {
        const cutoff = Date.now() - DELIVERY_TTL_MS;
        this.#deliveries = this.#deliveries.filter((record) => record.createdAt >= cutoff);
        if (this.#deliveries.length > DELIVERY_MAX) {
            this.#deliveries = this.#deliveries.slice(-DELIVERY_MAX);
        }
        for (const [key, value] of this.#pendingKeys) {
            if (!this.#deliveries.some((record) => record.deliveryId === value)) this.#pendingKeys.delete(key);
        }
    }

    /**
     * 把当前内存快照排到写链尾部落盘。
     * 内存快照在入队时就冻结，所以后到的变更不会影响已排队的这一份。
     */
    #flush(): Promise<void> {
        const snapshot = JSON.stringify({
            version: STORE_VERSION,
            hooks: [...this.#hooks.values()],
            deliveries: this.#deliveries,
        }, null, 2);
        const run = this.#chain.then(async () => {
            const directory = dirname(this.file);
            await mkdir(directory, { recursive: true, mode: 0o700 });
            const temporary = `${this.file}.${String(process.pid)}.${String(Date.now())}.tmp`;
            await writeFile(temporary, snapshot, { mode: 0o600 });
            await chmod(temporary, 0o600);
            await rename(temporary, this.file);
        });
        this.#chain = run.catch((error: unknown) => {
            this.#logger?.warn?.(`[session-webhook] store write failed: ${error instanceof Error ? error.message : String(error)}`);
        });
        return run;
    }
}
