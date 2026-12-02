/**
 * 插件设置页：命名入口（publicBaseUrls / defaultBase）与限额的纯 GUI 编辑。
 *
 * 宿主 Settings 是一张整页（`settings.section` 列表席位），本页注册进去后
 * 自带导航项与页面标题；页面内部按宿主 Settings 页的卡片/字段布局绘制
 * （样式在 `styles.ts` 的 `.si-page*` / `.si-card` / `.si-field*` 里）。
 *
 * 数据只走管理 RPC：
 *   • `config/get` → 三层视图（YAML 原值 / 界面覆盖值 / 生效值）
 *   • `config/set` → 保存界面覆盖层，成功后重新拉一次 `config/get`
 * 不拼 HTTP、不读文件、不碰 YAML。
 *
 * 为什么显示三层：入口可以写在插件 YAML 里，也可以在界面上覆盖；只显示
 * 「生效值」会让人看不出这一项从哪来、被谁覆盖。每行下面的小字就是这层信息。
 */
import * as React from 'react';
import type { RpcClient, Translate } from './rpc.js';
import { RpcError, asRecord, messageOf } from './rpc.js';


/** 恒存在的入口名：未显式配置时指向本机监听地址。 */
export const DIRECT_BASE = 'direct';

/** 入口名规则：小写字母开头，只含小写字母、数字、连字符。 */
const NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/** 默认接入前缀；仅仅用于配置读不到时给页面一个合理占位。 */
export const DEFAULT_BASE_PATH = '/api/session-webhook';

/** Host 配置里三个限额的缺省值（与 `src/host/index.ts` 的 Config 默认值一致）。 */
export const DEFAULT_LIMITS: Limits = {
    maxBodyBytes: 1024 * 1024,
    maxTextBytes: 64 * 1024,
    ratePerMinute: 60,
};

/** 三个限额字段名，用于循环校验与渲染。 */
export const LIMIT_FIELDS = ['maxBodyBytes', 'maxTextBytes', 'ratePerMinute'] as const;

/** 一个限额字段名。 */
export type LimitField = (typeof LIMIT_FIELDS)[number];

/**
 * 限额的本地预检范围：与 Host 的 `LIMIT_BOUNDS`（`src/host/bases.ts`）逐字对齐，
 * 避免「界面放过、Host 才拒」。改这里必须同时改 Host，反之亦然。
 */
export const LIMIT_BOUNDS: Record<LimitField, { min: number; max: number }> = {
    maxBodyBytes: { min: 1024, max: 64 * 1024 * 1024 },
    maxTextBytes: { min: 1, max: 1024 * 1024 },
    ratePerMinute: { min: 1, max: 6000 },
};

/** 入口名长度上限（与 Host 的 `BASE_NAME_MAX` 一致）。 */
export const BASE_NAME_MAX = 48;

/** 显式入口数量上限（与 Host 的 `BASE_COUNT_MAX` 一致，含 direct 覆盖）。 */
export const BASE_COUNT_MAX = 20;

/** 限额三件套。 */
export interface Limits {
    maxBodyBytes: number;
    maxTextBytes: number;
    ratePerMinute: number;
}

/** 一层配置（YAML 或界面覆盖）：缺字段表示这一层没有该值。 */
export interface ConfigLayer {
    publicBaseUrls?: Record<string, string>;
    defaultBase?: string;
    limits?: Partial<Limits>;
}

/** 真正生效的配置（不含三层信息）。 */
export interface EffectiveConfig {
    publicBaseUrls: Record<string, string>;
    defaultBase: string;
    limits: Limits;
}

/**
 * `config/get` 的返回视图：三层 + direct 的现取结果。
 *
 * 线上形状（Host 契约）：
 * `{yaml, settings, effective, directOrigin|null, directError?, basePath}`。
 * 旧扁平形状（没有 `effective` 字段）也兼容：整份返回当成生效值，并认为没有
 * 分层信息——这样界面不会因为 Host 回退而白屏。
 */
export interface ConfigSnapshot {
    /** YAML 里的原值。 */
    yaml: ConfigLayer;
    /** 界面保存的覆盖值（`{}` = 没有界面覆盖）。 */
    settings: ConfigLayer;
    /** 真正生效的值；`publicBaseUrls` 里含隐式 direct。 */
    effective: EffectiveConfig;
    /** 现取的监听地址；取不到时为 null，原因见 `directError`。 */
    directOrigin: string | null;
    /** `directOrigin` 为 null 时的原因。 */
    directError: string | null;
    /** 入站路由前缀。 */
    basePath: string;
}

/** 一行的来源：界面覆盖 / YAML / direct 隐式项。 */
export type RowOrigin = 'settings' | 'yaml' | 'implicit';

/** `config/set` 的入参：界面覆盖层的内容（`publicBaseUrls` 整表替换）。 */
export interface ConfigSetPayload {
    publicBaseUrls: Record<string, string>;
    defaultBase: string;
    limits: Limits;
}

/** `config/reset` 可以重置的配置层键（与 Host 的 settings.json 字段同名）。 */
export const CONFIG_LAYER_KEYS = ['publicBaseUrls', 'defaultBase', 'limits'] as const;

/** 一个可重置的配置层键。 */
export type ConfigResetKey = (typeof CONFIG_LAYER_KEYS)[number];

/** 编辑器里的一行入口。 */
export interface BaseRow {
    /** 行的稳定标识：`direct` 固定，其它行用入口名（YAML 行禁改名）。 */
    id: string;
    name: string;
    url: string;
    /** 这一行的生效值来自哪一层。 */
    origin: RowOrigin;
    /** 用户是否改过这一行；只有改过（或原本就是界面覆盖）才写进保存载荷。 */
    edited: boolean;
}

/** 设置页的编辑草稿（数字也先存字符串，允许中间态非法输入）。 */
export interface Draft {
    rows: BaseRow[];
    defaultBase: string;
    maxBodyBytes: string;
    maxTextBytes: string;
    ratePerMinute: string;
}

/** 保存/重置结果提示：warn 用于「配置已生效但 urlFile 写入失败」这种半成功。 */
export interface SettingsNotice {
    kind: 'saved' | 'warn' | 'error';
    text: string;
}

/** 面板状态。 */
export type PanelStatus = 'loading' | 'ready' | 'failed';

