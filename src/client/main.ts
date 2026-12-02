/**
 * dsh-session-webhook 的客户端半边（插件模块本体，不是加载壳）。
 *
 * 三个座位共享同一套 locale 命名空间与同一份弹层状态：
 *   • Session「⋯」菜单里的一行，点开本会话的端点弹层（`dialog.ts`）；
 *   • 一个 `shell.overlay` 座位，弹层打开时渲染它（`dialog.ts`）；
 *   • 宿主 Settings 里的一整页，编辑命名入口与限额（`settings.ts`）。
 *
 * 实现分散在同目录四个模块里：
 *   `rpc.ts`    管理 RPC 边界（走已认证 Connection 通道，方法名进 payload）
 *   `styles.ts` document 级样式表（只用宿主主题 token）
 *   `dialog.ts` 菜单行 + 端点弹层 + 弹层状态
 *   `settings.ts` 设置页 + 本地校验
 *
 * 构建说明：本文件是**模块本体**，`window.__ModuleLoader__.load({...})` 那层加载壳
 * 由 `build.mjs` 在 esbuild 产物外面生成——因为 `import * as React from 'react'`
 * 会被编译成模块体顶层的 `require('react')`，只有把整段产物塞进 factory 作用域，
 * require 才拿得到宿主模块表注入的实现。
 */
import {
    CreatedBlock,
    DIALOG_LOCALE,
    Row,
    WebhookDialog,
    WebhookMenuItem,
    WebhookPanel,
    closeDialog,
    openDialog,
} from './dialog.js';
import { RpcError, createRpc } from './rpc.js';
import type { Translate } from './rpc.js';
import {
    CONFIG_LAYER_KEYS,
    DEFAULT_LIMITS,
    EMPTY_DRAFT,
    LIMIT_BOUNDS,
    SETTINGS_LOCALE,
    SettingsPanel,
    SettingsSection,
    addBaseRow,
    baseSourceHint,
    lastRowId,
    defaultBaseSourceHint,
    draftFromConfig,
    hasBasesOverride,
    hasLimitsOverride,
    isDraftDirty,
    limitSourceHint,
    readConfig,
    registerSettingsSection,
    removeBaseRow,
    resetDirectRow,
    rowIsFromYaml,
    setDefaultBase,
    setLimitField,
    updateBaseRow,
    validateDraft,
} from './settings.js';
import { STYLES, installStyles } from './styles.js';

/** 客户端 locale 命名空间（与 host 侧 locale/*.json 的 meta 同源）。 */
const NS = 'session-webhook';

/**
 * 弹层基础文案（新增的 createdBy / 多入口路径文件文案在 `dialog.ts` 的
 * `DIALOG_LOCALE`，设置页文案在 `settings.ts` 的 `SETTINGS_LOCALE`，三份在
 * `apply` 里合并注册到同一个命名空间）。
 */
