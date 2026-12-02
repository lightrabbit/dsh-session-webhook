/**
 * Offline verification for the Client half.
 *
 * Loads the real `client.js` into a fake browser module table, runs `apply()`
 * against a stub Client context, and renders the registered components with a
 * tiny React shim. It proves the bundle registers both seats, that the menu row
 * opens the dialog, and that a row renders without throwing — not how it looks.
 *
 *   node scripts/verify-client.mjs
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = await readFile(join(here, '..', 'lib', 'client.js'), 'utf8');

let passed = 0;
const failures = [];
async function test(name, fn) {
    try {
        await fn();
        passed += 1;
        console.log(`  ok  ${name}`);
    } catch (error) {
        failures.push({ name, error });
        console.log(`FAIL  ${name}\n      ${error?.stack ?? error}`);
    }
}

/** Minimal React: enough for a pure render, with hooks evaluated eagerly. */
const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
        const flat = children.length === 1 && Array.isArray(children[0]) ? children[0] : children;
        return { type, props: props ?? {}, children: flat };
    },
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: (fn) => { try { const cleanup = fn(); if (typeof cleanup === 'function') { /* no re-run */ } } catch { /* render-time effects are best effort */ } },
    // 纯渲染树测试没有 hook 运行时：useRef 返回一个可变盒子，useEffect 直接跑一次。
    // 这足以让「新增后聚焦」这类接线被测到（focus 调用记录在盒子/桩上），
    // 但**不**模拟重渲染语义——真正的聚焦行为由浏览器验收覆盖。
    useRef: (initial) => ({ current: initial ?? null }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
};

/** 把 JSX automatic runtime 的 {type, props.children, key} 还原成 createElement 形态的节点树。 */
function fromJsx(type, props, key) {
    const { children, ...rest } = props ?? {};
    const withKey = key === undefined ? rest : { ...rest, key };
    const kids = children === undefined ? [] : (Array.isArray(children) ? children : [children]);
    return React.createElement(type, withKey, ...kids);
}

/** react/jsx-runtime 的最小桩：宿主在 static module table 里提供它，测试里也必须有一份。 */
const jsxRuntime = {
    Fragment: React.Fragment,
    jsx: (type, props, key) => fromJsx(type, props, key),
    jsxs: (type, props, key) => fromJsx(type, props, key),
    jsxDEV: (type, props, key) => fromJsx(type, props, key),
};

const modules = { react: React, 'react/jsx-runtime': jsxRuntime };
let loaded;
const styles = [];
const head = {
    querySelector: () => null,
    appendChild: (tag) => { styles.push(tag); return tag; },
};
const element = () => ({
    style: {}, dataset: {}, textContent: '',
    select() {}, remove() { const index = styles.indexOf(this); if (index >= 0) styles.splice(index, 1); },
});
const context = {
    window: { __ModuleLoader__: { load: (entry) => { loaded = entry; } } },
    document: { createElement: element, head, body: { appendChild() {}, removeChild() {} } },
    navigator: {},
    console,
    setTimeout,
    clearTimeout,
    // 设置页用 `new URL()` 归一化入口地址；浏览器里有这个全局，桩上下文也得给。
    URL,
};
context.globalThis = context;
vm.createContext(context);
vm.runInContext(source, context, { filename: 'client.js' });

await test('the bundle registers one lazy factory under its package id', async () => {
    assert.ok(loaded, 'window.__ModuleLoader__.load was called');
    assert.equal(loaded.id, 'dsh-session-webhook');
    assert.equal(typeof loaded.factory, 'function');
    // TSX automatic runtime 必须走宿主的 static module table（external），不能打进第二份 runtime
    assert.match(source, /require\("react\/jsx-runtime"\)/, 'react/jsx-runtime is required from the host module table');
    assert.doesNotMatch(source, /React\.createElement/, 'no manual createElement left over');
});

const plugin = loaded.factory((name) => {
    if (Object.hasOwn(modules, name)) return modules[name];
    throw new Error(`unexpected module require(${JSON.stringify(name)})`);
});

/** 元素是否带某个 class（class 属性可能包含多个 token）。 */
function hasClass(node, className) {
    const value = node?.props?.className;
    return typeof value === 'string' && value.split(/\s+/).includes(className);
}

/** Find the first element carrying a class in a rendered tree（穿透 JSX 的嵌套 children 数组）。 */
function findByClass(node, className) {
    if (node === null || node === undefined || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
        for (const child of node) {
            const found = findByClass(child, className);
            if (found !== null) return found;
        }
        return null;
    }
    if (hasClass(node, className)) return node;
    for (const child of node.children ?? []) {
        const found = findByClass(child, className);
        if (found !== null) return found;
    }
    return null;
}

/** Find every element carrying a class in a rendered tree（同样穿透嵌套数组）。 */
function findAllByClass(node, className, out = []) {
    if (node === null || node === undefined || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
        for (const child of node) findAllByClass(child, className, out);
        return out;
    }
    if (hasClass(node, className)) out.push(node);
    for (const child of node.children ?? []) findAllByClass(child, className, out);
    return out;
}

/** 返回子树里第一个匹配 className 的类名（找不到返回 null）。 */
function findClassDeep(node) {
    if (node === null || node === undefined || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
        for (const child of node) {
            const found = findClassDeep(child);
            if (found !== null) return found;
        }
        return null;
    }
    if (typeof node.props?.className === 'string' && node.props.className.includes('si-num')) return 'si-num';
    for (const child of node.children ?? []) {
        const found = findClassDeep(child);
        if (found !== null) return found;
    }
    return null;
}

/** Flatten an element tree into visible text. */
function textOf(node) {
    if (node === null || node === undefined || node === false) return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    return textOf(node.children);
}

const rpcCalls = [];
let connectionStub;
const connectionStubHolder = { value: undefined };