/** 数字兜底：只接受有限数字。 */
function numberOr(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 读一层入口映射；缺字段/形状不对就当没有这层。 */
function readUrlLayer(value: unknown): Record<string, string> | undefined {
    const record = asRecord(value);
    if (record === null) return undefined;
    const urls: Record<string, string> = {};
    for (const [name, url] of Object.entries(record)) {
        if (typeof url === 'string') urls[name] = url;
    }
    return urls;
}

/** 读一层限额；只保留有数字的字段。 */
function readLimitLayer(value: unknown): Partial<Limits> | undefined {
    const record = asRecord(value);
    if (record === null) return undefined;
    const limits: Partial<Limits> = {};
    for (const field of LIMIT_FIELDS) {
        const raw = record[field];
        if (typeof raw === 'number' && Number.isFinite(raw)) limits[field] = raw;
    }
    return limits;
}

/** 读一层配置；整层不存在时返回空对象。 */
function readLayer(value: unknown): ConfigLayer {
    const record = asRecord(value);
    if (record === null) return {};
    const layer: ConfigLayer = {};
    const publicBaseUrls = readUrlLayer(record.publicBaseUrls);
    if (publicBaseUrls !== undefined) layer.publicBaseUrls = publicBaseUrls;
    if (typeof record.defaultBase === 'string' && record.defaultBase !== '') layer.defaultBase = record.defaultBase;
    const limits = readLimitLayer(record.limits);
    if (limits !== undefined && Object.keys(limits).length > 0) layer.limits = limits;
    return layer;
}

/** 把生效值层收窄成 `EffectiveConfig`。 */
function readEffective(value: unknown): EffectiveConfig {
    const record = asRecord(value) ?? {};
    const publicBaseUrls: Record<string, string> = {};
    const rawUrls = asRecord(record.publicBaseUrls);
    if (rawUrls !== null) {
        for (const [name, url] of Object.entries(rawUrls)) {
            if (typeof url === 'string') publicBaseUrls[name] = url;
        }
    }
    const rawLimits = asRecord(record.limits) ?? {};
    return {
        publicBaseUrls,
        defaultBase: typeof record.defaultBase === 'string' && record.defaultBase !== ''
            ? record.defaultBase
            : DIRECT_BASE,
        limits: {
            maxBodyBytes: numberOr(rawLimits.maxBodyBytes, DEFAULT_LIMITS.maxBodyBytes),
            maxTextBytes: numberOr(rawLimits.maxTextBytes, DEFAULT_LIMITS.maxTextBytes),
            ratePerMinute: numberOr(rawLimits.ratePerMinute, DEFAULT_LIMITS.ratePerMinute),
        },
    };
}

/**
 * 把线上任意值收窄成三层配置视图。
 *
 * @param value `config/get` / `config/set` 的返回。
 * @returns 统一的 `ConfigSnapshot`；字段缺失时用安全缺省值。
 */
export function readConfig(value: unknown): ConfigSnapshot {
    const record = asRecord(value) ?? {};
    const basePath = typeof record.basePath === 'string' && record.basePath !== ''
        ? record.basePath
        : DEFAULT_BASE_PATH;
    const directOrigin = typeof record.directOrigin === 'string' && record.directOrigin !== ''
        ? record.directOrigin
        : null;
    const directError = typeof record.directError === 'string' && record.directError !== ''
        ? record.directError
        : null;
    const layered = asRecord(record.effective) !== null;
    if (layered) {
        return {
            yaml: readLayer(record.yaml),
            settings: readLayer(record.settings),
            effective: readEffective(record.effective),
            directOrigin,
            directError,
            basePath,
        };
    }
    // 旧扁平形状：整份返回就是生效值，没有分层信息。
    return {
        yaml: {},
        settings: {},
        effective: readEffective(record),
        directOrigin,
        directError,
        basePath,
    };
}

/** 某一层里是否有某个入口。 */
function hasBase(layer: ConfigLayer, name: string): boolean {
    return layer.publicBaseUrls !== undefined && Object.hasOwn(layer.publicBaseUrls, name);
}

/** 配置 → 可直接编辑的草稿。 */
export function draftFromConfig(snapshot: ConfigSnapshot): Draft {
    const effectiveBases = snapshot.effective.publicBaseUrls;

    // direct 恒在第一行：显示生效值（含隐式监听地址），来源用于提示与「恢复默认」。
    const directOrigin: RowOrigin = hasBase(snapshot.settings, DIRECT_BASE)
        ? 'settings'
        : hasBase(snapshot.yaml, DIRECT_BASE) ? 'yaml' : 'implicit';
    const rows: BaseRow[] = [{
        id: DIRECT_BASE,
        name: DIRECT_BASE,
        url: effectiveBases[DIRECT_BASE] ?? '',
        origin: directOrigin,
        edited: false,
    }];

    for (const [name, url] of Object.entries(effectiveBases)) {
        if (name === DIRECT_BASE) continue;
        const origin: RowOrigin = hasBase(snapshot.settings, name) ? 'settings' : 'yaml';
        rows.push({ id: name, name, url, origin, edited: false });
    }

    const names = new Set(rows.map((row) => row.name));
    const defaultBase = names.has(snapshot.effective.defaultBase) ? snapshot.effective.defaultBase : DIRECT_BASE;
    return {
        rows,
        defaultBase,
        maxBodyBytes: String(snapshot.effective.limits.maxBodyBytes),
        maxTextBytes: String(snapshot.effective.limits.maxTextBytes),
        ratePerMinute: String(snapshot.effective.limits.ratePerMinute),
    };
}

/**
 * 草稿是否与「当前生效配置」不同。
 *
 * 为什么需要：保存是**整表接管**语义——一旦落盘，settings.json 就接管入口与默认入口，
 * 界面上所有字段都会从「继承自 YAML」翻成「界面覆盖」，并冒出两个「恢复继承 YAML」。
 * 什么都没改就允许点保存，等于用一个无意义的动作把配置状态改掉了。
 *
 * 判据用「按当前生效值重建一份 pristine 草稿，再逐字段比较」：
 * 不用 edited 标记，因为改名后又改回来、或删了又加同一行，语义上都是「没变」。
 */
export function isDraftDirty(draft: Draft, snapshot: ConfigSnapshot): boolean {
    const pristine = draftFromConfig(snapshot);
    if (draft.defaultBase !== pristine.defaultBase) return true;
    if (draft.maxBodyBytes !== pristine.maxBodyBytes) return true;
    if (draft.maxTextBytes !== pristine.maxTextBytes) return true;
    if (draft.ratePerMinute !== pristine.ratePerMinute) return true;
    if (draft.rows.length !== pristine.rows.length) return true;
    // 行顺序也参与比较：入口表的顺序会决定 urlFile 与列表展示顺序。
    for (let i = 0; i < draft.rows.length; i += 1) {
        const a = draft.rows[i];
        const b = pristine.rows[i];
        if (a.name.trim() !== b.name.trim()) return true;
        if (a.url.trim() !== b.url.trim()) return true;
    }
    return false;
}

/** 空白草稿（加载中/加载失败时的占位）。 */
export const EMPTY_DRAFT: Draft = {
    rows: [{ id: DIRECT_BASE, name: DIRECT_BASE, url: '', origin: 'implicit', edited: false }],
    defaultBase: DIRECT_BASE,
    maxBodyBytes: String(DEFAULT_LIMITS.maxBodyBytes),
    maxTextBytes: String(DEFAULT_LIMITS.maxTextBytes),
    ratePerMinute: String(DEFAULT_LIMITS.ratePerMinute),
};

let rowSequence = 0;

/** 生成一个不与任何入口名冲突的行 id。 */
function nextRowId(): string {
    rowSequence += 1;
    return `row-${rowSequence}`;
}

/** 改一行的名称或 URL（编辑即打上 edited 标记）。 */
export function updateBaseRow(draft: Draft, id: string, patch: Partial<Pick<BaseRow, 'name' | 'url'>>): Draft {
    return {
        ...draft,
        rows: draft.rows.map((row) => (row.id === id ? { ...row, ...patch, edited: true } : row)),
    };
}

/** 追加一行空入口（界面新增，保存时写进覆盖层）。 */
export function addBaseRow(draft: Draft): Draft {
    return {
        ...draft,
        rows: [...draft.rows, { id: nextRowId(), name: '', url: '', origin: 'settings', edited: true }],
    };
}

/** 取最后一行空入口的 id（新增后用于把焦点移过去）。 */
export function lastRowId(draft: Draft): string | undefined {
    return draft.rows[draft.rows.length - 1]?.id;
}

/** 删一行（direct 不可删）；删掉的恰好是默认入口时回落到 direct。 */
export function removeBaseRow(draft: Draft, id: string): Draft {
    if (id === DIRECT_BASE) return draft;
    const removed = draft.rows.find((row) => row.id === id);
    const rows = draft.rows.filter((row) => row.id !== id);
    const defaultBase = removed !== undefined && draft.defaultBase === removed.name
        ? DIRECT_BASE
        : draft.defaultBase;
    return { ...draft, rows, defaultBase };
}

/** 把 direct 恢复成「跟随监听地址 / 回落 YAML」（清掉界面覆盖）。 */
export function resetDirectRow(draft: Draft): Draft {
    return {
        ...draft,
        rows: draft.rows.map((row) => (row.id === DIRECT_BASE ? { ...row, url: '', edited: false } : row)),
    };
}

/** 设置默认入口。 */
export function setDefaultBase(draft: Draft, name: string): Draft {
    return { ...draft, defaultBase: name };
}

/** 改一个限额输入框的原始文本。 */
export function setLimitField(draft: Draft, field: LimitField, value: string): Draft {
    return { ...draft, [field]: value };
}

/**
 * 归一化一个入口 URL。
 *
 * @returns 去掉尾部斜杠的绝对地址；非法（非 http(s)、带 query/hash、
 *   带用户名口令、不是绝对地址）返回 null。
 */
export function normalizeBaseUrl(raw: string): string | null {
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (trimmed === '') return null;
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.search !== '' || parsed.hash !== '') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/** 这一行是否来自 YAML（YAML 键无法在界面上改名字或删除）。 */
export function rowIsFromYaml(snapshot: ConfigSnapshot, name: string): boolean {
    return hasBase(snapshot.yaml, name);
}

/** 校验结果：errors 非空时 payload 为 null。 */
export interface DraftValidation {
    errors: string[];
    payload: ConfigSetPayload | null;
}

/**
 * 本地校验草稿并拼出 `config/set` 的入参。
 *
 * 规则与 Host 对齐（名称 `^[a-z][a-z0-9-]*$`、URL 是 http(s) 绝对地址且无
 * query/hash、defaultBase 必须在入口集合里、限额是范围内整数、text 上限不
 * 超过 body 上限）。有错就一个请求也不发。
 *
 * `_snapshot` 目前只用于潜在的稀疏保存语义（要保留 YAML 继承时才需要）；当前
 * 做法是整表接管，所以校验只依赖草稿本身。
 */
export function validateDraft(draft: Draft, t: Translate, _snapshot: ConfigSnapshot): DraftValidation {
    const errors: string[] = [];
    const publicBaseUrls: Record<string, string> = {};
    const names = new Set<string>([DIRECT_BASE]);

    for (const row of draft.rows) {
        const isDirect = row.id === DIRECT_BASE;
        const name = isDirect ? DIRECT_BASE : row.name.trim();
        if (!isDirect) {
            if (name === '') {
                errors.push(t('settings.error.nameEmpty'));
            } else if (!NAME_PATTERN.test(name)) {
                errors.push(t('settings.error.name', { name }));
            } else if (name.length > BASE_NAME_MAX) {
                errors.push(t('settings.error.nameLong', { max: BASE_NAME_MAX }));
            } else if (names.has(name)) {
                errors.push(t('settings.error.nameDuplicate', { name }));
            } else {
                names.add(name);
            }
        }
        // direct 留空 = 跟随监听地址 / 回落 YAML，不算错。
        if (isDirect && row.url.trim() === '') continue;
        const label = name === '' ? t('settings.bases.unnamed') : name;
        if (row.url.trim() === '') {
            errors.push(t('settings.error.urlRequired', { name: label }));
            continue;
        }
        const normalized = normalizeBaseUrl(row.url);
        if (normalized === null) {
            errors.push(t('settings.error.url', { name: label }));
            continue;
        }
        // 承载界面覆盖的入口表是「整表接管」的（Host 语义：settings 文件存在即
        // 覆盖 YAML 的 publicBaseUrls），所以当前界面上看得见的显式入口都要写进去，
        // 否则保存会把它们从生效集合里抹掉。direct 只在显式配置过/被改过时写，
        // 隐式项继续跟随监听地址。
        const include = isDirect ? (row.origin !== 'implicit' || row.edited) : true;
        if (include) publicBaseUrls[name] = normalized;
    }

    if (Object.keys(publicBaseUrls).length > BASE_COUNT_MAX) {
        errors.push(t('settings.error.tooMany', { max: BASE_COUNT_MAX }));
    }

    if (!names.has(draft.defaultBase)) {
        errors.push(t('settings.error.defaultMissing', {
            name: draft.defaultBase === '' ? t('settings.bases.unnamed') : draft.defaultBase,
        }));
    }

    // 三个限额：先各自校验成整数，再做 text ≤ body 的交叉校验。
    const parsedLimits: Partial<Record<LimitField, number>> = {};
    for (const field of LIMIT_FIELDS) {
        const raw = draft[field].trim();
        const label = t(`settings.limits.${field}`);
        if (!/^\d+$/.test(raw)) {
            errors.push(t('settings.error.limitInteger', { field: label }));
            continue;
        }
        const value = Number(raw);
        const bounds = LIMIT_BOUNDS[field];
        if (!Number.isSafeInteger(value) || value < bounds.min || value > bounds.max) {
            errors.push(t('settings.error.limitRange', { field: label, min: bounds.min, max: bounds.max }));
            continue;
        }
        parsedLimits[field] = value;
    }
    const { maxBodyBytes, maxTextBytes, ratePerMinute } = parsedLimits;
    if (maxBodyBytes !== undefined && maxTextBytes !== undefined && maxTextBytes > maxBodyBytes) {
        errors.push(t('settings.error.textOverBody'));
    }

    if (errors.length > 0) return { errors, payload: null };
    return {
        errors,
        payload: {
            publicBaseUrls,
            defaultBase: draft.defaultBase,
            limits: {
                maxBodyBytes: maxBodyBytes as number,
                maxTextBytes: maxTextBytes as number,
                ratePerMinute: ratePerMinute as number,
            },
        },
    };
}

// ── 三层来源提示 ──────────────────────────────────────────────────────────
/**
 * 某个入口的来源提示：界面覆盖 / 继承自 YAML / direct 隐式项。
 *
 * @returns 已本地化的提示；空串表示「custom 行没有额外来源信息」。
 */
export function baseSourceHint(t: Translate, snapshot: ConfigSnapshot, name: string): string {
    const settingsUrl = snapshot.settings.publicBaseUrls?.[name];
    const yamlUrl = snapshot.yaml.publicBaseUrls?.[name];
    if (settingsUrl !== undefined) {
        return yamlUrl === undefined
            ? t('settings.source.settingsOnly')
            : t('settings.source.settingsOverYaml', { yaml: yamlUrl });
    }
    if (yamlUrl !== undefined) return t('settings.source.yaml', { yaml: yamlUrl });
    return '';
}

/** 某个限额字段的来源提示。 */
export function limitSourceHint(t: Translate, snapshot: ConfigSnapshot, field: LimitField): string {
    const settingsValue = snapshot.settings.limits?.[field];
    const yamlValue = snapshot.yaml.limits?.[field];
    if (settingsValue !== undefined) {
        return yamlValue === undefined
            ? t('settings.source.settingsOnly')
            : t('settings.source.settingsOverYaml', { yaml: String(yamlValue) });
    }
    if (yamlValue !== undefined) return t('settings.source.yaml', { yaml: String(yamlValue) });
    return t('settings.source.default', { value: String(DEFAULT_LIMITS[field]) });
}

/** 默认入口的来源提示。 */
export function defaultBaseSourceHint(t: Translate, snapshot: ConfigSnapshot): string {
    const settingsBase = snapshot.settings.defaultBase;
    const yamlBase = snapshot.yaml.defaultBase;
    if (settingsBase !== undefined) {
        return yamlBase === undefined
            ? t('settings.source.settingsOnly')
            : t('settings.source.settingsOverYaml', { yaml: yamlBase });
    }
    if (yamlBase !== undefined) return t('settings.source.yaml', { yaml: yamlBase });
    return t('settings.source.default', { value: DIRECT_BASE });
}

// ── 呈现层 ────────────────────────────────────────────────────────────────
/** `SettingsPanel` 的 props：纯展示，状态全部由容器传入。 */
export interface SettingsPanelProps {
    t: Translate;
    status: PanelStatus;
    loadError: string | null;
    snapshot: ConfigSnapshot;
    draft: Draft;
    errors: ReadonlyArray<string>;
    notice: SettingsNotice | null;
    busy: boolean;
    onChangeDraft: (next: Draft) => void;
    onSave: () => void;
    /** 清除某一组在界面上的覆盖，回到插件 YAML 的值。 */
    onReset: (keys: ReadonlyArray<ConfigResetKey>) => void;
    onReload: () => void;
}

/** 一组是否有界面覆盖：用于决定「恢复继承 YAML」按钮是否出现。 */
export function hasBasesOverride(snapshot: ConfigSnapshot): boolean {
    return snapshot.settings.publicBaseUrls !== undefined || snapshot.settings.defaultBase !== undefined;
}

/** 限额组是否有界面覆盖。 */
export function hasLimitsOverride(snapshot: ConfigSnapshot): boolean {
    return snapshot.settings.limits !== undefined;
}

/**
 * 渲染组头：左边标题，右上角是该组的「恢复继承 YAML」次级按钮。
 *
 * 只有该组在 settings.json 里真有覆盖时才渲染按钮——没覆盖时按它什么也不会发生，
 * 留着只会让人以为「还有东西没恢复」。
 */
function groupHead(
    t: Translate,
    title: string,
    reset: { keys: ReadonlyArray<ConfigResetKey>; disabled: boolean; onReset: (keys: ReadonlyArray<ConfigResetKey>) => void } | null,
): React.ReactElement {
    return (
        <div className="si-group-head-row">
            <h3 className="si-group-head">{title}</h3>
            {reset === null ? null : (
                <button
                    type="button"
                    className="si-btn si-btn-sm"
                    title={t('settings.resetHint')}
                    disabled={reset.disabled}
                    onClick={() => reset.onReset(reset.keys)}
                >
                    {t('settings.reset')}
                </button>
            )}
        </div>
    );
}

/**
 * 渲染一个数字限额行。
 *
 * 布局照宿主 Settings 页的行模式（见 dsh-client-ui-theme 的 row/rowText/control）：
 * 左侧「标题 + 说明」，右侧控件，行与行之间一条 hairline。原型把标题叠在输入框上方、
 * 输入框又撑满整行，既不像宿主的其它配置项，也让三个数字占满一屏。
 *
 * 说明行把「取值范围」和「值从哪来」合并成一句，避免每格里堆两行灰字。
 */
function limitField(props: SettingsPanelProps, field: LimitField): React.ReactElement {
    const bounds = LIMIT_BOUNDS[field];
    const label = props.t(`settings.limits.${field}`);
    const source = limitSourceHint(props.t, props.snapshot, field);
    const range = props.t('settings.limits.help', { min: bounds.min, max: bounds.max });
    return (
        <div className="si-setting-row" key={field}>
            <div className="si-setting-row-text">
                <label className="si-setting-row-title" htmlFor={`si-limit-${field}`}>{label}</label>
                <p className="si-setting-row-desc">{`${range} · ${source}`}</p>
            </div>
            <div className="si-setting-row-control">
                <input
                    id={`si-limit-${field}`}
                    className="si-num"
                    type="number"
                    inputMode="numeric"
                    min={bounds.min}
                    max={bounds.max}
                    step={1}
                    value={props.draft[field]}
                    aria-label={label}
                    onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
                        props.onChangeDraft(setLimitField(props.draft, field, event.target.value));
                    }}
                />
            </div>
        </div>
    );
}

