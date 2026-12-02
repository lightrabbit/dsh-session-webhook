/**
 * 会话 webhook 端点的客户端界面：会话「⋯」菜单里的一行 + 全屏遮罩弹层。
 *
 * 两块席位共用模块级的一份弹层状态（谁开了哪个会话的弹层），所以状态放在
 * 这里而不是某个组件内部。所有用户可见文案都走 locale 命名空间
 * `session-webhook`，所有控件都用宿主主题 token 绘制（不引 ui-primitives）。
 */
import * as React from 'react';
import type { RpcClient, Translate } from './rpc.js';
import { asRecord, messageOf } from './rpc.js';


/** 三种投递方式，顺序即选择器里的顺序。 */
export const MODES = ['steer', 'queue', 'passive'] as const;

/** 一种投递方式。 */
export type Mode = (typeof MODES)[number];

/** 两种端点格式，顺序即选择器里的顺序。 */
export const FORMATS = ['envelope', 'raw'] as const;

/** 一种端点格式。 */
export type Format = (typeof FORMATS)[number];

/** 端点是谁建的：界面（不受 agent 撤销限制）或 agent 工具。 */
export type CreatedBy = 'ui' | 'agent';

/**
 * `hooks/list` 返回的一条端点视图。
 *
 * 完整 token 永远不在视图里：`maskedUrl` 只是给人看的短标识，真正 URL 要显式
 * 调 `hooks/reveal` 才拿得到。
 */
export interface HookView {
    id: string;
    name: string;
    tags: string[];
    defaultMode: Mode;
    format: Format;
    /** 该端点的请求体上限（字节）；null 表示跟随全局。 */
    maxBodyBytes: number | null;
    enabled: boolean;
    maskedUrl: string;
    lastUsedAt: string | null;
    lastStatus: 'delivered' | 'failed' | null;
    deliveryCount: number;
    createdBy: CreatedBy;
    archived: boolean;
}

/** 一个 URL 文件：入口名 + 宿主机上的路径（不是 URL）。 */
export interface UrlFileEntry {
    name: string;
    path: string;
}

/** `hooks/create` 的返回：新建端点、默认入口 URL、以及按入口名落盘的路径文件。 */
export interface CreatedEndpoint {
    hookId: string | null;
    url: string;
    defaultBase: string;
    urlFiles: UrlFileEntry[];
}

/** 弹层的共享状态。 */
export interface DialogState {
    open: boolean;
    sessionId: string | null;
    displayTitle: string;
}

// ── 弹层状态（模块级，两个席位共用） ──────────────────────────────────────
let dialogState: DialogState = { open: false, sessionId: null, displayTitle: '' };
const listeners = new Set<() => void>();

/** 订阅弹层状态变化。 */
function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

/** 读当前弹层状态的稳定快照。 */
function snapshot(): DialogState {
    return dialogState;
}

/** 通知所有订阅者。 */
function emit(): void {
    for (const listener of [...listeners]) listener();
}

/** 打开某个会话的端点弹层。 */
export function openDialog(sessionId: string, displayTitle: string): void {
    dialogState = { open: true, sessionId, displayTitle };
    emit();
}

/** 关闭弹层（保留 sessionId，方便下次打开同一会话时复用）。 */
export function closeDialog(): void {
    dialogState = { open: false, sessionId: dialogState.sessionId, displayTitle: '' };
    emit();
}

/** 在组件里读弹层状态。 */
export function useDialog(): DialogState {
    return React.useSyncExternalStore(subscribe, snapshot, snapshot);
}

// ── 小工具 ────────────────────────────────────────────────────────────────
/** 最近投递时间：绝对时间字符串；从未投递时给本地化文案。 */
function lastUsedLabel(value: string | null, t: Translate): string {
    if (value === null || value === '') return t('dialog.neverUsed');
    try {
        return t('dialog.lastUsed', { time: new Date(value).toLocaleString() });
    } catch {
        return value;
    }
}

/** 复制文本，返回是否成功（先试 Clipboard API，再回落到 execCommand）。 */
async function copyText(text: string): Promise<boolean> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        // 回落老路径
    }
    try {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(area);
        return ok;
    } catch {
        return false;
    }
}

/** 把线上任意值收窄成投递方式。 */
function readMode(value: unknown): Mode {
    return value === 'queue' || value === 'passive' ? value : 'steer';
}

/** 把线上任意值收窄成端点格式。 */
function readFormat(value: unknown): Format {
    return value === 'raw' ? 'raw' : 'envelope';
}