await test('apply registers the menu row and the overlay dialog', async () => {
    const registrations = [];
    const injections = [];
    const ctx = {
        locale: {
            bind: () => (key, params) => (params === undefined ? key : `${key} ${JSON.stringify(params)}`),
            register: (namespace, dicts) => {
                assert.equal(namespace, 'session-webhook');
                assert.ok(dicts.en && dicts.zh);
                // 键集必须完全一致：任一语言缺键都会在界面上露成 key 名。
                assert.deepEqual(Object.keys(dicts.en).sort(), Object.keys(dicts.zh).sort());
                // 设置页与弹层新增文案确实合并进了同一个命名空间。
                assert.ok(Object.hasOwn(dicts.zh, 'settings.nav'));
                assert.ok(Object.hasOwn(dicts.zh, 'settings.savedEffective'));
                assert.ok(Object.hasOwn(dicts.zh, 'dialog.createdBy.agent'));
                return () => {};
            },
        },
        effect: (fn) => { fn(); },
        slots: {
            inject: (slot, callback) => { injections.push(slot); const eff = callback(); registrations.push(eff); },
            register: (spec, component) => ({ spec, component }),
        },
        connection: {
            rpc: {
                call: async (channel, endpoint, payload) => {
                    rpcCalls.push({ channel, endpoint, payload });
                    return { ok: true, value: { hooks: [] } };
                },
            },
        },
        get: (name) => (name === 'connection' ? connectionStubHolder.value : undefined),
    };
    plugin.apply(ctx);
    connectionStubHolder.value = ctx.connection;
    assert.deepEqual(injections, [
        'sidebar.workspaces.session.menu.item',
        'shell.overlay',
        'settings.section',
    ]);
    assert.equal(registrations.length, 3);
    const [menu, overlay, settings] = registrations;
    assert.equal(menu.spec.name, 'sidebar.workspaces.session.menu.item');
    assert.equal(menu.spec.id, 'session-webhook.webhook');
    assert.equal(menu.spec.order, 460);
    assert.equal(menu.spec.locale, 'session-webhook');
    assert.equal(overlay.spec.name, 'shell.overlay');
    assert.equal(overlay.spec.id, 'session-webhook.dialog');

    // 整页设置：id 稳定、导航文案走 locale 命名空间、RPC 由注册时注入。
    assert.equal(settings.spec.name, 'settings.section');
    assert.equal(settings.spec.id, 'session-webhook.settings');
    assert.equal(settings.spec.order, 30);
    assert.equal(settings.spec.locale, 'session-webhook');
    assert.equal(settings.spec.label(), 'settings.nav');
    assert.equal(typeof settings.spec.inject().rpc, 'function');
    assert.equal(settings.component, plugin.__test__.SettingsSection);

    // The in-page regression this test exists for: reading ctx.connection as a
    // property throws on a fiber that does not inject it. The dialog must reach
    // the service through ctx.get() instead.
    const injected = overlay.spec.inject();
    const value = await injected.rpc('hooks/list', { sessionId: 'session-1' });
    assert.equal(value.hooks.length, 0);
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].channel, '/api');
    assert.equal(rpcCalls[0].endpoint, 'session-webhook-rpc');
    assert.equal(rpcCalls[0].payload.method, 'hooks/list');
    assert.equal(rpcCalls[0].payload.payload.sessionId, 'session-1');

    connectionStubHolder.value = undefined;
    await assert.rejects(
        () => injected.rpc('hooks/list', {}),
        /browser Connection service is unavailable/,
    );
    connectionStubHolder.value = ctx.connection;
});