/** 渲染一行入口（名称/URL/操作 + 来源小字）。nameRef 用于新增后自动聚焦。 */
function baseRow(
    props: SettingsPanelProps,
    row: BaseRow,
    nameRef?: React.Ref<HTMLInputElement>,
): React.ReactElement {
    const { t, draft, snapshot } = props;
    const isDirect = row.id === DIRECT_BASE;
    const directOrigin = snapshot.directOrigin;
    // direct 的输入框占位：显式值清空后回落到 YAML 值 / 监听地址。
    const directFallback = snapshot.yaml.publicBaseUrls?.[DIRECT_BASE]
        ?? directOrigin
        ?? t('settings.bases.originUnavailable');
    const sourceHint = baseSourceHint(t, snapshot, row.name);
    const hint = isDirect && sourceHint === ''
        ? t('settings.bases.directHint', { origin: directFallback })
        : sourceHint;
    return (
        <div className="si-base-item" key={row.id}>
            <div className="si-base-row">
                <input
                    className="si-input si-base-name"
                    ref={nameRef}
                    value={isDirect ? DIRECT_BASE : row.name}
                    placeholder={t('settings.bases.namePlaceholder')}
                    readOnly={isDirect}
                    aria-label={t('settings.bases.nameLabel')}
                    onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
                        props.onChangeDraft(updateBaseRow(draft, row.id, { name: event.target.value }));
                    }}
                />
                <input
                    className="si-input si-base-url"
                    value={row.url}
                    placeholder={isDirect ? directFallback : 'https://'}
                    aria-label={t('settings.bases.urlLabel')}
                    onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
                        props.onChangeDraft(updateBaseRow(draft, row.id, { url: event.target.value }));
                    }}
                />
                {isDirect ? (
                    <button
                        type="button"
                        className="si-btn si-btn-sm"
                        // 只有显式配置过才有「恢复默认」可做。
                        disabled={row.origin === 'implicit' && !row.edited}
                        onClick={() => props.onChangeDraft(resetDirectRow(draft))}
                    >
                        {t('settings.bases.resetDirect')}
                    </button>
                ) : (
                    <button
                        type="button"
                        className="si-btn si-btn-danger si-btn-sm"
                        onClick={() => props.onChangeDraft(removeBaseRow(draft, row.id))}
                    >
                        {t('settings.bases.remove')}
                    </button>
                )}
            </div>
            {hint === '' ? null : <p className="si-field-help">{hint}</p>}
        </div>
    );
}

