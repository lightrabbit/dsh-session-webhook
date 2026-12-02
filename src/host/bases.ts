/**
 * 命名入口（publicBaseUrls）与设置持久化。
 *
 * 概念区分（见 docs/DESIGN.md §3）：**端点决定「谁收」，入口决定「怎么到达」**。
 * 同一个令牌可以有多条可达路径，例如内网直连 `http://dsh.internal.example:3080` 与反代
 * `https://dsh.corp.example/dsh`。入口是管理员配置，agent 不可指定。
 *
 * 本模块只做四件事，全部是纯逻辑或纯文件 I/O，不碰 cordis 服务：
 *   1. 校验：名称、URL、默认入口、限额（错误码供设置页与工具复用）；
 *   2. `BaseResolver`：把「显式入口 + 隐式 direct」解析成完整的入口集合与 URL；
 *   3. `RuntimeConfig`：插件激活时的生效快照，`config/set` 成功后可原地替换；
 *   4. `SettingsStore`：`$DSH_HOME/session-webhook/settings.json` 的原子读写。
 *
 * direct 入口的 origin 必须**用时现取**：`webServer.getOrigin()` 在监听端口绑定前
 * 会抛错，原实现把它 catch 成空串缓存，会静默产出相对路径 URL——这正是本模块
 * 要修掉的隐患。取不到时明确抛错，绝不回落。
 */
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fail } from './errors.js';
import type { Logger } from './types.js';

/** 隐式入口名：恒存在，默认取 `webServer.getOrigin()`。 */
export const DIRECT_BASE_NAME = 'direct';

/** 入口名称规则：小写字母开头，只含小写字母、数字与连字符。 */
export const BASE_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/** 入口名称长度上限（同时约束 urlFile 文件名长度）。 */
export const BASE_NAME_MAX = 48;

/** 一次配置里允许的显式入口数量上限（含 direct 覆盖）。 */
export const BASE_COUNT_MAX = 20;

/** 可被设置页修改的三个限额字段。 */
export type LimitField = 'maxBodyBytes' | 'maxTextBytes' | 'ratePerMinute';

/** 三个限额的生效值。 */
export interface Limits {
    maxBodyBytes: number;
    maxTextBytes: number;
    ratePerMinute: number;
}

/** 限额取值范围；设置页按同一组数字做本地预检，避免「界面放过、Host 才拒」。 */
export const LIMIT_BOUNDS: Readonly<Record<LimitField, Readonly<{ min: number; max: number }>>> = Object.freeze({
    maxBodyBytes: Object.freeze({ min: 1024, max: 64 * 1024 * 1024 }),
    maxTextBytes: Object.freeze({ min: 1, max: 1024 * 1024 }),
    ratePerMinute: Object.freeze({ min: 1, max: 6000 }),
});

/** 三个限额的默认值（与 index.ts 的 Config 默认值保持一致）。 */
export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
    maxBodyBytes: 1024 * 1024,
    maxTextBytes: 64 * 1024,
    ratePerMinute: 60,
});

/** 一层配置（YAML 配置层或 settings.json 覆盖层）的视图：**缺字段就省略**，不写 null。 */
export interface ConfigLayerView {
    /** 该层显式配置的入口映射（不含隐式 direct）。 */
    publicBaseUrls?: Record<string, string>;
    /** 该层显式配置的默认入口名。 */
    defaultBase?: string;
    /** 该层配置的限额（YAML 层由 schema 默认补齐后通常是三项齐全）。 */
    limits?: Limits;
}

/** 真正生效的值（各层已合并）。 */
export interface EffectiveConfigView {
    /** 全部生效入口，**含隐式 direct**（direct 未显式配置时为现取 origin）。 */
    publicBaseUrls: Record<string, string>;
    /** 生效的默认入口名；永不返回空串（未配置 = `direct`）。 */
    defaultBase: string;
    /** 生效的限额。 */
    limits: Limits;
}