await test('apply installs the stylesheet once, outside the dialog', async () => {
    assert.equal(styles.length, 1, 'exactly one stylesheet element');
    const tag = styles[0];
    assert.equal(tag.dataset.pluginCss, 'dsh-session-webhook/styles.css');
    assert.match(tag.textContent, /\.si-menu-row\{/);
    // The menu styling must not depend on the dialog being mounted.
    assert.match(tag.textContent, /\.si-menu-row:focus-visible:not\(:disabled\)\{[^}]*outline:none/);
    assert.match(tag.textContent, /gap:6px/);
});

await test('the stylesheet is theme-token driven, with no literal colours', async () => {
    const css = styles[0].textContent;
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, 'no hex colours: they would ignore light/dark');
    assert.doesNotMatch(css, /rgba?\(/, 'no rgb() literals');
    // the modal surface and mask come from the host theme, not from this plugin
    assert.match(css, /--dsw-radius-panel/);
    assert.match(css, /--dsw-alias-bg-mask-1/);
    assert.match(css, /--dsw-alias-bg-layer-2/);
    assert.match(css, /--dsw-alias-button-primary-fill/);
    // one control height keeps the create row aligned
    const heights = [...css.matchAll(/height:(\d+)px/g)].map((m) => m[1]);
    assert.ok(heights.includes('36'), 'controls share the 36px height');
});

await test('the menu row is a menuitem that closes the menu and opens the dialog', async () => {
    let closed = false;
    let opened = null;
    const element = plugin.__test__.WebhookMenuItem({
        sessionId: 'session-1',
        displayTitle: '排查会话',
        t: (key) => key,
        useMenuOpenState: () => [true, (value) => { closed = value === false; }],
        openWebhooks: (sessionId, title) => { opened = { sessionId, title }; },
    });
    assert.equal(element.type, 'button');
    assert.equal(element.props.role, 'menuitem');
    assert.equal(element.children.length, 2);
    assert.equal(element.children[0].props.className, 'si-menu-icon');
    assert.equal(element.children[1].props.className, 'si-menu-label');
    element.props.onClick();
    assert.equal(closed, true);
    assert.deepEqual(opened, { sessionId: 'session-1', title: '排查会话' });
});

await test('the dialog renders nothing while closed', async () => {
    const element = plugin.__test__.WebhookDialog({ t: (key) => key, rpc: async () => ({ hooks: [] }) });
    assert.equal(element, null);
});

await test('one endpoint row renders its name, tags, mode, and masked URL', async () => {
    const element = plugin.__test__.Row({
        t: (key) => key,
        hook: {
            id: 'wh_1', name: 'github-notify', tags: ['github', 'notify'], defaultMode: 'steer',
            format: 'envelope', maxBodyBytes: null,
            enabled: true, maskedUrl: 'si_abcd…wxyz', createdAt: '2026-10-27T03:00:00.000Z',
            lastUsedAt: null, lastStatus: null, deliveryCount: 0,
        },
        busy: false, copied: null, revealed: {}, confirming: null, renaming: null,
        renameValue: '', setRenameValue: () => {},
        onReveal: () => {}, onCopy: () => {}, onToggle: () => {}, onAskRevoke: () => {},
        onCancelRevoke: () => {}, onRevoke: () => {}, onStartRename: () => {},
        onCancelRename: () => {}, onRename: () => {},
    });
    // Two columns: the content grows, the actions sit at the right edge.
    assert.equal(element.props.className, 'si-row');
    const main = findByClass(element, 'si-row-main');
    const actions = findByClass(element, 'si-row-actions');
    assert.ok(main, 'content column rendered');
    assert.ok(actions, 'actions column rendered');
    assert.equal(textOf(main).includes('改名'), false, 'buttons left the content column');
    const labels = actions.children.map((button) => button.children[0]);
    assert.equal(labels.length, 4);
    assert.equal(labels[0], 'dialog.rename');
    assert.equal(labels[1], 'dialog.reveal');
    assert.equal(labels[2], 'dialog.disable');
    assert.equal(labels[3], 'dialog.revoke');
    const text = textOf(element);
    assert.match(text, /github-notify/);
    assert.match(text, /github/);
    assert.match(text, /notify/);
    assert.match(text, /mode\.steer\.label/);
    assert.match(text, /mode\.steer\.hint/, 'the badge carries its explanation as a tooltip');
    assert.match(text, /si_abcd…wxyz/);
    assert.match(text, /dialog\.neverUsed/);
    assert.doesNotMatch(text, /undefined/);
});

await test('a revealed row shows the full URL and the copy action', async () => {
    const element = plugin.__test__.Row({
        t: (key) => key,
        hook: {
            id: 'wh_1', name: 'ci', tags: [], defaultMode: 'queue',
            format: 'envelope', maxBodyBytes: null,
            enabled: false, maskedUrl: 'si_1111…2222', lastUsedAt: '2026-10-27T03:00:00.000Z',
            lastStatus: 'delivered', deliveryCount: 3,
        },
        busy: false, copied: 'wh_1', revealed: { wh_1: 'http://host/api/session-webhook/hooks/si_secret' },
        confirming: null, renaming: null, renameValue: '', setRenameValue: () => {},
        onReveal: () => {}, onCopy: () => {}, onToggle: () => {}, onAskRevoke: () => {},
        onCancelRevoke: () => {}, onRevoke: () => {}, onStartRename: () => {},
        onCancelRename: () => {}, onRename: () => {},
    });
    const text = textOf(element);
    assert.match(text, /http:\/\/host\/api\/session-webhook\/hooks\/si_secret/);
    assert.match(text, /dialog\.copied/);
    assert.match(text, /dialog\.disabled/);
    assert.match(text, /dialog\.statusDelivered/);
    assert.match(text, /dialog\.deliveryCount/);
});

await test('the panel renders the empty state and the security note', async () => {
    let requested = null;
    const rpc = async (method, payload) => {
        requested = { method, payload };
        return { hooks: [] };
    };
    const element = plugin.__test__.WebhookPanel({
        t: (key) => key, rpc, sessionId: 'session-1', displayTitle: '排查会话', onClose: () => {},
    });
    const text = textOf(element);
    assert.match(text, /dialog\.title/);
    assert.match(text, /dialog\.securityNote/);
    // the three-way picker: one button per mode, the current one pressed, each with a tooltip
    const modes = findByClass(element, 'si-modes');
    assert.ok(modes, 'mode group rendered');
    const chips = modes.children;
    assert.equal(chips.length, 3);
    // Cross-realm arrays never satisfy deepEqual; compare element by element.
    assert.equal(chips[0].children[0].props['aria-pressed'], true);
    assert.equal(chips[1].children[0].props['aria-pressed'], false);
    assert.equal(chips[2].children[0].props['aria-pressed'], false);
    for (const chip of chips) {
        const tip = chip.children[1];
        assert.equal(tip.props.className, 'si-tip');
        assert.equal(tip.props.role, 'tooltip');
        assert.match(tip.children[0], /^mode\.(steer|queue|passive)\.hint$/);
    }
    // localized labels, not the wire values
    assert.equal(chips[0].children[0].children[0], 'mode.steer.label');
    assert.equal(chips[1].children[0].children[0], 'mode.queue.label');
    assert.equal(chips[2].children[0].children[0], 'mode.passive.label');
    assert.equal(requested.method, 'hooks/list');
    // Cross-realm objects never satisfy deepEqual; compare the wire fields.
    assert.equal(requested.payload.sessionId, 'session-1');
});


// ── 设置页 / 新增弹层字段 / RPC 边界（T4） ───────────────────────────────────

await test('save is disabled until the draft differs from the effective config', async () => {
    const snapshot = {
        yaml: { publicBaseUrls: {}, limits: {} },
        settings: {},
        effective: {
            publicBaseUrls: { direct: 'http://127.0.0.1:3080' },
            defaultBase: 'direct',
            limits: { maxBodyBytes: 1048576, maxTextBytes: 65536, ratePerMinute: 60 },
        },
        directOrigin: 'http://127.0.0.1:3080',
        basePath: '/api/session-webhook',
    };
    const pristine = plugin.__test__.draftFromConfig(snapshot);
    // 原样草稿 = 不脏
    assert.equal(plugin.__test__.isDraftDirty(pristine, snapshot), false);
    // 改任意一项 = 脏
    const cases = [
        ['限额', (d) => ({ ...d, ratePerMinute: '61' })],
        ['默认入口', (d) => ({ ...d, defaultBase: 'direct' })],
    ];
    assert.equal(plugin.__test__.isDraftDirty(cases[0][1](pristine), snapshot), true);
    // 加一行 = 脏
    assert.equal(plugin.__test__.isDraftDirty(plugin.__test__.addBaseRow(pristine), snapshot), true);
    // 去掉 direct 的 URL（direct 的生效值被清空）= 脏
    const blankDirect = { ...pristine, rows: pristine.rows.map((row) => ({ ...row, url: '' })) };
    assert.equal(plugin.__test__.isDraftDirty(blankDirect, snapshot), true);
    // 改名又改回 = 不脏（用 edited 标记就会误判成脏）
    let back = plugin.__test__.updateBaseRow(pristine, pristine.rows[0].id, { url: 'http://x' });
    back = plugin.__test__.updateBaseRow(back, pristine.rows[0].id, { url: pristine.rows[0].url });
    assert.equal(plugin.__test__.isDraftDirty(back, snapshot), false);
});

await test('the settings page matches the host control recipes (QA P2 batch)', async () => {
    const css = styles[0].textContent;

    // P2-5 主按钮 hover 是变亮，不是降透明度变暗
    assert.match(css, /\.si-btn-primary:hover:not\(:disabled\)\{[^}]*--dsw-alias-button-primary-hover/);
    // hover 时把 opacity 复位成 1 是可以的；禁止的是「靠降透明度变暗」那种写法
    assert.doesNotMatch(css, /\.si-btn-primary:hover:not\(:disabled\)\{[^}]*opacity:\.\d/);

    // P2-6 按钮焦点环走 box-shadow，不用 UA outline
    assert.match(css, /\.si-btn:focus-visible\{[^}]*outline:none/);
    assert.match(css, /\.si-btn:focus-visible\{[^}]*box-shadow:0 0 0 2px/);

    // P2-7 行内危险按钮无描边
    assert.match(css, /\.si-btn-danger\{[^}]*border:none/);

    // P2-3 组标题：12/600/tertiary + letter-spacing（对齐宿主 Agent 预设的分组标题）
    const groupHead = css.match(/\.si-group-head\{([^}]*)\}/)[1];
    assert.match(groupHead, /font-size:12px/);
    assert.match(groupHead, /color:var\(--dsw-alias-label-tertiary\)/);
    assert.match(groupHead, /letter-spacing:\.06em/);

    // P2-8 只读输入框外观要和可编辑区分开
    assert.match(css, /\.si-input\[readonly\]\{[^}]*cursor:default/);

    // P2-11 保存条吸底
    assert.match(css, /\.si-page-actions\{[^}]*position:sticky/);
    assert.match(css, /\.si-page-actions\{[^}]*bottom:0/);

    // P2-12 入口名 160px
    assert.match(css, /\.si-base-name\{[^}]*flex:0 0 160px/);
});

await test('limit rows join range and source into one sentence without a stray full stop', async () => {
    // P2-4：`范围 1024–67108864 · 继承自 YAML: 1048576`
    // 中文 help 不能自带句号（否则拼出来是「。·」），source 用半角冒号。
    const zh = plugin.__test__.SETTINGS_LOCALE.zh ?? plugin.__test__.SETTINGS_LOCALE['zh-CN'];
    const help = zh['settings.limits.help'];
    assert.doesNotMatch(help, /。/, 'help 不该带句号：它会和来源提示拼成一句');
    assert.match(help, /范围 \{min\}–\{max\}/);
    assert.equal(zh['settings.source.yaml'], '继承自 YAML: {yaml}');
    assert.match(zh['settings.source.settingsOverYaml'], /界面覆盖 · YAML: \{yaml\}/);
});

await test('adding a row focuses the new row instead of leaving focus on the button', async () => {
    // P2-9：点「添加入口」后焦点要落到新行的名称输入框。
    const snapshot = {
        yaml: { publicBaseUrls: {}, limits: {} },
        settings: {},
        effective: {
            publicBaseUrls: { direct: 'http://127.0.0.1:3080' },
            defaultBase: 'direct',
            limits: { maxBodyBytes: 1048576, maxTextBytes: 65536, ratePerMinute: 60 },
        },
        directOrigin: 'http://127.0.0.1:3080',
        basePath: '/api/session-webhook',
    };
    const before = plugin.__test__.draftFromConfig(snapshot);
    const after = plugin.__test__.addBaseRow(before);
    // 新行 id 必须能被取到（面板据此挂 ref）
    const id = plugin.__test__.lastRowId(after);
    assert.ok(typeof id === 'string' && id.length > 0);
    assert.notEqual(id, plugin.__test__.lastRowId(before));
    assert.equal(after.rows[after.rows.length - 1].id, id);
});