/**
 * 设置页的纯展示树（测试直接渲染它，容器负责取数与保存）。
 */
export function SettingsPanel(props: SettingsPanelProps): React.ReactElement {
    const { t, draft, snapshot } = props;
    const basePath = snapshot.basePath !== '' ? snapshot.basePath : DEFAULT_BASE_PATH;
    const header = (
        <>
            <h2 className="si-page-title">{t('settings.title')}</h2>
            <p className="si-page-intro">{t('settings.intro', { basePath })}</p>
            <p className="si-page-intro">{t('settings.layerNote')}</p>
        </>
    );

    if (props.status === 'loading') {
        return (
            <div className="si-page">
                {header}
                <p className="si-page-loading">{t('settings.loading')}</p>
            </div>
        );
    }
    if (props.status === 'failed') {
        return (
            <div className="si-page">
                {header}
                <p className="si-invalid">{t('settings.error.load', { message: props.loadError ?? '' })}</p>
                <div className="si-page-actions">
                    <button type="button" className="si-btn si-btn-outline" onClick={props.onReload}>
                        {t('settings.retry')}
                    </button>
                </div>
            </div>
        );
    }

    // 默认入口下拉只列出已存在的名字；当前值失效时补一条「无效」选项，
    // 这样用户能看到并改掉它（而不是被下拉框静默吞掉）。
    const optionNames: string[] = [DIRECT_BASE];
    for (const row of draft.rows) {
        const name = row.id === DIRECT_BASE ? DIRECT_BASE : row.name.trim();
        if (name !== '' && !optionNames.includes(name)) optionNames.push(name);
    }
    const defaultOptions = optionNames.includes(draft.defaultBase)
        ? optionNames
        : [draft.defaultBase, ...optionNames];

    // 点了「添加入口」之后焦点应落到新行，否则用户得自己再点一次输入框。
    // 用 state 记「待聚焦的行 id」，渲染后 effect 聚焦并清标记（只触发一次）。
    const [pendingFocusId, setPendingFocusId] = React.useState<string | null>(null);
    const pendingFocusRef = React.useRef<HTMLInputElement | null>(null);
    React.useEffect(() => {
        if (pendingFocusId === null || pendingFocusRef.current === null) return;
        pendingFocusRef.current.focus();
        setPendingFocusId(null);
    }, [pendingFocusId, draft.rows.length]);

    const basesGroup = (
        <section className="si-group">
            {groupHead(t, t('settings.bases.title'), hasBasesOverride(snapshot)
                ? { keys: ['publicBaseUrls', 'defaultBase'], disabled: props.busy, onReset: props.onReset }
                : null)}
            <p className="si-group-desc">{t('settings.bases.desc')}</p>
            {snapshot.directError === null
                ? null
                : <p className="si-page-note">{t('settings.bases.directError', { message: snapshot.directError })}</p>}
            <div className="si-card">
                {draft.rows.map((row) => baseRow(
                    props,
                    row,
                    row.id === pendingFocusId ? pendingFocusRef : undefined,
                ))}
                <button
                    type="button"
                    className="si-add"
                    onClick={() => {
                        const next = addBaseRow(draft);
                        props.onChangeDraft(next);
                        const id = lastRowId(next);
                        if (id !== undefined) setPendingFocusId(id);
                    }}
                >
                    {/* 带 + 号：宿主的全宽虚线 add 按钮都有图标，纯文字会被读成输入框 */}
                    <span aria-hidden="true">+</span>
                    {t('settings.bases.add')}
                </button>
                <div className="si-setting-row">
                    <div className="si-setting-row-text">
                        <label className="si-setting-row-title" htmlFor="si-default-base">
                            {t('settings.defaultBase.label')}
                        </label>
                        <p className="si-setting-row-desc">
                            {`${t('settings.defaultBase.help')} · ${defaultBaseSourceHint(t, snapshot)}`}
                        </p>
                    </div>
                    <div className="si-setting-row-control">
                        <select
                            id="si-default-base"
                            className="si-select"
                            value={draft.defaultBase}
                            onChange={(event: React.ChangeEvent<HTMLSelectElement>) => {
                                props.onChangeDraft(setDefaultBase(draft, event.target.value));
                            }}
                        >
                            {defaultOptions.map((name) => (
                                <option key={name} value={name}>
                                    {optionNames.includes(name)
                                        ? name
                                        : t('settings.defaultBase.invalidOption', { name })}
                                </option>
                            ))}
                        </select>
                    </div>
                </div>
            </div>
        </section>
    );

    const limitsGroup = (
        <section className="si-group">
            {groupHead(t, t('settings.limits.title'), hasLimitsOverride(snapshot)
                ? { keys: ['limits'], disabled: props.busy, onReset: props.onReset }
                : null)}
            <p className="si-group-desc">{t('settings.limits.desc')}</p>
            <div className="si-card">
                {LIMIT_FIELDS.map((field) => limitField(props, field))}
            </div>
        </section>
    );

    // 无改动时禁用保存：保存是整表接管，空操作也会把「继承自 YAML」翻成「界面覆盖」。
    const dirty = isDraftDirty(draft, snapshot);

    const errorsBlock = props.errors.length === 0 ? null : (
        <ul className="si-page-errors">
            {props.errors.map((message, index) => (
                <li className="si-invalid" key={`${index}-${message}`}>{message}</li>
            ))}
        </ul>
    );

    const actions = (
        <div className="si-page-actions">
            {props.notice === null ? null : (
                <p
                    className={props.notice.kind === 'saved'
                        ? 'si-saved'
                        : props.notice.kind === 'warn' ? 'si-page-note' : 'si-invalid'}
                    role={props.notice.kind === 'error' ? 'alert' : 'status'}
                >
                    {props.notice.text}
                </p>
            )}
            <button
                type="button"
                className="si-btn si-btn-primary"
                disabled={props.busy || !dirty}
                title={dirty ? undefined : t('settings.saveNoChanges')}
                onClick={props.onSave}
            >
                {props.busy ? t('settings.saving') : t('settings.save')}
            </button>
        </div>
    );

    return (
        <div className="si-page">
            {header}
            <div className="si-page-body">
                {basesGroup}
                {limitsGroup}
                {errorsBlock}
                {actions}
            </div>
        </div>
    );
}