/** 把线上任意值收窄成一条端点视图；缺关键字段就丢弃。 */
function readHook(value: unknown): HookView | null {
    const record = asRecord(value);
    if (record === null || typeof record.id !== 'string' || typeof record.name !== 'string') return null;
    const tags: string[] = [];
    if (Array.isArray(record.tags)) {
        for (const tag of record.tags) if (typeof tag === 'string') tags.push(tag);
    }
    return {
        id: record.id,
        name: record.name,
        tags,
        defaultMode: readMode(record.defaultMode),
        format: readFormat(record.format),
        maxBodyBytes: typeof record.maxBodyBytes === 'number' ? record.maxBodyBytes : null,
        enabled: record.enabled !== false,
        maskedUrl: typeof record.maskedUrl === 'string' ? record.maskedUrl : '',
        lastUsedAt: typeof record.lastUsedAt === 'string' ? record.lastUsedAt : null,
        lastStatus: record.lastStatus === 'delivered' || record.lastStatus === 'failed' ? record.lastStatus : null,
        deliveryCount: typeof record.deliveryCount === 'number' ? record.deliveryCount : 0,
        // 存量记录没有 createdBy 时按界面创建处理（与 Host 侧口径一致）。
        createdBy: record.createdBy === 'agent' ? 'agent' : 'ui',
        archived: record.archived === true,
    };
}

/** `{hooks: [...]}` → HookView[]。 */
function readHooks(value: unknown): HookView[] {
    const record = asRecord(value);
    if (record === null || !Array.isArray(record.hooks)) return [];
    const hooks: HookView[] = [];
    for (const entry of record.hooks) {
        const hook = readHook(entry);
        if (hook !== null) hooks.push(hook);
    }
    return hooks;
}

/** `urlFiles`（入口名 → 路径的映射）→ 稳定排序的条目数组。 */
function readUrlFiles(value: unknown): UrlFileEntry[] {
    const record = asRecord(value);
    if (record === null) return [];
    const files: UrlFileEntry[] = [];
    for (const [name, path] of Object.entries(record)) {
        if (typeof path === 'string' && path !== '') files.push({ name, path });
    }
    return files;
}

/** `hooks/create` 的返回 → CreatedEndpoint。 */
function readCreated(value: unknown): CreatedEndpoint {
    const record = asRecord(value);
    const hook = readHook(record?.hook);
    const defaultBase = typeof record?.defaultBase === 'string' ? record.defaultBase : '';
    return {
        hookId: hook === null ? null : hook.id,
        url: typeof record?.url === 'string' ? record.url : '',
        defaultBase,
        urlFiles: readUrlFiles(record?.urlFiles),
    };
}

// ── 菜单行 ────────────────────────────────────────────────────────────────
/** 会话菜单里那一行的 props（由 slot 注入 `openWebhooks`，locale 提供 `t`）。 */
export interface WebhookMenuItemProps {
    sessionId: string;
    displayTitle?: string;
    t: Translate;
    /** 宿主菜单的开关状态 hook；测试里可以不传。 */
    useMenuOpenState?: () => unknown;
    openWebhooks?: (sessionId: string, displayTitle: string) => void;
}

/** 一个 14px 的链接图形，跟宿主菜单图标同尺寸。 */
function IconLink(): React.ReactElement {
    return (
        <svg
            viewBox="0 0 16 16"
            width={14}
            height={14}
            aria-hidden
            fill="none"
            stroke="currentColor"
            strokeWidth={1.4}
            strokeLinecap="round"
        >
            <path d="M2 8h7" />
            <path d="M6.5 5 9.5 8l-3 3" />
            <rect x={10.5} y={3.5} width={3} height={9} rx={1.5} />
        </svg>
    );
}

/**
 * 会话「⋯」菜单里的入口行：点一下先关菜单，再打开该会话的端点弹层。
 */
export function WebhookMenuItem(props: WebhookMenuItemProps): React.ReactElement {
    const menu = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : undefined;
    const setMenuOpen = Array.isArray(menu) && typeof menu[1] === 'function'
        ? (menu[1] as (open: boolean) => void)
        : () => {};
    const open = props.openWebhooks ?? openDialog;
    return (
        <button
            type="button"
            role="menuitem"
            className="si-menu-row"
            onClick={() => {
                setMenuOpen(false);
                open(props.sessionId, props.displayTitle ?? '');
            }}
        >
            <span className="si-menu-icon"><IconLink /></span>
            <span className="si-menu-label">{props.t('menu.open')}</span>
        </button>
    );
}