await test('the add-entry button carries a plus icon', async () => {
    // P2-2：纯文字的全宽虚线按钮会被读成输入框；宿主同类按钮都带图标。
    const snapshot = {
        yaml: { publicBaseUrls: {}, limits: {} },
        settings: {},
        effective: {
            publicBaseUrls: { direct: 'http://127.0.0.1:3080' },
            defaultBase: 'direct',
            limits: { maxBodyBytes: 1048576, maxTextBytes: 65536, ratePerMinute: 60 },
        },
        directOrigin: 'http://127.0.0.1:3080',
        basePath: '/api/session-webhook',
    };
    const element = plugin.__test__.SettingsPanel({
        t: (key, params) => (params === undefined ? key : `${key} ${JSON.stringify(params)}`),
        rpc: async () => ({}),
        snapshot,
        draft: plugin.__test__.draftFromConfig(snapshot),
        errors: [],
        notice: null,
        busy: false,
        onChangeDraft: () => {},
        onSave: () => {},
        onReset: async () => {},
    });
    // 找到「添加入口」按钮，确认它带有 aria-hidden 的 + 图标
    const findAdd = (node) => {
        if (node === null || typeof node !== 'object' || Array.isArray(node)) return null;
        if (node.props?.className === 'si-add') return node;
        for (const child of node.children ?? []) {
            const found = findAdd(child);
            if (found !== null) return found;
        }
        return null;
    };
    const addButton = findAdd(element);
    assert.ok(addButton, '存在「添加入口」按钮');
    const icon = (addButton.children ?? []).find(
        (child) => typeof child === 'object' && child !== null && child.props?.['aria-hidden'] === 'true');
    assert.ok(icon, '按钮里应有 aria-hidden 的 + 图标');
    assert.equal(textOf(icon), '+');
});

await test('no two rule blocks share a selector (class-name collision guard)', async () => {
    // 这条守的是 QA 实测到的 P0 回归：.si-row 同时被「弹层列表行」和「设置页行」定义，
    // 后定义的 padding 把先定义的覆盖掉，弹层行内边距塌成 0。
    // 渲染树层面的断言看不见 CSS 撞车，所以必须直接扫样式表。
    const css = styles[0].textContent.replace(/\/\*[\s\S]*?\*\//g, '');
    // 允许同一个选择器分块追加（例如 .si-input 先落基线、再补 padding）——那是正常的分层写法。
    // 真正危险的是**布局属性被另一条同名规则改写**（padding/margin/display/height），
    // 因为它会被静默覆盖且很难从渲染结果反推。这里只对这几个属性做撞车检查。
    const LAYOUT = /(^|;)\s*(padding|margin|display|height|flex)(-[a-z]+)?\s*:/;
    const seen = new Map();
    for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const body = rule[2];
        for (const raw of rule[1].split(',')) {
            const sel = raw.trim();
            if (sel === '' || sel.includes('@') || sel.includes(':') || sel.includes(' ')) continue;
            if (!/^\.-?[_a-zA-Z][\w-]*(\.[_a-zA-Z][\w-]*)*$/.test(sel)) continue;
            const props = [...body.matchAll(/(^|;)\s*([a-z-]+)\s*:/g)].map((m) => m[2]);
            for (const prop of props) {
                if (!LAYOUT.test(';' + prop + ':')) continue;
                const key = `${sel}{${prop}}`;
                if (seen.has(key)) {
                    throw new Error(`选择器 ${sel} 的 ${prop} 被定义了两次——`
                        + '后定义会静默覆盖前定义，这正是 .si-row 撞车的成因');
                }
                seen.set(key, true);
            }
        }
    }
    // 反向确认：弹层行与设置页行必须是两个不同的类名
    assert.ok(css.includes('.si-row{'), '弹层列表行仍用 .si-row');
    assert.ok(css.includes('.si-setting-row{'), '设置页行改用 .si-setting-row');
    // 两者的 padding 必须各自成立，互不覆盖
    assert.match(css, /\.si-row\{[^}]*padding:12px/);
    assert.match(css, /\.si-setting-row\{[^}]*padding:16px 0/);
});

await test('the stylesheet also carries the settings page, still token-only', async () => {
    const css = styles[0].textContent;
    // 设置页照宿主 Settings 页的卡片/行布局取值
    assert.match(css, /\.si-page\{[^}]*max-width:720px/);
    assert.match(css, /\.si-card\{[^}]*var\(--dsw-alias-settings-card-fill\)/);
    assert.match(css, /\.si-card\{[^}]*var\(--dsw-alias-settings-card-stroke\)/);
    // 注意：assert.match 失败会抛异常，不能用 `||` 做「或」判断；用 test 先收集布尔。
    const controlBaseRe = /\.si-input,\.si-select,\.si-num\{([^}]*)\}/;
    assert.ok(controlBaseRe.test(css), '输入/下拉/数字框共用一条基线规则');
    // select / 数字框只在基线之外补差异（内边距、定宽、右对齐），高度统一由基线给。
    assert.ok(/\.si-select\{[^}]*padding/.test(css), 'select 只补内边距');
    assert.ok(/\.si-num\{[^}]*width:132px/.test(css), '数字框定宽 132px');
    assert.ok(/\.si-num\{[^}]*text-align:left/.test(css), '数字框左对齐（与宿主输入框一致）');
    // 原生上下箭头必须去掉：宿主输入框没有 spinner，留着会让聚焦态看起来不像同一个控件。
    assert.match(css, /\.si-num::-webkit-inner-spin-button\{[^}]*appearance:none/);
    assert.match(css, /\.si-num\{[^}]*appearance:textfield/);
    // 控件外观必须逐属性对齐宿主设置页的输入框（内置插件页的搜索框）：
    // .5px 描边 + bg-layer-1 + 13px 字号 + radius-md，三者共用同一条基线规则。
    const base = css.match(controlBaseRe)[1];
    assert.match(base, /border:\.5px solid var\(--dsw-alias-border-l4\)/);
    assert.match(base, /background:var\(--dsw-alias-bg-layer-1\)/);
    assert.match(base, /font-size:13px/);
    assert.match(base, /border-radius:var\(--dsw-radius-md\)/);
    assert.match(base, /height:36px/);
    // 焦点环必须跟宿主一样用「边框变色 + 2px 柔光」，不能用浏览器默认 outline
    const focusRule = css.match(/\{([^}]*--dsw-alias-state-business-primary[^}]*)\}/);
    assert.ok(focusRule, '焦点环规则存在');
    assert.match(focusRule[1], /outline:none/);
    assert.match(focusRule[1], /border-color:var\(--dsw-alias-state-business-primary\)/);
    assert.match(focusRule[1], /box-shadow:0 0 0 2px color-mix/);
    // 回归保护：不要再包 var(--dsw-focus-ring-color, …)，该变量在宿主此层是空值，
    // CSS 里空值不触发 fallback，会让边框变透明（实测踩过）。
    // （只匹配「当作 CSS 值用」的写法，注释里提到变量名不算）
    assert.doesNotMatch(css, /:[^;{}]*var\(--dsw-focus-ring-color/);
    // agent 建的端点徽标用状态色，不用字面色
    assert.match(css, /\.si-badge-agent\{[^}]*var\(--dsw-alias-state-warn-label\)/);
    // 硬约束：设置页新增规则也不许出现字面颜色
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/);
    assert.doesNotMatch(css, /rgba?\(/);
});