// ── 容器 ──────────────────────────────────────────────────────────────────
/** `settings.section` 组件收到的 props（locale 提供 `t`，注册时注入 `rpc`）。 */
export interface SettingsSectionProps {
    t: Translate;
    rpc: RpcClient;
}

/**
 * 判断一次失败是不是「配置已生效、只是 urlFile 写入失败」。
 *
 * Host 在保存/回退成功但重写 urlFile 失败时会抛 `urlfile-failed`；这类失败
 * 不该显示成「保存失败」（配置其实已经生效），而应刷新视图后给一条警告。
 */
function isUrlFileWarning(failure: unknown): boolean {
    return failure instanceof RpcError && failure.code === 'urlfile-failed';
}

/** 默认快照：加载中/加载失败时给展示树一个空壳。 */
function emptySnapshot(): ConfigSnapshot {
    return {
        yaml: {},
        settings: {},
        effective: {
            publicBaseUrls: {},
            defaultBase: DIRECT_BASE,
            limits: { ...DEFAULT_LIMITS },
        },
        directOrigin: null,
        directError: null,
        basePath: DEFAULT_BASE_PATH,
    };
}

/**
 * 设置页容器：从 `config/get` 取三层视图，编辑草稿，保存走 `config/set`
 * 成功后重新拉一次 `config/get`（不依赖保存返回体的形状）。
 */
