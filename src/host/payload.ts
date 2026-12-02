/**
 * RawPayloadStore：raw 端点的原样载荷落盘。
 *
 * 布局（docs/DESIGN.md raw 节）：
 *
 *   <dataDir>/raw/<hookId>/<deliveryId>.json   ← 请求元数据（envelope）
 *   <dataDir>/raw/<hookId>/<deliveryId>.body   ← 原样字节（不解析、不转码）
 *
 * 设计要点：
 *   - body 必须存**原样字节**：GitHub `X-Hub-Signature-256` 一类 HMAC 验签以
 *     「服务端收到的原始字节」为输入，重序列化的 JSON 验签必败；同时 jq 直接可用。
 *   - envelope 恒小（请求头 + 元数据），可以整读；body 大小只受上限约束。
 *   - 目录按 hookId 分：revoke 删一个端点只动它自己的目录，路径含不可猜的
 *     hookId / deliveryId，构成事实上的 capability；0600 防其他系统用户。
 *   - 写入与清扫都在 host 进程完成，不受会话沙箱影响；会话侧只读。
 *   - 原子写（tmp + rename）与权限（0700/0600）沿用 urlfile 的同款模式。
 */
import { createHash } from 'node:crypto';
import { chmod, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Logger } from './types.js';

/** raw 载荷目录名（位于插件数据目录之下）。 */
export const RAW_DIRNAME = 'raw';

/** 端点 id 允许的字符（与 urlfile 同款：store 生成 `wh_<uuid>`，同时防路径穿越）。 */
const HOOK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
/** 投递 id 允许的字符（store 生成 `dl_<uuid>`）。 */
const DELIVERY_ID_PATTERN = /^dl_[A-Za-z0-9_-]{1,64}$/;

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

/** 一次 raw 投递的请求元数据（落盘 envelope 的形状）。 */
export interface RawRequestMeta {
    /** HTTP 方法（如 POST）。 */
    method: string;
    /** 请求路径原样（含 token；只在磁盘上，绝不进会话消息）。 */
    path: string;
    /** 查询串（不含 '?'；空串表示无）。 */
    query: string;
    /** 请求头原值（小写键；含签名头等敏感值，同样只在磁盘上）。 */
    headers: Record<string, string>;
    /** content-type 原样（空串表示未带）。 */
    contentType: string;
    /** 收到请求的时刻（ISO 字符串）。 */
    receivedAt: string;
    /** 本插件认出的投递 id（同时也是文件名）。 */
    deliveryId: string;
    /** 绑定端点名（消息标签同款；便于人读）。 */
    hookName: string;
}

/** 写盘结果：两个文件的绝对路径与 sha256。 */
export interface StoredPayload {
    /** 元数据文件绝对路径。 */
    metaFile: string;
    /** 原样字节文件绝对路径。 */
    bodyFile: string;
    /** body 的 sha256 hex（完整 64 位十六进制）。 */
    sha256: string;
    /** body 字节数。 */
    bodyBytes: number;
}

/** 清扫配置（TTL 与数量上限，来自插件 Config）。 */
export interface RawRetention {
    /** 过期毫秒数；文件 mtime 早于 now - ttl 即删。 */
    ttlMs: number;
    /** 每端点保留的最大投递数（超出删最旧）。 */
    maxFiles: number;
}

/** 构造参数。 */
export interface RawPayloadStoreOptions {
    /** raw 根目录（`<dataDir>/raw`）。 */
    directory: string;
    logger?: Logger | null;
}

/**
 * raw 载荷的磁盘管理器。
 *
 * 实例本身无状态（只记根目录），读取/写入/清理都直接走文件系统，
 * 重建实例代价为零（`config/set` 重建 handler 时可以放心换新实例）。
 */
export class RawPayloadStore {
    readonly directory: string;
    #logger: Logger | null;

    constructor({ directory, logger }: RawPayloadStoreOptions) {
        if (typeof directory !== 'string' || directory === '') throw new TypeError('RawPayloadStore 需要目录路径');
        this.directory = directory;
        this.#logger = logger ?? null;
    }

    /**
     * 落一次 raw 投递（envelope + body 两文件，原子写）。
     *
     * 在 HTTP 请求路径内同步调用：写失败要让请求得到 5xx（调用方可以重试），
     * 绝不出现「202 已受理但文件不存在」。
     * @param hookId 端点 id（目录名）。
     * @param meta 请求元数据。
     * @param body 原样字节。
     * @returns 两个文件的绝对路径与 sha256。
     */
    async save(hookId: string, meta: RawRequestMeta, body: Buffer): Promise<StoredPayload> {
        this.#assertHookId(hookId);
        if (!DELIVERY_ID_PATTERN.test(meta.deliveryId)) {
            throw new Error(`session-webhook: 非法的投递 id ${JSON.stringify(meta.deliveryId)}`);
        }
        const dir = join(this.directory, hookId);
        await mkdir(dir, { recursive: true, mode: DIRECTORY_MODE });
        await chmod(dir, DIRECTORY_MODE);

        const sha256 = createHash('sha256').update(body).digest('hex');
        const document = {
            version: 1,
            ...meta,
            bodyBytes: body.length,
            sha256,
        };
        const metaFile = join(dir, `${meta.deliveryId}.json`);
        const bodyFile = join(dir, `${meta.deliveryId}.body`);

        await this.#writeFile(metaFile, `${JSON.stringify(document, null, 2)}\n`);
        await this.#writeFile(bodyFile, body);
        return { metaFile, bodyFile, sha256, bodyBytes: body.length };
    }