const DIALOG_BASE = {
    en: {
        'menu.open': 'Webhook endpoints…',
        'dialog.title': 'Webhook endpoints of this session',
        'dialog.subtitle': 'Each URL delivers one message into this session only.',
        'dialog.empty': 'This session has no webhook endpoint yet.',
        'dialog.create': 'Create',
        'dialog.namePlaceholder': 'Name (e.g. github-notify)',
        'dialog.tagsPlaceholder': 'Tags, comma separated',
        'dialog.modeLabel': 'Default delivery mode',
        'dialog.formatLabel': 'Delivery format',
        'format.envelope.label': 'Envelope',
        'format.envelope.hint': 'Caller POSTs a fixed JSON envelope {text, source?, mode?, idempotencyKey?}; the text becomes the message body.',
        'format.raw.label': 'Raw',
        'format.raw.hint': 'Accepts any content-type and schema (GitHub/Slack-style callers). The request is stored verbatim as local files; the session receives an event notice with file paths instead of the body.',
        'dialog.bodyLimitLabel': 'Request body limit',
        'dialog.bodyLimitPlaceholder': 'bytes, ≥1024 and ≤ the global max',
        'mode.steer.label': 'Steer',
        'mode.steer.hint': 'Join at the nearest step boundary; an idle session starts a turn now. Use it when this must be handled immediately.',
        'mode.queue.label': 'Queue',
        'mode.queue.hint': 'Never interrupts: runs as its own next turn. Use it when it can wait until the current work finishes.',
        'mode.passive.label': 'Passive',
        'mode.passive.hint': 'Context only — never wakes the session, so an idle session leaves it pending. Use it to add information without asking for work.',
        'dialog.createdTitle': 'Endpoint created — copy it now',
        'dialog.copy': 'Copy',
        'dialog.copied': 'Copied',
        'dialog.reveal': 'Show',
        'dialog.revoke': 'Delete',
        'dialog.disable': 'Disable',
        'dialog.enable': 'Enable',
        'dialog.rename': 'Rename',
        'dialog.save': 'Save',
        'dialog.cancel': 'Cancel',
        'dialog.close': 'Close',
        'dialog.lastUsed': 'Last delivery {time}',
        'dialog.neverUsed': 'Never used',
        'dialog.deliveryCount': '{count} deliveries',
        'dialog.statusDelivered': 'delivered',
        'dialog.statusFailed': 'failed',
        'dialog.disabled': 'disabled',
        'dialog.archived': 'This session is archived, so its endpoints accept deliveries that never run.',
        'dialog.securityNote': 'Anyone holding a URL can deliver messages into this session, and the agent may run tools. Keep it private; delete an endpoint to revoke it.',
        'dialog.curlHint': 'Call it like this:',
        'dialog.error': 'Operation failed: {message}',
    },
    zh: {
        'menu.open': 'Webhook 端点…',
        'dialog.title': '本会话的 Webhook 端点',
        'dialog.subtitle': '每条 URL 只能把消息投进这一个会话。',
        'dialog.empty': '这个会话还没有 webhook 端点。',
        'dialog.create': '创建',
        'dialog.namePlaceholder': '名称（例如 github-notify）',
        'dialog.tagsPlaceholder': '标签，用逗号分隔',
        'dialog.modeLabel': '默认投递方式',
        'dialog.formatLabel': '投递格式',
        'format.envelope.label': '结构化',
        'format.envelope.hint': '调用方 POST 固定的 JSON 信封 {text, source?, mode?, idempotencyKey?}，text 就是消息正文。',
        'format.raw.label': 'raw',
        'format.raw.hint': '接受任意 content-type 与任意 schema（GitHub/Slack 这类固定格式的调用方）。请求原样落盘为本机文件，会话收到的是含文件路径的事件通知，而不是正文。',
        'dialog.bodyLimitLabel': '请求体上限',
        'dialog.bodyLimitPlaceholder': '字节，≥1024 且 ≤ 全局上限',
        'mode.steer.label': '插话',
        'mode.steer.hint': '在会话当前这一步结束时插入；会话空闲就直接开始新一轮。适合「现在就得处理」。',
        'mode.queue.label': '排队',
        'mode.queue.hint': '不打断当前工作，排成下一整轮再处理。适合「可以等一等」。',
        'mode.passive.label': '静默',
        'mode.passive.hint': '只把消息放进上下文，不唤醒会话；会话空闲时会一直搁着。适合「只补充信息、不要它干活」。',
        'dialog.createdTitle': '端点已创建 —— 现在复制',
        'dialog.copy': '复制',
        'dialog.copied': '已复制',
        'dialog.reveal': '显示',
        'dialog.revoke': '删除',
        'dialog.disable': '停用',
        'dialog.enable': '启用',
        'dialog.rename': '改名',
        'dialog.save': '保存',
        'dialog.cancel': '取消',
        'dialog.close': '关闭',
        'dialog.lastUsed': '最近投递 {time}',
        'dialog.neverUsed': '从未使用',
        'dialog.deliveryCount': '已完成 {count} 次投递',
        'dialog.statusDelivered': '成功',
        'dialog.statusFailed': '失败',
        'dialog.disabled': '已停用',
        'dialog.archived': '该会话已归档：端点仍能接收投递，但会话永远不会执行。',
        'dialog.securityNote': '持有 URL 的人即可向本会话投递消息，agent 可能执行工具。请勿外传；删除端点即吊销。',
        'dialog.curlHint': '调用方式：',
        'dialog.error': '操作失败：{message}',
    },
} as const;