export function SettingsSection(props: SettingsSectionProps): React.ReactElement {
    const { t, rpc } = props;
    const [snapshot, setSnapshot] = React.useState<ConfigSnapshot>(emptySnapshot);
    const [draft, setDraft] = React.useState<Draft>(EMPTY_DRAFT);
    const [status, setStatus] = React.useState<PanelStatus>('loading');
    const [loadError, setLoadError] = React.useState<string | null>(null);
    const [errors, setErrors] = React.useState<ReadonlyArray<string>>([]);
    const [notice, setNotice] = React.useState<SettingsNotice | null>(null);
    const [busy, setBusy] = React.useState<boolean>(false);
    const [attempt, setAttempt] = React.useState<number>(0);

    const load = React.useCallback(async (showLoading: boolean) => {
        if (showLoading) setStatus('loading');
        setLoadError(null);
        try {
            const next = readConfig(await rpc('config/get', {}));
            setSnapshot(next);
            setDraft(draftFromConfig(next));
            setStatus('ready');
        } catch (failure) {
            setLoadError(messageOf(failure));
            setStatus('failed');
        }
    }, [rpc]);

    React.useEffect(() => { void load(true); }, [load, attempt]);

    /**
     * 清除某一组在界面上的覆盖（回退到插件 YAML）。
     *
     * Host 的 `config/reset`（payload `{keys}`）返回与 `config/get` 同形；这里仍
     * 统一重拉 `config/get`，和保存路径一致，不依赖返回体形状。
     */
    const reset = (keys: ReadonlyArray<ConfigResetKey>): void => {
        setNotice(null);
        setBusy(true);
        void (async () => {
            try {
                await rpc('config/reset', { keys: [...keys] });
                await load(false);
                setErrors([]);
                setNotice({ kind: 'saved', text: t('settings.resetDone') });
            } catch (failure) {
                if (isUrlFileWarning(failure)) {
                    // 覆盖已经回退生效，只是 urlFile 没写成功：刷新视图并给警告，不算失败。
                    await load(false);
                    setNotice({ kind: 'warn', text: t('settings.warning', { message: messageOf(failure) }) });
                } else {
                    setNotice({ kind: 'error', text: t('settings.error.reset', { message: messageOf(failure) }) });
                }
            } finally {
                setBusy(false);
            }
        })();
    };

    const save = (): void => {
        const outcome = validateDraft(draft, t, snapshot);
        setErrors(outcome.errors);
        setNotice(null);
        if (outcome.payload === null) return;
        const payload = outcome.payload;
        setBusy(true);
        void (async () => {
            try {
                await rpc('config/set', payload);
                // 重新拉一次三层视图：保存后的来源提示（界面覆盖 / 继承 YAML）以它为准。
                await load(false);
                setErrors([]);
                setNotice({ kind: 'saved', text: t('settings.savedEffective') });
            } catch (failure) {
                if (isUrlFileWarning(failure)) {
                    // Host 已经落盘并换掉生效快照，只是 urlFile 重写失败：刷新视图 + 警告。
                    await load(false);
                    setNotice({ kind: 'warn', text: t('settings.warning', { message: messageOf(failure) }) });
                } else {
                    setNotice({ kind: 'error', text: t('settings.error.save', { message: messageOf(failure) }) });
                }
            } finally {
                setBusy(false);
            }
        })();
    };

    return (
        <SettingsPanel
            t={t}
            status={status}
            loadError={loadError}
            snapshot={snapshot}
            draft={draft}
            errors={errors}
            notice={notice}
            busy={busy}
            onChangeDraft={(next: Draft) => {
                setDraft(next);
                setNotice(null);
            }}
            onSave={save}
            onReset={reset}
            onReload={() => setAttempt((current) => current + 1)}
        />
    );
}