/**
 * 设置页 `config/get` / `config/set` 的返回结构（三层视图）。
 *
 * 三层的用途是审计：设置页要能显示「YAML/配置层设了 X，但被界面覆盖成 Y」。
 * `directOrigin` 取不到时**不抛错**：给 `null` 并附 `directError`，让界面显示原因，
 * 而不是静默成空串（原型那个坑）。
 */
export interface ConfigView {
    /** 配置层（插件 Config / profile patch / bundle patch 解析后的值）。 */
    yaml: ConfigLayerView;
    /** 界面写入层的原值；没有 settings.json 时是 `{}`。 */
    settings: ConfigLayerView;
    /** 真正生效的值。 */
    effective: EffectiveConfigView;
    /** `webServer.getOrigin()` 现值；取不到为 null。 */
    directOrigin: string | null;
    /** `directOrigin` 为 null 时的原因（中文）。 */
    directError?: string;
    /** 投递路由前缀（如 `/api/session-webhook`）。 */
    basePath: string;
}

/** 入口相关的配置层（来自插件 Config 的 YAML 值）。 */
export interface BaseConfig {
    publicBaseUrls?: unknown;
    defaultBase?: unknown;
}

/** 校验通过后的入口层。 */
export interface BaseConfigParts {
    /** 显式入口映射（键名已校验，值已去尾斜杠；不含隐式 direct）。 */
    explicit: Record<string, string>;
    /** 默认入口名；恒为 `direct` 或 `explicit` 的键。 */
    defaultBase: string;
}

/** 把任意输入规范成一个入口名称，或抛出中文校验错误。 */
export function normalizeBaseName(value: unknown): string {
    if (typeof value !== 'string') {
        throw fail(400, 'invalid-name', '入口名称必须是字符串');
    }
    const name = value.trim();
    if (name === '') throw fail(400, 'invalid-name', '入口名称不能为空');
    if (name.length > BASE_NAME_MAX) {
        throw fail(400, 'invalid-name', `入口名称最多 ${BASE_NAME_MAX} 个字符`);
    }
    if (!BASE_NAME_PATTERN.test(name)) {
        throw fail(400, 'invalid-name',
            `入口名称必须以小写字母开头，且只含小写字母、数字与连字符（实际：${JSON.stringify(value)}）`);
    }
    return name;
}

/** 把任意输入规范成一个入口 URL，或抛出中文校验错误。 */
export function normalizeBaseUrl(value: unknown): string {
    if (typeof value !== 'string') {
        throw fail(400, 'invalid-url', '入口 URL 必须是字符串');
    }
    const text = value.trim();
    if (text === '') throw fail(400, 'invalid-url', '入口 URL 不能为空');
    let parsed: URL;
    try {
        parsed = new URL(text);
    } catch {
        throw fail(400, 'invalid-url', `入口 URL 不是合法的绝对地址（实际：${JSON.stringify(value)}）`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw fail(400, 'invalid-url', `入口 URL 必须以 http:// 或 https:// 开头（实际：${JSON.stringify(value)}）`);
    }
    // 入口是「基地址」：查询串与片段无法与后面的固定路径拼接，必须显式拒绝。
    if (parsed.search !== '' || parsed.hash !== '') {
        throw fail(400, 'invalid-url', '入口 URL 不能带查询参数或片段（? 与 #）');
    }
    // 统一去掉尾斜杠：拼接时由调用方补上唯一的 `/`。
    const trimmed = text.replace(/\/+$/, '');
    return trimmed === '' ? text : trimmed;
}

/** 校验「名称 → URL」的入口映射；`undefined`/`null` 视为未配置。 */
export function normalizePublicBaseUrls(value: unknown): Record<string, string> {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw fail(400, 'bad-request', 'publicBaseUrls 必须是「入口名称 → URL」的对象');
    }
    const entries = Object.entries(value);
    if (entries.length > BASE_COUNT_MAX) {
        throw fail(400, 'bad-request', `最多配置 ${BASE_COUNT_MAX} 个显式入口`);
    }
    const urls: Record<string, string> = {};
    for (const [rawName, rawUrl] of entries) {
        const name = normalizeBaseName(rawName);
        urls[name] = normalizeBaseUrl(rawUrl);
    }
    return urls;
}