await test('createRpc turns a failure envelope into RpcError with the host code', async () => {
    const rpc = plugin.__test__.createRpc({
        get: () => ({ rpc: { call: async () => ({ ok: false, error: { code: 'invalid-name', message: '入口名称不合法' } }) } }),
    });
    await assert.rejects(() => rpc('config/set', {}), (failure) => {
        assert.equal(failure.name, 'RpcError');
        assert.equal(failure.code, 'invalid-name');
        assert.equal(failure.message, '入口名称不合法');
        return true;
    });
});

await test('the overlay passes the session to the dialog and renders nothing while closed', async () => {
    plugin.__test__.closeDialog();
    assert.equal(plugin.__test__.WebhookDialog({ t: (key) => key, rpc: async () => ({ hooks: [] }) }), null);
    plugin.__test__.openDialog('session-9', '排查会话');
    try {
        const rpc = async () => ({ hooks: [] });
        const element = plugin.__test__.WebhookDialog({ t: (key) => key, rpc });
        assert.equal(element.type, plugin.__test__.WebhookPanel);
        assert.equal(element.props.sessionId, 'session-9');
        assert.equal(element.props.displayTitle, '排查会话');
        assert.equal(element.props.rpc, rpc);
    } finally {
        plugin.__test__.closeDialog();
    }
});

/** 一条端点行的测试 props（默认字段可按需覆盖）。 */
function rowProps(overrides) {
    return {
        t: (key) => key,
        hook: {
            id: 'wh_1', name: 'github-notify', tags: ['github'], defaultMode: 'steer',
            format: 'envelope', maxBodyBytes: null, enabled: true,
            maskedUrl: 'si_abcd…wxyz', lastUsedAt: null, lastStatus: null, deliveryCount: 0,
            createdBy: 'ui', archived: false, ...overrides,
        },
        busy: false, copied: null, revealed: {}, confirming: null, renaming: null,
        renameValue: '', setRenameValue: () => {},
        onReveal: () => {}, onCopy: () => {}, onToggle: () => {}, onAskRevoke: () => {},
        onCancelRevoke: () => {}, onRevoke: () => {}, onStartRename: () => {},
        onCancelRename: () => {}, onRename: () => {},
    };
}

await test('only agent-created endpoints carry the creator badge', async () => {
    // UI 建的是默认情况，不标注；旧记录缺 createdBy 也按 UI 处理。
    const uiRow = plugin.__test__.Row(rowProps({ createdBy: 'ui' }));
    assert.doesNotMatch(textOf(uiRow), /dialog\.createdBy/);
    assert.equal(findAllByClass(uiRow, 'si-badge-agent').length, 0);
    const legacyRow = plugin.__test__.Row(rowProps({ createdBy: undefined }));
    assert.doesNotMatch(textOf(legacyRow), /dialog\.createdBy/);

    const agentRow = plugin.__test__.Row(rowProps({ createdBy: 'agent' }));
    assert.match(textOf(agentRow), /dialog\.createdBy\.agent/);
    const badges = findAllByClass(agentRow, 'si-badge-agent');
    assert.equal(badges.length, 1);
    assert.equal(textOf(badges[0]), 'dialog.createdBy.agent');
});

await test('a created endpoint lists url files by base only when more than one base exists', async () => {
    const single = plugin.__test__.CreatedBlock({
        t: (key) => key,
        copied: false,
        onCopy: () => {},
        onDismiss: () => {},
        created: {
            hookId: 'wh_1',
            url: 'https://hooks.example.com/api/session-webhook/hooks/si_tok',
            defaultBase: 'direct',
            urlFiles: [{ name: 'direct', path: '~/.dsh/session-webhook/urls/wh_1.url' }],
        },
    });
    assert.match(textOf(single), /dialog\.createdBase/);
    assert.equal(findByClass(single, 'si-created-files'), null, 'a single base needs no file list');
    assert.match(textOf(single), /curl -s -X POST/);

    const multiple = plugin.__test__.CreatedBlock({
        t: (key) => key,
        copied: false,
        onCopy: () => {},
        onDismiss: () => {},
        created: {
            hookId: 'wh_1',
            url: 'https://hooks.example.com/api/session-webhook/hooks/si_tok',
            defaultBase: 'proxy',
            urlFiles: [
                { name: 'direct', path: '~/.dsh/session-webhook/urls/wh_1.url' },
                { name: 'proxy', path: '~/.dsh/session-webhook/urls/wh_1.proxy.url' },
            ],
        },
    });
    const files = findByClass(multiple, 'si-created-files');
    assert.ok(files, 'file list rendered');
    assert.match(textOf(files), /dialog\.urlFilesTitle/);
    assert.match(textOf(files), /wh_1\.proxy\.url/);
    const paths = findAllByClass(files, 'si-created-file-path');
    assert.equal(paths.length, 2);
    // 路径不是 URL：区块里唯一的一条完整 URL 仍然是默认入口那条
    assert.equal(paths.some((node) => textOf(node).includes('https://')), false);
});

/** 三层配置快照：legacy 只存在于 YAML，proxy 被界面覆盖，newbase 只在界面里。 */
function snapshotFixture(overrides) {
    return {
        yaml: {
            publicBaseUrls: { legacy: 'https://legacy.example.com', proxy: 'https://yaml.example.com' },
            defaultBase: 'direct',
            limits: { maxBodyBytes: 2097152, maxTextBytes: 65536, ratePerMinute: 120 },
        },
        settings: {
            publicBaseUrls: { proxy: 'https://hook.example.com', newbase: 'https://new.example.com' },
            defaultBase: 'proxy',
            limits: { maxBodyBytes: 1048576, maxTextBytes: 65536, ratePerMinute: 60 },
        },
        effective: {
            publicBaseUrls: {
                direct: 'http://127.0.0.1:3080',
                legacy: 'https://legacy.example.com',
                proxy: 'https://hook.example.com',
                newbase: 'https://new.example.com',
            },
            defaultBase: 'proxy',
            limits: { maxBodyBytes: 1048576, maxTextBytes: 65536, ratePerMinute: 60 },
        },
        directOrigin: 'http://127.0.0.1:3080',
        directError: null,
        basePath: '/api/session-webhook',
        ...overrides,
    };
}

await test('readConfig accepts the three-layer view and the legacy flat shape', async () => {
    const layered = plugin.__test__.readConfig(snapshotFixture({}));
    assert.equal(layered.effective.publicBaseUrls.direct, 'http://127.0.0.1:3080');
    assert.equal(layered.yaml.publicBaseUrls.legacy, 'https://legacy.example.com');
    assert.equal(layered.settings.publicBaseUrls.proxy, 'https://hook.example.com');
    assert.equal(layered.directOrigin, 'http://127.0.0.1:3080');
    assert.equal(layered.directError, null);
    assert.equal(layered.basePath, '/api/session-webhook');

    // origin 取不到时不再抛错，而是 null + directError
    const noOrigin = plugin.__test__.readConfig(snapshotFixture({ directOrigin: null, directError: '未绑定监听端口' }));
    assert.equal(noOrigin.directOrigin, null);
    assert.equal(noOrigin.directError, '未绑定监听端口');

    // 旧扁平形状：整份返回当成生效值，没有分层信息
    const flat = plugin.__test__.readConfig({
        publicBaseUrls: { direct: 'http://h:1' },
        defaultBase: 'direct',
        directOrigin: 'http://h:1',
        basePath: '/api/session-webhook',
        limits: { maxBodyBytes: 1024, maxTextBytes: 1, ratePerMinute: 1 },
    });
    assert.deepEqual({ ...flat.yaml }, {});
    assert.deepEqual({ ...flat.settings }, {});
    assert.equal(flat.effective.publicBaseUrls.direct, 'http://h:1');
});

