/**
 * urlFile：把端点的完整 URL 落到本机文件，给外部脚本读。
 *
 * 布局（docs/DESIGN.md §4）：
 *
 *   $DSH_HOME/session-webhook/urls/<hookId>.url          ← default 入口（`cat` 惯用法）
 *   $DSH_HOME/session-webhook/urls/<hookId>.<name>.url   ← 其余入口
 *
 * 目录 0700、文件 0600、内容是一行完整 URL（末尾带换行，`cat`/`$(cat …)` 都方便）。
 * 这些文件是**消费方接口**，不是秘密的唯一副本：令牌本身在 hooks.json 里，
 * 文件只是「怎么到达」的展开，因此重写可以随时全量覆盖。
 *
 * 三条自愈规则：
 *   1. 插件 apply 时按当前入口集合全量重写（配置改了，重启即对齐）；
 *   2. 单个端点重写时删掉它已不存在的入口文件（入口被删/改名）； 
 *   3. revoke 删除该端点的全部文件（UI 撤销与工具撤销走同一处）。
 */
import { chmod, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DIRECT_BASE_NAME, normalizeBaseName } from './bases.js';
import type { Logger } from './types.js';

/** urlFile 目录名（位于插件数据目录之下）。 */
export const URLS_DIRNAME = 'urls';

/** urlFile 后缀。 */
export const URL_FILE_SUFFIX = '.url';

/** 目录与文件权限（目录 0700、文件 0600）。 */
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

/** 端点 id 允许的字符：store 生成 `wh_<uuid>`，这里同时防路径穿越。 */
const HOOK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** 从插件数据目录推出 urlFile 目录。 */
export function urlsDirectoryFor(baseDirectory: string): string {
    return join(baseDirectory, URLS_DIRNAME);
}

/** 一个端点在 urlFile 层的输入：id 与令牌。 */
export interface UrlFileEndpoint {
    id: string;
    token: string;
}

/** 缺省目录/文件权限的日志面（与宿主 logger 的 warn 对齐）。 */
export interface UrlFilesOptions {
    /** urlFile 目录的绝对路径。 */
    directory: string;
    /** default 入口名；决定哪个文件用「短名」`<hookId>.url`。 */
    defaultBase: string;
    logger?: Logger | null;
}

/**
 * 一个目录下的 urlFile 管理器。
 *
 * 实例本身无状态（只记目录与 defaultBase），读取/重写都直接走文件系统，
 * 因此 `config/set` 之后换一个 defaultBase 只需要换实例。
 */
export class UrlFiles {
    readonly #directory: string;
    readonly #defaultBase: string;
    readonly #logger: Logger | null;

    constructor(options: UrlFilesOptions) {
        if (typeof options.directory !== 'string' || options.directory === '') {
            throw new TypeError('UrlFiles 需要目录路径');
        }
        this.#directory = options.directory;
        this.#defaultBase = normalizeBaseName(options.defaultBase);
        this.#logger = options.logger ?? null;
    }

    /** urlFile 目录的绝对路径。 */
    get directory(): string {
        return this.#directory;
    }

    /** default 入口名。 */
    get defaultBase(): string {
        return this.#defaultBase;
    }