/**
 * 校验默认入口：必须存在于入口映射里（`direct` 恒存在），否则报错。
 * @param value 配置值；空值表示未配置，回落到 `direct`。
 * @param urls 有效的显式入口映射。
 * @returns 有效的默认入口名。
 */
export function normalizeDefaultBase(value: unknown, urls: Record<string, string>): string {
    if (value === undefined || value === null || value === '') return DIRECT_BASE_NAME;
    const name = normalizeBaseName(value);
    const available = [DIRECT_BASE_NAME, ...Object.keys(urls).filter((key) => key !== DIRECT_BASE_NAME)];
    if (name !== DIRECT_BASE_NAME && !Object.hasOwn(urls, name)) {
        throw fail(400, 'unknown-base',
            `默认入口「${name}」不在入口表中（可用：${available.join('、')}）`,
            { defaultBase: name, available });
    }
    return name;
}

/**
 * 读取限额：字段缺省时沿用 `fallback`，并逐项校验范围与跨字段关系。
 * @param value 配置值；必须是普通对象（`undefined` 表示整段沿用 fallback）。
 * @param fallback 缺省字段的回退值；不传时要求三个字段齐全（设置文件的语义）。
 * @returns 生效限额。
 */
export function normalizeLimits(value: unknown, fallback?: Limits): Limits {
    if (value === undefined && fallback !== undefined) return { ...fallback };
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw fail(400, 'bad-request', 'limits 必须是对象');
    }
    const source = value as Record<string, unknown>;
    const result: Limits = {
        maxBodyBytes: fallback?.maxBodyBytes ?? Number.NaN,
        maxTextBytes: fallback?.maxTextBytes ?? Number.NaN,
        ratePerMinute: fallback?.ratePerMinute ?? Number.NaN,
    };
    for (const field of Object.keys(LIMIT_BOUNDS) as LimitField[]) {
        if (!Object.hasOwn(source, field)) {
            if (Number.isNaN(result[field])) {
                throw fail(400, 'invalid-limit', `limits 缺少字段 ${field}`);
            }
            continue;
        }
        result[field] = normalizeLimitValue(field, source[field]);
    }
    if (result.maxTextBytes > result.maxBodyBytes) {
        throw fail(400, 'invalid-limit',
            `maxTextBytes（${result.maxTextBytes}）不能大于 maxBodyBytes（${result.maxBodyBytes}）`,
            { field: 'maxTextBytes', maxBodyBytes: result.maxBodyBytes });
    }
    return result;
}

/** 校验单个限额字段的整数性与范围。 */
function normalizeLimitValue(field: LimitField, value: unknown): number {
    const bounds = LIMIT_BOUNDS[field];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < bounds.min || value > bounds.max) {
        throw fail(400, 'invalid-limit',
            `${field} 必须是 ${bounds.min} 到 ${bounds.max} 之间的整数（实际：${JSON.stringify(value)}）`,
            { field, min: bounds.min, max: bounds.max });
    }
    return value;
}

/**
 * 校验插件 Config 里的入口字段（YAML 层，启动时调用，失败即终止激活）。
 * @param config 解析后的插件配置。
 * @returns 显式入口映射与默认入口名。
 */
export function resolveBaseConfig(config: BaseConfig): BaseConfigParts {
    const explicit = normalizePublicBaseUrls(config.publicBaseUrls);
    const defaultBase = normalizeDefaultBase(config.defaultBase, explicit);
    return { explicit, defaultBase };
}

/** 一个生效入口的完整 base URL。 */
export function composeHookUrl(base: string, basePath: string, token: string): string {
    return `${base}${basePath}/hooks/${token}`;
}