    /**
     * 删除一个端点的整个载荷目录（revoke 路径）。
     * @param hookId 端点 id。
     * @returns 是否实际删除了目录。
     */
    async remove(hookId: string): Promise<boolean> {
        this.#assertHookId(hookId);
        const dir = join(this.directory, hookId);
        try {
            await rm(dir, { recursive: true, force: true });
            return true;
        } catch (error) {
            this.#warn(`无法删除端点 ${hookId} 的载荷目录 ${dir}：${describeError(error)}`);
            return false;
        }
    }

    /**
     * 清扫一个端点的过期/超额载荷（每次 raw 投递后惰性调用）。
     *
     * 清扫失败只告警、不抛错：载荷清理是留存策略，不是投递契约的一部分。
     * @param hookId 端点 id。
     * @param retention TTL 与数量上限。
     * @returns 实际删除的文件数（失败不影响返回值语义）。
     */
    async sweep(hookId: string, retention: RawRetention): Promise<number> {
        this.#assertHookId(hookId);
        const dir = join(this.directory, hookId);
        let entries: string[];
        try {
            entries = await readdir(dir);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
            this.#warn(`无法列举端点 ${hookId} 的载荷目录：${describeError(error)}`);
            return 0;
        }
        // 收集成对的投递（按 .json 主文件计），取 mtime 排序。
        const deliveryIds = new Set(entries.map((name) => name.replace(/\.(json|body)$/, '')));
        const stamps: Array<{ deliveryId: string; mtime: number }> = [];
        for (const deliveryId of deliveryIds) {
            try {
                const info = await stat(join(dir, `${deliveryId}.json`));
                stamps.push({ deliveryId, mtime: info.mtimeMs });
            } catch {
                // 元数据文件不在（半写或手工删过）：按 body 的时间兜底。
                try {
                    const info = await stat(join(dir, `${deliveryId}.body`));
                    stamps.push({ deliveryId, mtime: info.mtimeMs });
                } catch {
                    continue;
                }
            }
        }
        const cutoff = Date.now() - retention.ttlMs;
        stamps.sort((a, b) => a.mtime - b.mtime);
        const keep = new Set<string>();
        for (let index = stamps.length - 1; index >= 0; index -= 1) {
            const entry = stamps[index];
            // 从新到旧保留 maxFiles 个；更旧且已过 TTL 的一律删。
            if (stamps.length - index <= retention.maxFiles && entry.mtime >= cutoff) keep.add(entry.deliveryId);
        }
        let removed = 0;
        for (const entry of stamps) {
            if (keep.has(entry.deliveryId)) continue;
            for (const suffix of ['.json', '.body']) {
                try {
                    await rm(join(dir, `${entry.deliveryId}${suffix}`), { force: true });
                } catch (error) {
                    this.#warn(`无法清理载荷文件 ${entry.deliveryId}${suffix}：${describeError(error)}`);
                    continue;
                }
            }
            removed += 1;
        }
        return removed;
    }

    /**
     * 全量清扫所有端点（插件 apply 时自愈调用；目录不存在的端点跳过）。
     * @param retention TTL 与数量上限。
     */
    async sweepAll(retention: RawRetention): Promise<void> {
        let hooks: string[];
        try {
            hooks = await readdir(this.directory);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            this.#warn(`无法列举 raw 目录：${describeError(error)}`);
            return;
        }
        for (const hookId of hooks) {
            if (!HOOK_ID_PATTERN.test(hookId)) continue;
            await this.sweep(hookId, retention);
        }
    }

    /** 原子写一个载荷文件：临时文件 0600 → rename 覆盖。 */
    async #writeFile(path: string, content: string | Buffer): Promise<void> {
        const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(temporary, content, { mode: FILE_MODE });
        try {
            await chmod(temporary, FILE_MODE);
            await rename(temporary, path);
        } catch (error) {
            await rm(temporary, { force: true }).catch(() => {});
            throw error;
        }
    }

    /** 校验端点 id 形态，阻止把任意字符串当目录名用。 */
    #assertHookId(hookId: string): void {
        if (!HOOK_ID_PATTERN.test(hookId)) {
            throw new Error(`session-webhook: 非法的端点 id ${JSON.stringify(hookId)}`);
        }
    }

    #warn(message: string): void {
        this.#logger?.warn?.(`[session-webhook] ${message}`);
    }
}

/** 把任意抛出值压成一行可读文本。 */
function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** 从插件数据目录推出 raw 根目录。 */
export function rawDirectoryFor(baseDirectory: string): string {
    return join(baseDirectory, RAW_DIRNAME);
}