// ── 注册 ──────────────────────────────────────────────────────────────────
/** 注册到 `settings.section` 的规格（宿主 slot 的注册面只认这些字段）。 */
export interface SettingsSectionSpec {
    name: string;
    id: string;
    order: number;
    label: () => string;
    locale: string;
    inject: () => Record<string, unknown>;
}

/** 浏览器 slot 服务的最小结构（只声明注册设置页用到的两个方法）。 */
interface SlotsLike {
    inject(name: string, callback: () => unknown): unknown;
    register(spec: SettingsSectionSpec, component: unknown): unknown;
}

/** 注册设置页需要的依赖。 */
export interface SettingsInstallDeps {
    rpc: RpcClient;
    t: Translate;
}

/**
 * 把设置页注册到宿主的 `settings.section` 列表席位。
 *
 * `label` 给导航项文案（走 locale 命名空间
 * `session-webhook`），`inject` 把 RPC 客户端交给组件，`t` 由 slot 的 locale
 * 自动注入。
 *
 * @param ctx 插件 context（只需要 `slots`）。
 * @param deps RPC 客户端与已绑定的翻译函数。
 */
export function registerSettingsSection(
    ctx: { slots: SlotsLike },
    deps: SettingsInstallDeps,
): void {
    ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'session-webhook.settings',
        order: 30,
        label: () => deps.t('settings.nav'),
        locale: 'session-webhook',
        inject: () => ({ rpc: deps.rpc }),
    }, SettingsSection));
}