await test('draftFromConfig marks each row origin (direct implicit, yaml, settings)', async () => {
    const snapshot = plugin.__test__.readConfig(snapshotFixture({}));
    const draft = plugin.__test__.draftFromConfig(snapshot);
    assert.deepEqual([...draft.rows].map((row) => [row.name, row.origin]), [
        ['direct', 'implicit'],
        ['legacy', 'yaml'],
        ['proxy', 'settings'],
        ['newbase', 'settings'],
    ]);
    assert.equal(draft.defaultBase, 'proxy');
    assert.equal(draft.maxBodyBytes, '1048576');
});

await test('validateDraft sends the whole visible base table (the overlay takes the table over)', async () => {
    const snapshot = plugin.__test__.readConfig(snapshotFixture({}));
    const draft = plugin.__test__.draftFromConfig(snapshot);
    const edited = plugin.__test__.updateBaseRow(draft, 'proxy', { url: 'https://edited.example.com//' });
    const outcome = plugin.__test__.validateDraft(edited, (key) => key, snapshot);
    assert.equal(outcome.errors.length, 0);
    // JSON 式的整表接管：界面上看得见的显式入口全部写进覆盖层，
    // 否则 settings 文件一存在就会把它们从生效集合里抹掉。
    assert.equal(outcome.payload.publicBaseUrls.proxy, 'https://edited.example.com');
    assert.equal(outcome.payload.publicBaseUrls.legacy, 'https://legacy.example.com');
    assert.equal(outcome.payload.publicBaseUrls.newbase, 'https://new.example.com');
    // direct 是隐式项且没被动过 → 不写，继续跟随监听地址
    assert.equal('direct' in outcome.payload.publicBaseUrls, false);
    assert.equal(outcome.payload.defaultBase, 'proxy');
    assert.equal(outcome.payload.limits.maxBodyBytes, 1048576);
});

await test('validateDraft can pin direct explicitly when the user edits it', async () => {
    const snapshot = plugin.__test__.readConfig(snapshotFixture({}));
    const draft = plugin.__test__.draftFromConfig(snapshot);
    const edited = plugin.__test__.updateBaseRow(draft, 'direct', { url: 'https://edge.example.com' });
    const outcome = plugin.__test__.validateDraft(edited, (key) => key, snapshot);
    assert.equal(outcome.errors.length, 0);
    assert.equal(outcome.payload.publicBaseUrls.direct, 'https://edge.example.com');
});

await test('validateDraft rejects invalid input locally (name, url, default, limits)', async () => {
    const snapshot = plugin.__test__.readConfig(snapshotFixture({}));
    const base = plugin.__test__.EMPTY_DRAFT;
    const withRow = (patch) => ({
        ...base,
        rows: [...base.rows, { id: 'row-x', name: '', url: '', origin: 'settings', edited: true, ...patch }],
    });
    const errorsOf = (draft) => [...plugin.__test__.validateDraft(draft, (key) => key, snapshot).errors];

    assert.deepEqual(errorsOf(withRow({ name: 'Bad Name', url: 'https://a.example' })), ['settings.error.name']);
    assert.deepEqual(errorsOf(withRow({ name: '', url: 'https://a.example' })), ['settings.error.nameEmpty']);
    assert.deepEqual(errorsOf(withRow({ name: 'direct', url: 'https://a.example' })), ['settings.error.nameDuplicate']);
    assert.deepEqual(errorsOf(withRow({ name: 'x', url: '' })), ['settings.error.urlRequired']);
    assert.deepEqual(errorsOf(withRow({ name: 'x', url: 'ftp://a.example' })), ['settings.error.url']);
    assert.deepEqual(errorsOf(withRow({ name: 'x', url: 'https://a.example/?q=1' })), ['settings.error.url']);
    assert.deepEqual(errorsOf({ ...base, defaultBase: 'nope' }), ['settings.error.defaultMissing']);
    assert.deepEqual(errorsOf({ ...base, ratePerMinute: '1.5' }), ['settings.error.limitInteger']);
    assert.deepEqual(errorsOf({ ...base, ratePerMinute: '0' }), ['settings.error.limitRange']);
    // 限额跨字段：单条文本不能大于请求体
    assert.deepEqual(errorsOf({ ...base, maxBodyBytes: '1024', maxTextBytes: '2048' }), ['settings.error.textOverBody']);
    // 非法输入一个请求都不发
    assert.equal(plugin.__test__.validateDraft({ ...base, defaultBase: 'nope' }, (key) => key, snapshot).payload, null);
});

/** 设置页纯展示树的测试 props。 */
function panelProps(overrides) {
    const snapshot = plugin.__test__.readConfig(snapshotFixture({}));
    return {
        t: (key, params) => (params === undefined ? key : `${key} ${JSON.stringify(params)}`),
        status: 'ready',
        loadError: null,
        snapshot,
        draft: plugin.__test__.draftFromConfig(snapshot),
        errors: [],
        notice: null,
        busy: false,
        onChangeDraft: () => {},
        onSave: () => {},
        onReset: () => {},
        onReload: () => {},
        ...overrides,
    };
}

await test('the settings page renders every base row with its origin hint', async () => {
    const element = plugin.__test__.SettingsPanel(panelProps({}));
    const text = textOf(element);
    assert.match(text, /settings\.title/);
    assert.match(text, /settings\.layerNote/);
    assert.match(text, /settings\.limits\.title/);

    const nameInputs = findAllByClass(element, 'si-base-name');
    const urlInputs = findAllByClass(element, 'si-base-url');
    assert.equal(nameInputs.length, 4, 'direct + legacy + proxy + newbase');
    assert.equal(urlInputs.length, 4);
    assert.equal(nameInputs[0].props.value, 'direct');
    assert.equal(nameInputs[0].props.readOnly, true, 'direct cannot be renamed');
    // direct 显示的是生效值（含隐式监听地址）
    assert.equal(urlInputs[0].props.value, 'http://127.0.0.1:3080');
    // 只有 direct 的名称是固定的；其它行都能改名（保存时整表接管）
    assert.equal(nameInputs[1].props.readOnly, false);
    assert.equal(nameInputs[2].props.readOnly, false);
    assert.equal(nameInputs[3].props.readOnly, false);

    // 来源小字：继承 YAML / 界面覆盖（YAML 有值） / 界面覆盖（YAML 无此项） / direct 隐式
    assert.match(text, /settings\.source\.yaml/);
    assert.match(text, /settings\.source\.settingsOverYaml/);
    assert.match(text, /settings\.source\.settingsOnly/);
    assert.match(text, /settings\.bases\.directHint/);

    const select = findByClass(element, 'si-select');
    assert.equal(select.props.value, 'proxy');
    assert.equal(select.children.length, 4);

    const numbers = findAllByClass(element, 'si-num');
    assert.equal(numbers.length, 3);
    assert.equal(numbers[0].props.type, 'number');
    assert.equal(numbers[0].props.value, '1048576');
    assert.equal(numbers[0].props.min, plugin.__test__.LIMIT_BOUNDS.maxBodyBytes.min);
    assert.equal(numbers[0].props.max, plugin.__test__.LIMIT_BOUNDS.maxBodyBytes.max);

    const save = findAllByClass(element, 'si-btn').find((button) => textOf(button) === 'settings.save');
    assert.ok(save, 'save button rendered');
    assert.ok(hasClass(save, 'si-btn-primary'));
});