/**
 * 入口解析器：显式入口（配置）+ 隐式 direct（现取 origin）。
 *
 * 不可变对象；`config/set` 保存成功后由 `RuntimeConfig` 换一个新实例，
 * 因此每次取 URL 都读到最新配置，不需要重启插件。
 */
export class BaseResolver {
    readonly #explicit: Record<string, string>;
    readonly #defaultBase: string;
    readonly #directOrigin: () => string;

    /**
     * @param explicit 显式入口映射（已校验）。
     * @param defaultBase 默认入口名（已校验存在于集合中）。
     * @param directOrigin 现取 direct origin 的函数；取不到时应抛错。
     */
    constructor(explicit: Record<string, string>, defaultBase: string, directOrigin: () => string) {
        this.#explicit = { ...explicit };
        this.#defaultBase = normalizeDefaultBase(defaultBase, this.#explicit);
        this.#directOrigin = directOrigin;
    }

    /** 有效的显式入口映射（副本，不含隐式 direct）。 */
    get explicit(): Record<string, string> {
        return { ...this.#explicit };
    }

    /** 默认入口名。 */
    get defaultBase(): string {
        return this.#defaultBase;
    }

    /**
     * 全部入口名：`direct` 恒在首位，其余按名称排序（保证 urlFile 输出稳定）。
     * @returns 入口名数组。
     */
    names(): string[] {
        const named = Object.keys(this.#explicit).filter((key) => key !== DIRECT_BASE_NAME).sort();
        return [DIRECT_BASE_NAME, ...named];
    }

    /**
     * 现取全部入口的 base URL。
     *
     * `direct` 恒存在：配置里没显式给 `direct` 时才去现取 origin（显式值覆盖默认值），
     * 所以纯反代部署即使 `getOrigin()` 不可用也能照常拼非 direct 入口的 URL。
     * @returns 入口名 → base URL。
     * @throws 当 direct 需要现取而 origin 取不到时（fail-loud，不回落空串）。
     */
    bases(): Record<string, string> {
        const result: Record<string, string> = { ...this.#explicit };
        if (!Object.hasOwn(result, DIRECT_BASE_NAME)) result[DIRECT_BASE_NAME] = this.directOrigin();
        return result;
    }

    /**
     * 现取 direct origin。
     * @returns 例如 `http://127.0.0.1:3080`。
     * @throws `direct-origin-unavailable`：`webServer.getOrigin()` 抛错（监听未绑定等
     *   宿主状态问题）或返回值不是合法 http(s) URL。绝不回落空串——那会产出相对路径 URL。
     */
    directOrigin(): string {
        let raw: string;
        try {
            raw = this.#directOrigin();
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw fail(503, 'direct-origin-unavailable',
                `取不到本机直连 origin（webServer.getOrigin 抛错：${reason}），无法生成完整 URL；`
                + '请在 publicBaseUrls 里显式配置 direct 入口。');
        }
        try {
            return normalizeBaseUrl(raw);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw fail(503, 'direct-origin-unavailable',
                `webServer.getOrigin() 返回的不是合法 http(s) URL（${reason}），无法生成完整 URL。`);
        }
    }

    /**
     * 一个令牌在全部入口下的完整 URL。
     * @param basePath 投递路由前缀。
     * @param token 端点令牌。
     * @returns 入口名 → 完整 URL。
     */
    urlsFor(basePath: string, token: string): Record<string, string> {
        const result: Record<string, string> = {};
        for (const [name, base] of Object.entries(this.bases())) {
            result[name] = composeHookUrl(base, basePath, token);
        }
        return result;
    }

    /**
     * 默认入口下的完整 URL。
     * @param basePath 投递路由前缀。
     * @param token 端点令牌。
     * @returns 完整 URL。
     * @throws 当默认入口缺失（理论上不可能，构造时已校验）时，宁可报错也不拼相对路径。
     */
    urlFor(basePath: string, token: string): string {
        const base = this.bases()[this.#defaultBase];
        if (base === undefined) {
            throw fail(500, 'unknown-base', `默认入口「${this.#defaultBase}」不在入口表中`);
        }
        return composeHookUrl(base, basePath, token);
    }
}

/** `RuntimeConfig` 的构造入参：三层输入各自独立，谁赢由本类统一算。 */
export interface RuntimeConfigOptions {
    basePath: string;
    /** 配置层（插件 Config / profile patch / bundle patch 解析后的值）。 */
    yaml: ConfigLayerView;
    /** 界面写入层（settings.json）；没有覆盖时传 `{}`。 */
    settings?: ConfigLayerView;
    /** 现取 direct origin；必须是「每次调用都重新取」的函数，不能缓存空串。 */
    directOrigin: () => string;
}

/** 一次解析出来的生效值。 */
interface ResolvedRuntime {
    bases: BaseResolver;
    limits: Limits;
}

/**
 * 插件激活时的生效配置快照。
 *
 * 优先级（Lead 定稿，唯一实现在本类，不要散落到调用点）：
 *
 *     生效值 = settings.json（键存在时） > YAML 配置层 > 隐式默认
 *
 * 隐式默认 = `direct` 入口取 `webServer.getOrigin()`、限额取 `DEFAULT_LIMITS`。
 *
 * 存在的理由：`config/set` 保存后要在**同一个进程里**立刻生效（URL 文件重写、
 * 投递限额重建），而不是等一次插件重载。设置页保存后调用 `replaceSettings()`，
 * 所有读 URL / 读限额的代码路径都通过本对象取值。
 */
export class RuntimeConfig {
    readonly #basePath: string;
    readonly #yaml: ConfigLayerView;
    readonly #directOrigin: () => string;
    #settings: ConfigLayerView;
    #bases: BaseResolver;
    #limits: Limits;

    constructor(options: RuntimeConfigOptions) {
        this.#basePath = options.basePath;
        this.#yaml = { ...options.yaml };
        this.#settings = { ...(options.settings ?? {}) };
        this.#directOrigin = options.directOrigin;
        const resolved = this.#resolve();
        this.#bases = resolved.bases;
        this.#limits = resolved.limits;
    }

    /** 投递路由前缀。 */
    get basePath(): string {
        return this.#basePath;
    }

    /** 当前入口解析器。 */
    get bases(): BaseResolver {
        return this.#bases;
    }

    /** 当前生效限额（副本）。 */
    get limits(): Limits {
        return { ...this.#limits };
    }

    /** 当前生效的显式入口映射（不含隐式 direct；`config/set` 的局部更新基线）。 */
    get explicitBases(): Record<string, string> {
        return this.#bases.explicit;
    }

    /** 当前生效的默认入口名。 */
    get effectiveDefaultBase(): string {
        return this.#bases.defaultBase;
    }

    /** 当前生效的界面覆盖层（副本；`config/reset` 的删除基线）。 */
    get settingsLayer(): ConfigLayerView {
        return copyLayer(this.#settings);
    }

    /**
     * 只校验一个候选界面层，不改生效值（`config/reset` 在落盘前用）。
     *
     * 删除覆盖键可能让 `defaultBase` 指向一个只存在于被删层里的入口，所以必须
     * **先校验再落盘**：失败时 settings.json 与生效值都保持原样。
     * @param settings 候选界面层。
     * @throws `unknown-base` / `invalid-limit` 等校验失败。
     */
    validateSettings(settings: ConfigLayerView): void {
        this.#resolveWith(settings);
    }

    /**
     * 用一次校验通过的界面层替换生效值（`config/set` / `config/reset` 持久化成功后调用）。
     * @param settings 新的界面层。
     */
    replaceSettings(settings: ConfigLayerView): void {
        const resolved = this.#resolveWith(settings);
        this.#settings = { ...settings };
        this.#bases = resolved.bases;
        this.#limits = resolved.limits;
    }

    /**
     * 设置页读取用的三层视图（`config/get` 与 `config/set` 共用）。
     *
     * 与前文的 fail-loud 不矛盾：**取 URL 的路径**（create/reveal/urlFile）取不到 origin
     * 会明确抛 `direct-origin-unavailable`；而**查看配置**要能显示这种状态，所以这里
     * 捕获它并回 `directOrigin: null` + `directError`，绝不静默成空串。
     * @returns 三层视图。
     */
    describe(): ConfigView {
        const effective: EffectiveConfigView = {
            publicBaseUrls: {},
            defaultBase: this.#bases.defaultBase,
            limits: this.limits,
        };
        let directOrigin: string | null = null;
        let directError: string | undefined;
        try {
            directOrigin = this.#bases.directOrigin();
            effective.publicBaseUrls = this.#bases.bases();
        } catch (error) {
            directError = error instanceof Error ? error.message : String(error);
            // 取不到 origin 时仍把已知的显式入口回给界面（显式 direct 也在其中）。
            effective.publicBaseUrls = this.#bases.explicit;
        }
        return {
            yaml: copyLayer(this.#yaml),
            settings: copyLayer(this.#settings),
            effective,
            directOrigin,
            ...(directError === undefined ? {} : { directError }),
            basePath: this.#basePath,
        };
    }

    /** 按当前生效的界面层算出生效入口与限额。 */
    #resolve(): ResolvedRuntime {
        return this.#resolveWith(this.#settings);
    }

    /**
     * 按一个候选界面层算出生效入口与限额（优先级唯一实现）。
     * @param settings 候选界面层。
     */
    #resolveWith(settings: ConfigLayerView): ResolvedRuntime {
        const explicit = settings.publicBaseUrls
            ?? this.#yaml.publicBaseUrls
            ?? {};
        const defaultBase = normalizeDefaultBase(
            settings.defaultBase ?? this.#yaml.defaultBase,
            explicit,
        );
        const limits = normalizeLimits({
            ...DEFAULT_LIMITS,
            ...this.#yaml.limits,
            ...settings.limits,
        });
        return { bases: new BaseResolver(explicit, defaultBase, this.#directOrigin), limits };
    }
}

/** 复制一层视图（避免调用方改到内部状态）。 */
function copyLayer(layer: ConfigLayerView): ConfigLayerView {
    return {
        ...(layer.publicBaseUrls === undefined ? {} : { publicBaseUrls: { ...layer.publicBaseUrls } }),
        ...(layer.defaultBase === undefined ? {} : { defaultBase: layer.defaultBase }),
        ...(layer.limits === undefined ? {} : { limits: { ...layer.limits } }),
    };
}

/** 设置文件版本号；形状不匹配即视为损坏并报错，不静默重置。 */
export const SETTINGS_VERSION = 1;

/** `SettingsStore` 的构造入参。 */
export interface SettingsStoreOptions {
    file: string;
    logger?: Logger | null;
}

/**
 * 设置页写入的持久化层：`$DSH_HOME/session-webhook/settings.json`。
 *
 * 为什么自存文件而不是 `ctx.configEditor.edit`：后者写的是 profile patch YAML，
 * 且入口的普通字段一变，Loader 会**重挂载插件**（volatile-only 才就地更新）。
 * 重挂载发生在 RPC 返回之前，等于让「保存」这个调用拆掉自己正在用的管理路由；
 * 生效时机也不由我们控制。自存文件让「保存 → 立即生效」成为确定事实，
 * 重启后 `apply` 再读一次即可恢复。
 *
 * 语义：设置文件是 GUI 的全量覆盖层（`publicBaseUrls` 整表替换、`defaultBase`
 * 覆盖、`limits` 逐字段覆盖）；文件不存在表示没有 GUI 覆盖，全部沿用 YAML。
 */
export class SettingsStore {
    readonly #file: string;
    readonly #logger: Logger | null;
    #writes: Promise<void> = Promise.resolve();

    constructor(options: SettingsStoreOptions) {
        if (typeof options.file !== 'string' || options.file === '') {
            throw new TypeError('SettingsStore 需要文件路径');
        }
        this.#file = options.file;
        this.#logger = options.logger ?? null;
    }

    /** 设置文件的绝对路径（供 README/运维与测试断言）。 */
    get file(): string {
        return this.#file;
    }

    /**
     * 读取并校验设置文件；不存在返回 `undefined`（表示没有界面覆盖）。
     *
     * 按**键**独立校验：文件里只有哪些键，就覆盖哪些键（`config/get` 的 settings 层
     * 也用同一形状）。跨字段关系（defaultBase 是否存在于入口表）留给 `RuntimeConfig`
     * 合并后统一校验，这样「YAML 提供入口表、settings 只覆盖 defaultBase」也能成立。
     * @returns 校验过的覆盖层，或 undefined。
     */
    async load(): Promise<ConfigLayerView | undefined> {
        let text: string;
        try {
            text = await readFile(this.#file, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
            throw error;
        }
        let document: unknown;
        try {
            document = JSON.parse(text);
        } catch {
            throw new Error(`session-webhook: ${this.#file} 不是合法 JSON`);
        }
        if (document === null || typeof document !== 'object' || Array.isArray(document)) {
            throw new Error(`session-webhook: ${this.#file} 的形状不受支持`);
        }
        const record = document as Record<string, unknown>;
        if (record.version !== SETTINGS_VERSION) {
            throw new Error(`session-webhook: ${this.#file} 的版本不受支持（期望 ${SETTINGS_VERSION}）`);
        }
        const layer: ConfigLayerView = {};
        if (record.publicBaseUrls !== undefined) layer.publicBaseUrls = normalizePublicBaseUrls(record.publicBaseUrls);
        if (record.defaultBase !== undefined) layer.defaultBase = normalizeBaseName(record.defaultBase);
        if (record.limits !== undefined) layer.limits = normalizeLimits(record.limits);
        return layer;
    }

    /**
     * 原子写入设置文件（目录 0700、文件 0600），写链串行化避免并发半写。
     *
     * 写的是**覆盖层**：`publicBaseUrls` / `defaultBase` / `limits` 三个键各自独立，
     * 哪个键存在就覆盖哪个键（`config/reset` 删掉某个键后自然回落到 YAML 层）。
     * @param layer 待持久化的覆盖层。
     */
    async save(layer: ConfigLayerView): Promise<void> {
        const snapshot = JSON.stringify({
            version: SETTINGS_VERSION,
            ...copyLayer(layer),
        }, null, 2);
        await this.#enqueue(async () => {
            const directory = dirname(this.#file);
            await mkdir(directory, { recursive: true, mode: 0o700 });
            const temporary = `${this.#file}.${process.pid}.${randomUUID()}.tmp`;
            await writeFile(temporary, `${snapshot}\n`, { mode: 0o600 });
            await chmod(temporary, 0o600);
            await rename(temporary, this.#file);
        });
    }

    /**
     * 删除设置文件（`config/reset` 把覆盖层清空时用）。
     *
     * 语义上等价于「没有任何界面覆盖」；文件不存在时静默成功（幂等）。
     */
    async clear(): Promise<void> {
        await this.#enqueue(async () => {
            try {
                await unlink(this.#file);
            } catch (error) {
                if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
        });
    }

    /** 把一次文件操作串到写链上，失败只记日志但仍让后续操作继续。 */
    async #enqueue(operation: () => Promise<void>): Promise<void> {
        const run = this.#writes.then(operation);
        this.#writes = run.catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            this.#logger?.warn?.(`[session-webhook] 设置文件写入失败：${message}`);
        });
        await run;
    }
}