// ── 文案（与主入口的 locale.register 合并注册） ──────────────────────────
/** 设置页的中英文案；`main.ts` 把它并进 `session-webhook` 命名空间。 */
export const SETTINGS_LOCALE: { en: Record<string, string>; zh: Record<string, string> } = {
    en: {
        'settings.nav': 'Webhook endpoints',
        'settings.title': 'Session webhook endpoints',
        'settings.intro': 'External scripts, CI, and monitors deliver one message into a target session through the bases configured here. An endpoint URL is a base plus the mount prefix plus /hooks/<token>. Current mount prefix: {basePath}.',
        'settings.layerNote': 'Saving writes settings.json; once that file exists it takes over the base list and the default base as a whole, and overrides limits field by field.',
        'settings.loading': 'Loading configuration…',
        'settings.retry': 'Retry',
        'settings.save': 'Save',
        'settings.saveNoChanges': 'Nothing to save — edit a field first',
        'settings.saving': 'Saving…',
        'settings.savedEffective': 'Saved and active: the new bases and limits take effect immediately, and URL files were rewritten.',
        'settings.reset': 'Reset to YAML',
        'settings.resetHint': 'Drop the UI override of this group and go back to the plugin YAML value.',
        'settings.resetDone': 'Reset to YAML: this group follows the plugin configuration again.',
        'settings.error.reset': 'Could not reset to YAML: {message}',
        'settings.warning': 'Warning: {message}',
        'settings.bases.title': 'Bases',
        'settings.bases.desc': 'direct always exists: unless overridden it points at this host’s listening origin. Other bases are for reverse proxies or public domains.',
        'settings.bases.originUnavailable': '(listening origin unavailable)',
        'settings.bases.directHint': 'direct is not configured explicitly; it follows the listening origin: {origin}',
        'settings.bases.directError': 'The listening origin is unavailable right now: {message}',
        'settings.bases.nameLabel': 'Base name',
        'settings.bases.namePlaceholder': 'Name',
        'settings.bases.urlLabel': 'Base URL',
        'settings.bases.resetDirect': 'Use default',
        'settings.bases.remove': 'Remove',
        'settings.bases.add': 'Add base',
        'settings.bases.unnamed': 'unnamed',
        'settings.defaultBase.label': 'Default base',
        'settings.defaultBase.help': 'New endpoints use this base by default; it must exist in the base list.',
        'settings.defaultBase.invalidOption': '{name} (invalid)',
        'settings.limits.title': 'Limits',
        'settings.limits.desc': 'Written to the plugin configuration; out-of-range or non-integer values are rejected locally.',
        'settings.limits.maxBodyBytes': 'Request body cap (bytes)',
        'settings.limits.maxTextBytes': 'Single text cap (bytes)',
        'settings.limits.ratePerMinute': 'Deliveries per endpoint per minute',
        'settings.limits.help': 'Range {min}–{max}',
        'settings.source.settingsOnly': 'UI override (no YAML value)',
        'settings.source.settingsOverYaml': 'UI override (YAML: {yaml})',
        'settings.source.yaml': 'Inherited from YAML: {yaml}',
        'settings.source.default': 'Default: {value}',
        'settings.error.load': 'Could not read the configuration: {message}',
        'settings.error.save': 'Could not save: {message}',
        'settings.error.nameEmpty': 'A base name must not be empty.',
        'settings.error.name': 'Base name “{name}” is invalid: start with a lowercase letter and use only lowercase letters, digits, and hyphens.',
        'settings.error.nameDuplicate': 'Base name “{name}” is used twice.',
        'settings.error.nameLong': 'A base name must be at most {max} characters.',
        'settings.error.tooMany': 'At most {max} explicit bases are supported.',
        'settings.error.urlRequired': 'The URL of base “{name}” must not be empty.',
        'settings.error.url': 'The URL of base “{name}” is invalid: it must be an absolute http(s):// address without a query string or # fragment.',
        'settings.error.defaultMissing': 'The default base “{name}” is not in the base list.',
        'settings.error.limitInteger': '{field} must be an integer.',
        'settings.error.limitRange': '{field} must be between {min} and {max}.',
        'settings.error.textOverBody': 'The single text cap must not exceed the request body cap.',
    },
    zh: {
        'settings.nav': 'Webhook 端点',
        'settings.title': '会话 Webhook 端点',
        'settings.intro': '外部脚本、CI、监控通过这里配置的入口把一条消息投进指定会话；端点 URL = 入口地址 + 接入前缀 + /hooks/<令牌>。当前接入前缀：{basePath}。',
        'settings.layerNote': '界面保存写入 settings.json；该文件一旦存在就整表接管入口与默认入口，限额逐字段覆盖。',
        'settings.loading': '正在读取配置…',
        'settings.retry': '重试',
        'settings.save': '保存',
        'settings.saveNoChanges': '没有改动可保存——先改一处再保存',
        'settings.saving': '保存中…',
        'settings.savedEffective': '已保存并已生效：入口与限额立刻生效，URL 文件已按入口重写。',
        'settings.reset': '恢复继承 YAML',
        'settings.resetHint': '清除这一组在界面上的覆盖，回到插件 YAML 的值。',
        'settings.resetDone': '已恢复继承 YAML：这一组重新跟随插件配置。',
        'settings.error.reset': '恢复继承 YAML 失败：{message}',
        'settings.warning': '警告：{message}',
        'settings.bases.title': '入口（Base URL）',
        'settings.bases.desc': 'direct 恒存在：未显式配置时指向本机监听地址；其它入口用于反向代理或公网域名。',
        'settings.bases.originUnavailable': '（当前取不到监听地址）',
        'settings.bases.directHint': 'direct 未显式配置，跟随监听地址：{origin}',
        'settings.bases.directError': '当前取不到监听地址：{message}',
        'settings.bases.nameLabel': '入口名',
        'settings.bases.namePlaceholder': '名称',
        'settings.bases.urlLabel': '入口 URL',
        'settings.bases.resetDirect': '恢复默认',
        'settings.bases.remove': '移除',
        'settings.bases.add': '添加入口',
        'settings.bases.unnamed': '未命名',
        'settings.defaultBase.label': '默认入口',
        'settings.defaultBase.help': '新建端点默认使用这个入口；它必须在入口列表里。',
        'settings.defaultBase.invalidOption': '{name}（无效）',
        'settings.limits.title': '限额',
        'settings.limits.desc': '写入插件配置；超出范围或非整数的值会被拦在本地。',
        'settings.limits.maxBodyBytes': '单次请求体上限（字节）',
        'settings.limits.maxTextBytes': '单条文本上限（字节）',
        'settings.limits.ratePerMinute': '每端点每分钟投递上限',
        'settings.limits.help': '范围 {min}–{max}',
        // 与 limits.help 拼成一句：`范围 1024–67108864 · 继承自 YAML: 1048576`。
        // 统一用半角冒号与中点（英文 locale 本来就是半角，中文这边对齐它）。
        'settings.source.settingsOnly': '界面覆盖 · YAML 无此项',
        'settings.source.settingsOverYaml': '界面覆盖 · YAML: {yaml}',
        'settings.source.yaml': '继承自 YAML: {yaml}',
        'settings.source.default': '默认值: {value}',
        'settings.error.load': '读取配置失败：{message}',
        'settings.error.save': '保存失败：{message}',
        'settings.error.nameEmpty': '入口名不能为空。',
        'settings.error.name': '入口名「{name}」不合法：必须以小写字母开头，只含小写字母、数字和连字符。',
        'settings.error.nameDuplicate': '入口名「{name}」重复了。',
        'settings.error.nameLong': '入口名最多 {max} 个字符。',
        'settings.error.tooMany': '最多只能配置 {max} 个显式入口。',
        'settings.error.urlRequired': '入口「{name}」的 URL 不能为空。',
        'settings.error.url': '入口「{name}」的 URL 不合法：必须是 http(s):// 开头的绝对地址，且不含查询串或 # 片段。',
        'settings.error.defaultMissing': '默认入口「{name}」不在入口列表里。',
        'settings.error.limitInteger': '{field} 必须是整数。',
        'settings.error.limitRange': '{field} 必须在 {min} 到 {max} 之间。',
        'settings.error.textOverBody': '单条文本上限不能大于请求体上限。',
    },
};