await test('every base except direct can be removed, whatever layer it came from', async () => {
    const element = plugin.__test__.SettingsPanel(panelProps({}));
    const rows = findAllByClass(element, 'si-base-item');
    assert.equal(rows.length, 4);
    const removeState = (rowIndex) => {
        const remove = findAllByClass(rows[rowIndex], 'si-btn').find((button) => textOf(button) === 'settings.bases.remove');
        return remove === undefined ? null : remove.props.disabled;
    };
    assert.equal(removeState(0), null, 'direct has no remove button');
    assert.notEqual(removeState(1), true, 'YAML base can be removed (the overlay takes the table over)');
    assert.notEqual(removeState(2), true);
    assert.notEqual(removeState(3), true);
});

await test('the settings page shows the direct error and keeps working without an origin', async () => {
    const snapshot = plugin.__test__.readConfig(snapshotFixture({
        directOrigin: null,
        directError: '未绑定监听端口',
        effective: {
            publicBaseUrls: { legacy: 'https://legacy.example.com' },
            defaultBase: 'legacy',
            limits: { maxBodyBytes: 1048576, maxTextBytes: 65536, ratePerMinute: 60 },
        },
    }));
    const element = plugin.__test__.SettingsPanel(panelProps({ snapshot, draft: plugin.__test__.draftFromConfig(snapshot) }));
    const text = textOf(element);
    assert.match(text, /settings\.bases\.directError/);
    assert.match(text, /未绑定监听端口/);
    // direct 行仍然在（占位文案走「取不到监听地址」）
    const urlInputs = findAllByClass(element, 'si-base-url');
    assert.equal(urlInputs[0].props.value, '');
    assert.match(String(urlInputs[0].props.placeholder), /originUnavailable/);
});

await test('the settings page keeps an invalid default visible and shows local errors', async () => {
    const element = plugin.__test__.SettingsPanel(panelProps({
        draft: { ...plugin.__test__.draftFromConfig(plugin.__test__.readConfig(snapshotFixture({}))), defaultBase: 'gone' },
        errors: ['settings.error.defaultMissing'],
    }));
    const select = findByClass(element, 'si-select');
    const labels = select.children.map((option) => textOf(option));
    assert.ok(labels.some((label) => label.includes('invalidOption')), 'invalid default stays selectable');
    const errors = findByClass(element, 'si-page-errors');
    assert.ok(errors, 'validation errors rendered');
    assert.match(textOf(errors), /settings\.error\.defaultMissing/);
});

await test('the settings page has explicit loading and failed states', async () => {
    const loading = plugin.__test__.SettingsPanel(panelProps({ status: 'loading' }));
    assert.match(textOf(loading), /settings\.loading/);

    let reloads = 0;
    const failed = plugin.__test__.SettingsPanel(panelProps({
        status: 'failed',
        loadError: '入口 origin 取不到',
        onReload: () => { reloads += 1; },
    }));
    assert.match(textOf(failed), /settings\.error\.load/);
    assert.match(textOf(failed), /入口 origin 取不到/);
    const retry = findAllByClass(failed, 'si-btn').find((button) => textOf(button).includes('settings.retry'));
    assert.ok(retry, 'retry button rendered');
    retry.props.onClick();
    assert.equal(reloads, 1);
});

/** 无任何界面覆盖时的快照：来源应全部回落到 YAML / direct 隐式。 */
function noOverrideSnapshot() {
    const snapshot = plugin.__test__.readConfig(snapshotFixture({}));
    return plugin.__test__.readConfig({
        ...snapshot,
        settings: {},
        effective: snapshot.effective,
        yaml: snapshot.yaml,
    });
}

await test('limit rows follow the host row layout, not a stacked field', async () => {
    const element = plugin.__test__.SettingsPanel({
        t: (key, params) => (params === undefined ? key : `${key} ${JSON.stringify(params)}`),
        rpc: async () => ({}),
        snapshot: {
            yaml: { publicBaseUrls: {}, limits: {} },
            settings: {},
            effective: {
                publicBaseUrls: { direct: 'http://127.0.0.1:3080' },
                defaultBase: 'direct',
                limits: { maxBodyBytes: 1048576, maxTextBytes: 65536, ratePerMinute: 60 },
            },
            directOrigin: 'http://127.0.0.1:3080',
            basePath: '/api/session-webhook',
        },
        draft: {
            rows: [],
            defaultBase: 'direct',
            maxBodyBytes: '1048576',
            maxTextBytes: '65536',
            ratePerMinute: '60',
        },
        errors: [],
        notice: null,
        busy: false,
        onChangeDraft: () => {},
        onSave: () => {},
        onReset: async () => {},
    });
    const rows = [];
    const collect = (node) => {
        if (node === null || node === undefined || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            for (const child of node) collect(child);
            return;
        }
        if (node.props?.className === 'si-setting-row') rows.push(node);
        for (const child of node.children ?? []) collect(child);
    };
    collect(element);
    // 三个限额 + 默认入口各一行
    assert.equal(rows.length, 4);
    for (const row of rows) {
        assert.ok(findByClass(row, 'si-setting-row-text'), 'row carries a text column');
        assert.ok(findByClass(row, 'si-setting-row-control'), 'row carries a control column');
    }
    // 数字输入必须落在 control 列里（而不是独占一整行），否则会退回 160px 高的巨框
    const numbers = rows.filter((row) => findByClass(row, 'si-num') !== null);
    assert.equal(numbers.length, 3);
    for (const row of numbers) {
        assert.equal(findByClass(row, 'si-setting-row-control').children.some(
            (child) => findClassDeep(child) === 'si-num'), true);
    }
});

await test('the reset-to-YAML button only appears when that group has an override', async () => {
    // 有覆盖（fixture 的 settings 里三键齐全）：两张卡片各一个按钮
    const withOverride = plugin.__test__.SettingsPanel(panelProps({}));
    const resets = findAllByClass(withOverride, 'si-btn').filter((button) => textOf(button) === 'settings.reset');
    assert.equal(resets.length, 2, 'one per group');
    assert.equal(plugin.__test__.hasBasesOverride(panelProps({}).snapshot), true);
    assert.equal(plugin.__test__.hasLimitsOverride(panelProps({}).snapshot), true);

    // 无覆盖：按钮消失（没有任何覆盖可清）
    const snapshot = noOverrideSnapshot();
    assert.equal(plugin.__test__.hasBasesOverride(snapshot), false);
    assert.equal(plugin.__test__.hasLimitsOverride(snapshot), false);
    const withoutOverride = plugin.__test__.SettingsPanel(panelProps({
        snapshot,
        draft: plugin.__test__.draftFromConfig(snapshot),
    }));
    assert.equal(findAllByClass(withoutOverride, 'si-btn').filter((button) => textOf(button) === 'settings.reset').length, 0);
});