/** locale 注册面：中英两份字典，键集必须一致。 */
interface LocaleDictionaries {
    en: Record<string, string>;
    zh: Record<string, string>;
}

/** 宿主 slot 的注册规格（只列本插件用到的字段）。 */
interface SlotSpec {
    name: string;
    id: string;
    order: number;
    locale: string;
    inject: () => Record<string, unknown>;
}

/** 客户端插件上下文的最小结构契约（只声明本插件真正用到的成员）。 */
interface ClientContext {
    locale: {
        bind(namespace: string): Translate;
        register(namespace: string, dictionaries: LocaleDictionaries): () => void;
    };
    slots: {
        inject(slot: string, callback: () => unknown): unknown;
        register(spec: SlotSpec, component: unknown): unknown;
    };
    effect(setup: () => (() => void) | void, label?: string): unknown;
    get(name: string): unknown;
}

// 仅供 scripts/verify-client.mjs 使用的测试面；运行时不会读它。
export const __test__ = {
    // 弹层 / 菜单行（原有 9 项断言依赖这四个名字）
    WebhookMenuItem,
    WebhookDialog,
    WebhookPanel,
    Row,
    CreatedBlock,
    openDialog,
    closeDialog,
    // 设置页：容器 + 纯展示树 + 校验/草稿纯函数
    SettingsSection,
    SettingsPanel,
    validateDraft,
    draftFromConfig,
    isDraftDirty,
    readConfig,
    rowIsFromYaml,
    baseSourceHint,
    limitSourceHint,
    defaultBaseSourceHint,
    addBaseRow,
    lastRowId,
    removeBaseRow,
    resetDirectRow,
    setDefaultBase,
    setLimitField,
    updateBaseRow,
    EMPTY_DRAFT,
    LIMIT_BOUNDS,
    DEFAULT_LIMITS,
    CONFIG_LAYER_KEYS,
    hasBasesOverride,
    hasLimitsOverride,
    // RPC 边界与样式表
    createRpc,
    RpcError,
    STYLES,
    // locale 分片（测试断言中英键集一致）
    DIALOG_LOCALE,
    SETTINGS_LOCALE,
};

/** 入口级依赖声明：座位、locale 与浏览器 Connection 服务。 */
export const inject = ['slots', 'locale', 'connection'];

/**
 * 激活客户端半边。
 * @param ctx 客户端插件上下文。
 */
export function apply(ctx: ClientContext): void {
    // 样式表是文档级的，不是弹层局部的：菜单行在弹层关闭时也要渲染。
    installStyles(ctx);

    // 三份字典合并进同一个命名空间；座位上的 `t` 由宿主按 `locale: NS` 注入。
    ctx.effect(() => ctx.locale.register(NS, {
        en: { ...DIALOG_BASE.en, ...DIALOG_LOCALE.en, ...SETTINGS_LOCALE.en },
        zh: { ...DIALOG_BASE.zh, ...DIALOG_LOCALE.zh, ...SETTINGS_LOCALE.zh },
    }), 'session-webhook: dictionaries');

    const t = ctx.locale.bind(NS);
    const rpc = createRpc(ctx);

    ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
        name: 'sidebar.workspaces.session.menu.item',
        id: 'session-webhook.webhook',
        order: 460,
        locale: NS,
        inject: () => ({ openWebhooks: openDialog }),
    }, WebhookMenuItem));

    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'session-webhook.dialog',
        order: 20,
        locale: NS,
        inject: () => ({ rpc }),
    }, WebhookDialog));

    // 整页设置：入口管理 + 限额，保存走管理 RPC（不让人手改 YAML）。
    registerSettingsSection(ctx, { rpc, t });
}