// ── 弹层 ──────────────────────────────────────────────────────────────────
/** `WebhookDialog` 的 props（由 overlay slot 注入 `rpc`，locale 提供 `t`）。 */
export interface WebhookDialogProps {
    t: Translate;
    rpc: RpcClient;
}

/** overlay 席位：弹层关闭时什么也不渲染。 */
export function WebhookDialog(props: WebhookDialogProps): React.ReactElement | null {
    const state = useDialog();
    if (!state.open || state.sessionId === null) return null;
    return (
        <WebhookPanel
            key={state.sessionId}
            t={props.t}
            rpc={props.rpc}
            sessionId={state.sessionId}
            displayTitle={state.displayTitle}
            onClose={closeDialog}
        />
    );
}

/** `WebhookPanel` 的 props。 */
export interface WebhookPanelProps {
    t: Translate;
    rpc: RpcClient;
    sessionId: string;
    displayTitle: string;
    onClose: () => void;
}

/** 弹层主体：创建端点、看列表、改名/停用/撤销。 */
export function WebhookPanel(props: WebhookPanelProps): React.ReactElement {
    const { t, rpc, sessionId, displayTitle, onClose } = props;
    const [hooks, setHooks] = React.useState<HookView[] | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    const [busy, setBusy] = React.useState<boolean>(false);
    const [created, setCreated] = React.useState<CreatedEndpoint | null>(null);
    const [revealed, setRevealed] = React.useState<Record<string, string>>({});
    const [copied, setCopied] = React.useState<string | null>(null);
    const [name, setName] = React.useState<string>('');
    const [tags, setTags] = React.useState<string>('');
    const [mode, setMode] = React.useState<Mode>('steer');
    const [format, setFormat] = React.useState<Format>('envelope');
    const [bodyLimit, setBodyLimit] = React.useState<string>('');
    const [renaming, setRenaming] = React.useState<string | null>(null);
    const [renameValue, setRenameValue] = React.useState<string>('');
    const [confirming, setConfirming] = React.useState<string | null>(null);

    const refresh = React.useCallback(async () => {
        try {
            const value = await rpc('hooks/list', { sessionId });
            setHooks(readHooks(value));
            setError(null);
        } catch (failure) {
            setError(messageOf(failure));
            setHooks([]);
        }
    }, [rpc, sessionId]);

    React.useEffect(() => { void refresh(); }, [refresh]);

    React.useEffect(() => {
        const onKey = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') onClose();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onClose]);

    /** 包一次异步操作：统一置忙、统一收错误。 */
    const guard = React.useCallback(async (operation: () => Promise<void>) => {
        setBusy(true);
        try {
            await operation();
        } catch (failure) {
            setError(messageOf(failure));
        } finally {
            setBusy(false);
        }
    }, []);

    const create = (): void => {
        void guard(async () => {
            // 请求体上限：留空 = 跟随全局；填了必须是合法整数（非法值让 Host 报错并显示）。
            const limit = bodyLimit.trim() === '' ? undefined : Number(bodyLimit.trim());
            const value = await rpc('hooks/create', {
                sessionId,
                name: name.trim(),
                tags,
                defaultMode: mode,
                format,
                ...(limit === undefined ? {} : { maxBodyBytes: limit }),
            });
            setCreated(readCreated(value));
            setName('');
            setTags('');
            setBodyLimit('');
            await refresh();
        });
    };

    const toggle = (hook: HookView): void => {
        void guard(async () => {
            await rpc('hooks/update', { hookId: hook.id, enabled: !hook.enabled });
            await refresh();
        });
    };

    const revoke = (hook: HookView): void => {
        void guard(async () => {
            await rpc('hooks/revoke', { hookId: hook.id });
            setConfirming(null);
            // 复制出去过的链接不能比端点活得久。
            setCreated((current) => (current !== null && current.hookId === hook.id ? null : current));
            setRevealed((current) => {
                if (!(hook.id in current)) return current;
                const next = { ...current };
                delete next[hook.id];
                return next;
            });
            await refresh();
        });
    };

    const reveal = (hook: HookView): void => {
        void guard(async () => {
            const value = await rpc('hooks/reveal', { hookId: hook.id });
            const url = asRecord(value)?.url;
            if (typeof url === 'string') setRevealed((current) => ({ ...current, [hook.id]: url }));
        });
    };

    const rename = (hook: HookView): void => {
        void guard(async () => {
            await rpc('hooks/update', { hookId: hook.id, name: renameValue.trim() });
            setRenaming(null);
            await refresh();
        });
    };

    const copy = async (text: string, id: string): Promise<void> => {
        if (await copyText(text)) {
            setCopied(id);
            setTimeout(() => setCopied((current) => (current === id ? null : current)), 1600);
        }
    };

    const archived = hooks !== null && hooks.some((hook) => hook.archived);

    return (
        <div
            className="si-backdrop"
            onMouseDown={(event: React.MouseEvent<HTMLDivElement>) => {
                if (event.target === event.currentTarget) onClose();
            }}
        >
            <div className="si-panel" role="dialog" aria-modal="true" aria-label={t('dialog.title')}>
                <div className="si-head">
                    <div>
                        <div className="si-title">{t('dialog.title')}</div>
                        <div className="si-sub">
                            {`${displayTitle !== '' ? displayTitle : sessionId} · ${t('dialog.subtitle')}`}
                        </div>
                    </div>
                    <button type="button" className="si-close" aria-label={t('dialog.close')} onClick={onClose}>
                        ✕
                    </button>
                </div>
                {archived ? <div className="si-warn">{t('dialog.archived')}</div> : null}
                <div className="si-form">
                    <input
                        className="si-input si-name"
                        value={name}
                        placeholder={t('dialog.namePlaceholder')}
                        onChange={(event: React.ChangeEvent<HTMLInputElement>) => setName(event.target.value)}
                    />
                    <input
                        className="si-input si-tags"
                        value={tags}
                        placeholder={t('dialog.tagsPlaceholder')}
                        onChange={(event: React.ChangeEvent<HTMLInputElement>) => setTags(event.target.value)}
                    />
                    <span className="si-modes" role="group" aria-label={t('dialog.modeLabel')}>
                        {MODES.map((entry) => (
                            <span className="si-mode-wrap" key={entry}>
                                <button
                                    type="button"
                                    className={`si-mode${mode === entry ? ' si-mode-active' : ''}`}
                                    aria-pressed={mode === entry}
                                    onClick={() => setMode(entry)}
                                >
                                    {t(`mode.${entry}.label`)}
                                </button>
                                <span className="si-tip" role="tooltip">{t(`mode.${entry}.hint`)}</span>
                            </span>
                        ))}
                    </span>
                    <span className="si-modes" role="group" aria-label={t('dialog.formatLabel')}>
                        {FORMATS.map((entry) => (
                            <span className="si-mode-wrap" key={entry}>
                                <button
                                    type="button"
                                    className={`si-mode${format === entry ? ' si-mode-active' : ''}`}
                                    aria-pressed={format === entry}
                                    onClick={() => setFormat(entry)}
                                >
                                    {t(`format.${entry}.label`)}
                                </button>
                                <span className="si-tip" role="tooltip">{t(`format.${entry}.hint`)}</span>
                            </span>
                        ))}
                    </span>
                    <input
                        className="si-input si-tags"
                        value={bodyLimit}
                        inputMode="numeric"
                        placeholder={t('dialog.bodyLimitPlaceholder')}
                        aria-label={t('dialog.bodyLimitLabel')}
                        title={t('dialog.bodyLimitLabel')}
                        onChange={(event: React.ChangeEvent<HTMLInputElement>) => setBodyLimit(event.target.value)}
                    />
                    <button
                        type="button"
                        className="si-btn si-btn-primary"
                        disabled={busy || name.trim() === ''}
                        onClick={create}
                    >
                        {t('dialog.create')}
                    </button>
                </div>
                {created === null ? null : (
                    <CreatedBlock
                        t={t}
                        created={created}
                        copied={copied === 'created'}
                        onCopy={() => { void copy(created.url, 'created'); }}
                        onDismiss={() => setCreated(null)}
                    />
                )}
                {error === null ? null : <div className="si-error">{t('dialog.error', { message: error })}</div>}
                {hooks === null ? (
                    <div className="si-empty">…</div>
                ) : hooks.length === 0 ? (
                    <div className="si-empty">{t('dialog.empty')}</div>
                ) : (
                    <div className="si-list">
                        {hooks.map((hook) => (
                            <Row
                                key={hook.id}
                                t={t}
                                hook={hook}
                                busy={busy}
                                copied={copied}
                                revealed={revealed}
                                confirming={confirming}
                                renaming={renaming}
                                renameValue={renameValue}
                                setRenameValue={setRenameValue}
                                onReveal={() => reveal(hook)}
                                onCopy={() => { void copy(revealed[hook.id] ?? '', hook.id); }}
                                onToggle={() => toggle(hook)}
                                onAskRevoke={() => setConfirming(hook.id)}
                                onCancelRevoke={() => setConfirming(null)}
                                onRevoke={() => revoke(hook)}
                                onStartRename={() => { setRenaming(hook.id); setRenameValue(hook.name); }}
                                onCancelRename={() => setRenaming(null)}
                                onRename={() => rename(hook)}
                            />
                        ))}
                    </div>
                )}
                <div className="si-note">{t('dialog.securityNote')}</div>
            </div>
        </div>
    );
}

/** `CreatedBlock` 的 props。 */
export interface CreatedBlockProps {
    t: Translate;
    created: CreatedEndpoint;
    /** 是否刚复制过（按钮文案切到「已复制」）。 */
    copied: boolean;
    onCopy: () => void;
    onDismiss: () => void;
}

/**
 * 「已创建」区块：完整 URL、默认入口、各入口的 URL 文件路径、curl 示例。
 *
 * 多入口时按入口名列出路径文件；完整 URL 仍然只在第一行出现一次。
 */
export function CreatedBlock(props: CreatedBlockProps): React.ReactElement {
    const { t, created } = props;
    return (
        <div className="si-created">
            <div>{t('dialog.createdTitle')}</div>
            <div className="si-created-url">{created.url}</div>
            {created.defaultBase === '' ? null : (
                <div className="si-created-base">{t('dialog.createdBase', { name: created.defaultBase })}</div>
            )}
            <div className="si-inline">
                <button type="button" className="si-btn" onClick={props.onCopy}>
                    {props.copied ? t('dialog.copied') : t('dialog.copy')}
                </button>
                <button type="button" className="si-btn" onClick={props.onDismiss}>{t('dialog.close')}</button>
            </div>
            {/* 多入口时才值得列：只有一个入口时 URL 本身就是那条路径文件的内容。 */}
            {created.urlFiles.length > 1 ? (
                <div className="si-created-files">
                    <div>{t('dialog.urlFilesTitle')}</div>
                    {created.urlFiles.map((file) => (
                        <div className="si-created-file" key={file.name}>
                            <span className="si-created-file-name">{file.name}</span>
                            <span className="si-created-file-path">{file.path}</span>
                        </div>
                    ))}
                </div>
            ) : null}
            <div>{t('dialog.curlHint')}</div>
            <pre className="si-code">
                {`curl -s -X POST '${created.url}' \\\n  -H 'content-type: application/json' \\\n  -d '{"text":"hello","mode":"steer","source":"curl"}'`}
            </pre>
        </div>
    );
}

/** 一条端点行的 props。 */
export interface RowProps {
    t: Translate;
    hook: HookView;
    busy: boolean;
    copied: string | null;
    revealed: Record<string, string>;
    confirming: string | null;
    renaming: string | null;
    renameValue: string;
    setRenameValue: (value: string) => void;
    onReveal: () => void;
    onCopy: () => void;
    onToggle: () => void;
    onAskRevoke: () => void;
    onCancelRevoke: () => void;
    onRevoke: () => void;
    onStartRename: () => void;
    onCancelRename: () => void;
    onRename: () => void;
}

/**
 * 弹层新增文案（createdBy / 多入口路径文件）。
 *
 * 弹层其余文案仍在主入口的 locale 注册里；`main.ts` 把这份并进同一个
 * `session-webhook` 命名空间，避免同一批键散落两处。
 */
export const DIALOG_LOCALE: { en: Record<string, string>; zh: Record<string, string> } = {
    en: {
        'dialog.createdBy.agent': 'Created by agent',
        'dialog.createdBase': 'Default base: {name}',
        'dialog.urlFilesTitle': 'URL files per base:',
    },
    zh: {
        'dialog.createdBy.agent': '由 agent 创建',
        'dialog.createdBase': '默认入口：{name}',
        'dialog.urlFilesTitle': '各入口的 URL 文件：',
    },
};

/** 一条端点：名称、创建者徽标、默认投递方式、标签、掩码 URL、行内操作。 */
export function Row(props: RowProps): React.ReactElement {
    const {
        t, hook, busy, copied, revealed, confirming, renaming, renameValue, setRenameValue,
        onReveal, onCopy, onToggle, onAskRevoke, onCancelRevoke, onRevoke,
        onStartRename, onCancelRename, onRename,
    } = props;
    const editing = renaming === hook.id;
    const asking = confirming === hook.id;
    const url = revealed[hook.id];
    // 只有 agent 建的端点才标注：用户关心的是「这条可能被 agent 撤掉」；
    // UI 建的是默认情况，标出来只是噪音。Row 可能被测试直接以裸对象调用，
    // 所以这里用严格比较而不是依赖 Host 的归一化。
    const agentCreated = hook.createdBy === 'agent';
    const meta = [
        lastUsedLabel(hook.lastUsedAt, t),
        hook.lastStatus === 'delivered' ? t('dialog.statusDelivered') : null,
        hook.lastStatus === 'failed' ? t('dialog.statusFailed') : null,
        t('dialog.deliveryCount', { count: hook.deliveryCount }),
    ].filter((part): part is string => part !== null).join(' · ');
    return (
        <div className="si-row">
            <div className="si-row-main">
                <div className="si-row-head">
                    {editing ? (
                        <input
                            className="si-input si-name"
                            value={renameValue}
                            autoFocus
                            onChange={(event: React.ChangeEvent<HTMLInputElement>) => setRenameValue(event.target.value)}
                            onKeyDown={(event: React.KeyboardEvent<HTMLInputElement>) => {
                                if (event.key === 'Enter') onRename();
                            }}
                        />
                    ) : (
                        <span className="si-row-name">{hook.name}</span>
                    )}
                    {/* 创建者：agent 建的端点 agent 工具可以自行撤销，所以只有它们需要标注。 */}
                    {agentCreated ? (
                        <span className="si-badge si-badge-agent">{t('dialog.createdBy.agent')}</span>
                    ) : null}
                    <span className="si-mode-wrap">
                        <span className="si-badge">{t(`mode.${hook.defaultMode}.label`)}</span>
                        <span className="si-tip" role="tooltip">{t(`mode.${hook.defaultMode}.hint`)}</span>
                    </span>
                    {/* 格式徽标：raw 端点的行为差异大（落盘+事件通知），必须一眼可辨。 */}
                    <span className="si-mode-wrap">
                        <span className="si-badge">{t(`format.${hook.format}.label`)}</span>
                        <span className="si-tip" role="tooltip">{t(`format.${hook.format}.hint`)}</span>
                    </span>
                    {hook.maxBodyBytes !== null ? (
                        <span className="si-badge">{t('dialog.bodyLimitLabel')} {String(hook.maxBodyBytes)}B</span>
                    ) : null}
                    {hook.enabled ? null : <span className="si-badge">{t('dialog.disabled')}</span>}
                    {hook.tags.map((tag) => (
                        <span className="si-tag" key={`tag-${tag}`}>{tag}</span>
                    ))}
                </div>
                <div className="si-url">{url ?? hook.maskedUrl}</div>
                <div className="si-meta">{meta}</div>
            </div>
            <div className="si-row-actions">
                {editing ? (
                    <>
                        <button
                            type="button"
                            className="si-btn"
                            disabled={busy || renameValue.trim() === ''}
                            onClick={onRename}
                        >
                            {t('dialog.save')}
                        </button>
                        <button type="button" className="si-btn" onClick={onCancelRename}>{t('dialog.cancel')}</button>
                    </>
                ) : (
                    <button type="button" className="si-btn" onClick={onStartRename}>{t('dialog.rename')}</button>
                )}
                {url === undefined ? (
                    <button type="button" className="si-btn" onClick={onReveal}>{t('dialog.reveal')}</button>
                ) : (
                    <button type="button" className="si-btn" onClick={onCopy}>
                        {copied === hook.id ? t('dialog.copied') : t('dialog.copy')}
                    </button>
                )}
                <button type="button" className="si-btn" disabled={busy} onClick={onToggle}>
                    {hook.enabled ? t('dialog.disable') : t('dialog.enable')}
                </button>
                {asking ? (
                    <>
                        <button
                            type="button"
                            className="si-btn si-btn-danger"
                            disabled={busy}
                            onClick={onRevoke}
                        >
                            {t('dialog.revoke')}
                        </button>
                        <button type="button" className="si-btn" onClick={onCancelRevoke}>{t('dialog.cancel')}</button>
                    </>
                ) : (
                    <button type="button" className="si-btn si-btn-danger" onClick={onAskRevoke}>
                        {t('dialog.revoke')}
                    </button>
                )}
            </div>
        </div>
    );
}