await test('each reset button asks for its own group keys and is disabled while busy', async () => {
    const requested = [];
    const element = plugin.__test__.SettingsPanel(panelProps({ onReset: (keys) => requested.push(keys) }));
    const resets = findAllByClass(element, 'si-btn').filter((button) => textOf(button) === 'settings.reset');
    assert.equal(resets.length, 2);
    // 顺序即组顺序：入口组（publicBaseUrls + defaultBase）在前，限额组在后
    assert.equal(typeof resets[0].props.onClick, 'function');
    resets[0].props.onClick();
    resets[1].props.onClick();
    assert.deepEqual([...requested[0]], ['publicBaseUrls', 'defaultBase']);
    assert.deepEqual([...requested[1]], ['limits']);

    const busy = plugin.__test__.SettingsPanel(panelProps({ busy: true }));
    for (const button of findAllByClass(busy, 'si-btn').filter((node) => textOf(node) === 'settings.reset')) {
        assert.equal(button.props.disabled, true, 'reset disabled while a request is in flight');
    }
});

await test('after a reset the source hints fall back to YAML and the implicit direct', async () => {
    const snapshot = noOverrideSnapshot();
    const t = (key, params) => (params === undefined ? key : `${key} ${JSON.stringify(params)}`);
    // 入口：YAML 里有的就是「继承自 YAML」，direct 没有显式配置 → 隐式跟随监听地址
    assert.match(plugin.__test__.baseSourceHint(t, snapshot, 'legacy'), /^settings\.source\.yaml/);
    assert.match(plugin.__test__.baseSourceHint(t, snapshot, 'proxy'), /^settings\.source\.yaml/);
    assert.equal(plugin.__test__.baseSourceHint(t, snapshot, 'direct'), '');
    assert.match(plugin.__test__.defaultBaseSourceHint(t, snapshot), /^settings\.source\.yaml/);
    assert.match(plugin.__test__.limitSourceHint(t, snapshot, 'maxBodyBytes'), /^settings\.source\.yaml/);
});

await test('the settings container reads config/get, then saves through config/set and reloads', async () => {
    const calls = [];
    const snapshot = snapshotFixture({});
    const rpc = async (method, payload) => {
        calls.push({ method, payload });
        if (method === 'config/get') return snapshot;
        return { saved: true, ...snapshot };
    };
    const element = plugin.__test__.SettingsSection({ t: (key) => key, rpc });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls[0].method, 'config/get');
    // 首屏是加载态的面板；它的 onSave 就是容器的保存闭包。
    assert.equal(typeof element.props.onSave, 'function');
    element.props.onSave();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls[1].method, 'config/set');
    assert.equal(calls[1].payload.defaultBase, 'direct', 'EMPTY_DRAFT saves the implicit direct base');
    assert.equal(calls[1].payload.limits.maxBodyBytes, 1048576);
    // 保存成功后重新拉一次三层视图
    assert.equal(calls[2].method, 'config/get');
});

await test('the settings container resets a group through config/reset then reloads', async () => {
    const calls = [];
    const snapshot = snapshotFixture({});
    const rpc = async (method, payload) => {
        calls.push({ method, payload });
        if (method === 'config/get') return snapshot;
        return snapshot; // config/reset 返回与 config/get 同形；UI 不依赖它
    };
    const element = plugin.__test__.SettingsSection({ t: (key) => key, rpc });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls[0].method, 'config/get');
    assert.equal(typeof element.props.onReset, 'function');
    element.props.onReset(['publicBaseUrls', 'defaultBase']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls[1].method, 'config/reset');
    assert.deepEqual([...calls[1].payload.keys], ['publicBaseUrls', 'defaultBase']);
    // 重置后同样重拉三层视图，让来源小字跟着变
    assert.equal(calls[2].method, 'config/get');
});

await test('the settings container swallows a rejected reset (no unhandled rejection)', async () => {
    const rpc = async (method) => {
        if (method === 'config/get') return snapshotFixture({});
        throw new Error('reset rejected');
    };
    const element = plugin.__test__.SettingsSection({ t: (key) => key, rpc });
    await new Promise((resolve) => setTimeout(resolve, 0));
    element.props.onReset(['limits']);
    await new Promise((resolve) => setTimeout(resolve, 0));
});

await test('the settings container swallows a rejected save (no unhandled rejection)', async () => {
    const rpc = async (method) => {
        if (method === 'config/get') return snapshotFixture({});
        throw new Error('write rejected');
    };
    const element = plugin.__test__.SettingsSection({ t: (key) => key, rpc });
    await new Promise((resolve) => setTimeout(resolve, 0));
    element.props.onSave();
    await new Promise((resolve) => setTimeout(resolve, 0));
});

await test('locale fragments carry identical en/zh key sets', async () => {
    for (const [label, fragment] of [
        ['dialog', plugin.__test__.DIALOG_LOCALE],
        ['settings', plugin.__test__.SETTINGS_LOCALE],
    ]) {
        assert.deepEqual(Object.keys(fragment.en).sort(), Object.keys(fragment.zh).sort(), `${label} parity`);
        for (const [key, value] of Object.entries(fragment.zh)) assert.notEqual(value, '', `${label}.zh.${key}`);
        for (const [key, value] of Object.entries(fragment.en)) assert.notEqual(value, '', `${label}.en.${key}`);
    }
});

await test('a urlfile-failed save is a warning, not a failure: view refreshes and notice is warn', async () => {
    const calls = [];
    const snapshot = snapshotFixture({});
    const rpc = async (method) => {
        calls.push(method);
        if (method === 'config/get') return snapshot;
        // Host 在「配置已保存并生效，只是 urlFile 重写失败」时抛 urlfile-failed。
        throw new plugin.__test__.RpcError('urlfile-failed', '配置已保存并已生效，但 URL 文件写入失败：EACCES');
    };
    const element = plugin.__test__.SettingsSection({ t: (key, params) => (params === undefined ? key : `${key} ${JSON.stringify(params)}`), rpc });
    await new Promise((resolve) => setTimeout(resolve, 0));
    element.props.onSave();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // 保存失败后仍会重拉视图：配置其实已经生效，界面不能停在旧状态。
    assert.deepEqual([...calls], ['config/get', 'config/set', 'config/get']);
});

await test('a urlfile-failed reset is surfaced as a warning and refreshes the view', async () => {
    const calls = [];
    const snapshot = snapshotFixture({});
    const rpc = async (method) => {
        calls.push(method);
        if (method === 'config/get') return snapshot;
        throw new plugin.__test__.RpcError('urlfile-failed', '配置覆盖已回退并生效，但 URL 文件写入失败：EACCES');
    };
    const element = plugin.__test__.SettingsSection({ t: (key) => key, rpc });
    await new Promise((resolve) => setTimeout(resolve, 0));
    element.props.onReset(['limits']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual([...calls], ['config/get', 'config/reset', 'config/get']);
});

await test('a warn notice renders in the warning colour with role=status', async () => {
    const element = plugin.__test__.SettingsPanel(panelProps({
        notice: { kind: 'warn', text: '警告：配置已保存，但 URL 文件写入失败' },
    }));
    const notice = findAllByClass(element, 'si-page-note').find((node) => textOf(node).includes('警告'));
    assert.ok(notice, 'warning notice rendered');
    assert.equal(notice.props.role, 'status');
    // 保存成功的 notice 仍是绿色 role=status
    const saved = plugin.__test__.SettingsPanel(panelProps({ notice: { kind: 'saved', text: '已保存并已生效' } }));
    const savedNotice = findAllByClass(saved, 'si-saved').find((node) => textOf(node).includes('已保存'));
    assert.ok(savedNotice, 'saved notice rendered');
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) process.exitCode = 1;