    /**
     * 计算一个端点在某入口下的文件路径（纯函数，不碰磁盘）。
     * @param hookId 端点 id。
     * @param baseName 入口名。
     * @returns 绝对路径。
     */
    pathFor(hookId: string, baseName: string): string {
        return join(this.#directory, this.#fileName(hookId, baseName));
    }

    /**
     * 写入一个端点在全部入口下的 URL 文件，并删掉该端点已失效的入口文件。
     * 单个入口写失败只告警不抛错（文件是消费方便利层，不该让建端点失败）。
     * @param hookId 端点 id。
     * @param urls 入口名 → 完整 URL。
     * @returns 写成功的 入口名 → 路径。
     */
    async write(hookId: string, urls: Record<string, string>): Promise<Record<string, string>> {
        this.#assertHookId(hookId);
        await this.#ensureDirectory();
        const written: Record<string, string> = {};
        for (const [baseName, url] of Object.entries(urls)) {
            const name = normalizeBaseName(baseName);
            const path = this.pathFor(hookId, name);
            try {
                await this.#writeFile(path, url);
                written[name] = path;
            } catch (error) {
                this.#warn(`无法写入 urlFile ${path}：${describeError(error)}`);
            }
        }
        await this.#removeStale(hookId, new Set(Object.values(written)));
        return written;
    }

    /**
     * 删除一个端点的全部 urlFile（revoke 路径）。
     * @param hookId 端点 id。
     * @returns 实际删除的路径。
     */
    async remove(hookId: string): Promise<string[]> {
        this.#assertHookId(hookId);
        let names: string[];
        try {
            names = await readdir(this.#directory);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }
        const removed: string[] = [];
        for (const name of names) {
            const parsed = this.#parseFileName(name);
            if (parsed === undefined || parsed.hookId !== hookId) continue;
            const path = join(this.#directory, name);
            try {
                await unlink(path);
                removed.push(path);
            } catch (error) {
                this.#warn(`无法删除 urlFile ${path}：${describeError(error)}`);
            }
        }
        return removed;
    }

    /**
     * 只返回**真实存在**的入口文件路径（列表用；不制造「应该有」的假路径）。
     * @param hookId 端点 id。
     * @param baseNames 期望的入口名集合。
     * @returns 存在的 入口名 → 路径。
     */
    async existing(hookId: string, baseNames: readonly string[]): Promise<Record<string, string>> {
        this.#assertHookId(hookId);
        const found: Record<string, string> = {};
        for (const baseName of baseNames) {
            const name = normalizeBaseName(baseName);
            const path = this.pathFor(hookId, name);
            try {
                await readFile(path);
                found[name] = path;
            } catch {
                // 不存在（或不可读）：列表里就不出现，避免给出死路径。
            }
        }
        return found;
    }

    /**
     * 按当前入口集合全量重写所有端点的 urlFile（apply 时调用，自愈）。
     *
     * 除逐个重写外还会扫一遍目录：删掉已不存在端点的文件、以及端点已不再
     * 配置的入口文件——这样「配置删了一个入口再重启」不会留下指向旧域名
     * 的文件给外部脚本继续读。
     *
     * @param endpoints 当前全部端点。
     * @param compose 由令牌算出「入口名 → 完整 URL」；direct origin 取不到时应抛错。
     * @returns 端点 id → (入口名 → 路径)。
     */
    async rewriteAll(
        endpoints: readonly UrlFileEndpoint[],
        compose: (token: string) => Record<string, string>,
    ): Promise<Record<string, Record<string, string>>> {
        await this.#ensureDirectory();
        const expected = new Map<string, Set<string>>();
        const result: Record<string, Record<string, string>> = {};
        for (const endpoint of endpoints) {
            this.#assertHookId(endpoint.id);
            const urls = compose(endpoint.token);
            const written: Record<string, string> = {};
            for (const [baseName, url] of Object.entries(urls)) {
                const name = normalizeBaseName(baseName);
                const path = this.pathFor(endpoint.id, name);
                await this.#writeFile(path, url);
                written[name] = path;
            }
            expected.set(endpoint.id, new Set(Object.values(written)));
            result[endpoint.id] = written;
        }
        await this.#sweep(expected);
        return result;
    }

    /** 文件名：default 入口用短名，其余入口带后缀。 */
    #fileName(hookId: string, baseName: string): string {
        if (baseName === this.#defaultBase) return `${hookId}${URL_FILE_SUFFIX}`;
        return `${hookId}.${baseName}${URL_FILE_SUFFIX}`;
    }

    /** 解析目录里的一个文件名；不是本模块生成的文件返回 undefined（不碰）。 */
    #parseFileName(name: string): { hookId: string; baseName: string } | undefined {
        if (!name.endsWith(URL_FILE_SUFFIX)) return undefined;
        const stem = name.slice(0, -URL_FILE_SUFFIX.length);
        const parts = stem.split('.');
        if (parts.length === 1) {
            const [hookId] = parts;
            return HOOK_ID_PATTERN.test(hookId) ? { hookId, baseName: DIRECT_BASE_NAME } : undefined;
        }
        if (parts.length !== 2) return undefined;
        const [hookId, baseName] = parts;
        if (!HOOK_ID_PATTERN.test(hookId) || !/^[a-z][a-z0-9-]*$/.test(baseName)) return undefined;
        return { hookId, baseName };
    }

    /** 删掉某个端点不在 expected 里的旧文件。 */
    async #removeStale(hookId: string, keep: Set<string>): Promise<void> {
        let names: string[];
        try {
            names = await readdir(this.#directory);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
        }
        for (const name of names) {
            const parsed = this.#parseFileName(name);
            if (parsed === undefined || parsed.hookId !== hookId) continue;
            const path = join(this.#directory, name);
            if (keep.has(path)) continue;
            try {
                await unlink(path);
            } catch (error) {
                this.#warn(`无法清理 urlFile ${path}：${describeError(error)}`);
            }
        }
    }

    /** 全目录清理：删掉未知端点与已删入口的文件。 */
    async #sweep(expected: Map<string, Set<string>>): Promise<void> {
        let names: string[];
        try {
            names = await readdir(this.#directory);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
        }
        for (const name of names) {
            const parsed = this.#parseFileName(name);
            if (parsed === undefined) continue;
            const path = join(this.#directory, name);
            const keep = expected.get(parsed.hookId);
            if (keep !== undefined && keep.has(path)) continue;
            try {
                await unlink(path);
            } catch (error) {
                this.#warn(`无法清理 urlFile ${path}：${describeError(error)}`);
            }
        }
    }

    /** 建目录并确保 0700（mkdir 的 mode 只对新建生效，这里显式再 chmod）。 */
    async #ensureDirectory(): Promise<void> {
        await mkdir(this.#directory, { recursive: true, mode: DIRECTORY_MODE });
        await chmod(this.#directory, DIRECTORY_MODE);
    }

    /** 原子写一个 urlFile：临时文件 0600 → rename 覆盖。 */
    async #writeFile(path: string, url: string): Promise<void> {
        const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
        await writeFile(temporary, `${url}\n`, { mode: FILE_MODE });
        try {
            await chmod(temporary, FILE_MODE);
            await rename(temporary, path);
        } catch (error) {
            // 半成品临时文件不能留在目录里（消费方可能按 *.url 扫）。
            await unlink(temporary).catch(() => {});
            throw error;
        }
    }

    /** 校验端点 id 形态，阻止把任意字符串当文件名用。 */
    #assertHookId(hookId: string): void {
        if (!HOOK_ID_PATTERN.test(hookId)) {
            throw new Error(`session-webhook: 非法的端点 id ${JSON.stringify(hookId)}`);
        }
    }

    #warn(message: string): void {
        this.#logger?.warn?.(`[session-webhook] ${message}`);
    }
}

/** 把任意异常压成一行可读文本（日志用）。 */
function describeError(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
}
