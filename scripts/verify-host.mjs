/**
 * Offline verification for the Host half.
 *
 * Runs the real `apply()` against a stub Cordis context: registration, the
 * token contract, all six target states, idempotency, rate limiting, caps, and
 * the management RPC. No dsh process, no restart, no network.
 *
 * v2 追加覆盖：三层 config 视图（yaml/settings/effective）、settings.json 持久化与
 * 「保存即生效」、命名入口与多 urlFile（含重启自愈）、createdBy 归属、三个 agent 工具
 * （参数/输出 schema/撤销权限/会话隔离）。
 *
 *   node scripts/verify-host.mjs
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { apply } from '../lib/index.js';
import { buildMessage } from '../lib/deliver.js';
import { fail } from '../lib/errors.js';
import { withToolErrors } from '../lib/tools.js';
import { HookStore } from '../lib/store.js';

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

/**
 * Minimal agent whose three inbox faces record what they received.
 *
 * `session.requestHeader()` 是投递路径真实会读的一个面（冷恢复后
 * `installSessionRoute` 用它判断模型路由是否已有人选定）。桩必须带上它，否则
 * 「已存会话被冷恢复」这条用例测的就不是投递路径，而是桩的缺字段。
 */
function makeAgent(id, state) {
    return {
        id,
        session: {
            // 真实的 Session 带 id；投影查询（stateOf(session, 'agentPreset')）要用它，
            // 缺了会让「按会话记录的 preset 恢复」这条路径在桩里永远读到空值。
            id,
            // 可以给一个带 agentPreset 的 header：用于反证「不得回落到 header」。
            requestHeader: () => (state.headers?.[id] ?? undefined),
        },
        steer(message) { state.sent.push({ id, mode: 'steer', message }); },
        followup(message) { state.sent.push({ id, mode: 'queue', message }); },
        inject(message) { state.sent.push({ id, mode: 'passive', message }); },
    };
}

/** Stub host context covering exactly the services the plugin injects. */
function makeHarness(options = {}) {
    const state = {
        routes: [],
        fetchRoutes: [],
        interceptors: [],
        effects: [],
        agents: new Map(),
        sent: [],
        resumed: [],
        stored: new Set(options.stored ?? []),
        archived: new Set(options.archived ?? []),
        persistence: options.persistence !== false,
        logs: [],
        /** 被 apply 捕获的 agent 工具定义（tools 服务桩在 register 时写入）。 */
        toolDefs: [],
        /** 被 apply 捕获的 skill 贡献（skills 服务桩在 register 时写入）。 */
        skillsRegistered: [],
        /** 当前是否让 getOrigin() 抛错（模拟监听未绑定等宿主状态）。 */
        originFails: options.originError !== undefined,
        /** 冷恢复时 setup 回调被调用的次数（宿主要在发布 agent 之前 await 它）。 */
        setupCalls: 0,
        /** 冷恢复时 agentPresets.mount 收到的 preset id（undefined = 用 profile 默认）。 */
        mountedPresets: [],
        /** 冷恢复时 setup 收到的 agentCtx 对象（断言「挂组合」发生在哪个上下文里）。 */
        setupContexts: [],
    };
    for (const [id, agent] of Object.entries(options.live ?? {})) state.agents.set(id, agent);

    const logger = {
        info: (line) => state.logs.push(line),
        warn: (line) => state.logs.push(line),
    };

    const ctx = {
        agents: {
            get: (id) => state.agents.get(id),
            resume: async ({ resumeSessionId, setup }) => {
                state.resumed.push(resumeSessionId);
                if (options.resumeError !== undefined) throw options.resumeError;
                const agent = makeAgent(resumeSessionId, state);
                // 宿主契约：setup 在铸造 agentCtx 之后、**发布 agent 之前**被 await。
                // 所以桩里 setup 必须先跑完，agent 才进 state.agents —— 顺序反了就等于
                // 没测到「组合在可见之前挂好」这个关键性质。
                if (setup !== undefined) {
                    state.setupCalls += 1;
                    const agentCtx = { __agentCtxFor: resumeSessionId };
                    state.setupContexts.push(agentCtx);
                    await setup(agentCtx, agent);
                }
                state.agents.set(resumeSessionId, agent);
                return { agent, dispose: async () => {} };
            },
        },
        webServer: {
            register: (route) => { state.routes.push(route); return () => {}; },
            getOrigin: () => {
                if (state.originFails) {
                    throw options.originError ?? new Error('webserver: origin read before the listener bound a port');
                }
                return 'http://127.0.0.1:3080';
            },
        },
        connection: {
            fetch: {
                register: (route) => {
                    state.fetchRoutes.push(route);
                    return async () => {};
                },
            },
        },
        get: (key) => {
            if (key === 'webServer') return ctx.webServer;
            if (key === 'connection') return ctx.connection;
            if (key === 'agents') return ctx.agents;
            if (key === 'sessionPersistence') {
                return state.persistence
                    ? { stat: async (id) => (state.stored.has(id) ? { header: { id } } : undefined) }
                    : undefined;
            }
            if (key === 'workspaceRegistry') {
                return { get archivedSessionIds() { return [...state.archived]; } };
            }
            if (key === 'agentPresets') {
                if (options.presets === false) return undefined;
                return {
                    mount: async (agentCtx, id) => {
                        state.mountedPresets.push({ id, agentCtx });
                        if (options.mountError !== undefined) throw options.mountError;
                        return { id: id ?? '(default)' };
                    },
                };
            }
            if (key === 'sessionProjections') {
                if (options.projections === false) return undefined;
                return {
                    stateOf: (session, key) => {
                        if (key !== 'agentPreset') return undefined;
                        // 用会话 id 查预先埋好的投影值，模拟「日志里记录的 preset」。
                        return (state.projectionsOf ?? options.projectionsOf)?.[session?.id];
                    },
                };
            }
            if (key === 'tools') {
                if (options.tools === false) return undefined;
                return {
                    register: (definition) => { state.toolDefs.push(definition); return () => {}; },
                };
            }
            if (key === 'skills') {
                if (options.skills === false) return undefined;
                return {
                    register: (skill) => { state.skillsRegistered.push(skill); return () => {}; },
                };
            }
            return undefined;
        },
        effect: (fn, label) => { state.effects.push({ label, dispose: fn() }); },
        logger: () => logger,
    };
    return { ctx, state, logger };
}

/** Fake IncomingMessage carrying an optional JSON body. */
function makeReq({ method = 'GET', url, headers = {}, body }) {
    const chunk = body === undefined ? [] : [Buffer.from(body)];
    const req = Readable.from(chunk);
    req.method = method;
    req.url = url;
    req.headers = headers;
    return req;
}

/** Fake ServerResponse capturing status, headers, and body. */
function makeRes() {
    return {
        statusCode: 0,
        headers: {},
        body: '',
        writableEnded: false,
        destroyed: false,
        writeHead(status, headers) {
            this.statusCode = status;
            this.headers = headers ?? {};
            return this;
        },
        end(text = '') {
            this.body = text;
            this.writableEnded = true;
            return this;
        },
    };
}

/** Drive one HTTP request through the registered prefix route. */
async function http(state, { method, path, body, headers = {} }) {
    const route = state.routes.find((entry) => entry.kind === 'prefix');
    assert.ok(route, 'prefix route registered');
    const res = makeRes();
    await route.handler(makeReq({
        method,
        url: path,
        body,
        headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    }), res);
    let json;
    try {
        json = JSON.parse(res.body);
    } catch {
        json = undefined;
    }
    return { status: res.statusCode, json, res };
}

/** Call one management method through the registered Fetch route. */
async function rpc(state, method, payload) {
    const route = state.fetchRoutes[0];
    assert.ok(route, 'management fetch route registered');
    assert.equal(route.path, '/api/session-webhook-rpc');
    const response = await route.fetch(new Request('http://localhost/api/session-webhook-rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            type: 'client-request', rpcId: 'rpc-1',
            method: 'session-webhook-rpc', payload: { method, payload },
        }),
    }));
    const body = await response.json();
    assert.equal(body.type, 'server-response');
    assert.equal(body.rpcId, 'rpc-1');
    return body.result;
}


/** 取一个被 apply 捕获的 agent 工具定义。 */
function toolDef(state, name) {
    const definition = state.toolDefs.find((entry) => entry.name === name);
    assert.ok(definition, `工具 ${name} 已经注册`);
    return definition;
}

/**
 * 以某个会话的身份调用工具（工具没有 sessionId 参数，session 只来自 exec.agent.id）。
 * @param state harness 状态。
 * @param name 工具名。
 * @param args 工具入参。
 * @param sessionId 调用方会话 id。
 */
async function callTool(state, name, args, sessionId = 's1') {
    return toolDef(state, name).execute(args, { agent: { id: sessionId } });
}

/**
 * 断言工具返回值满足它自己声明的 output.schema（运行时会做同一校验），
 * 并确认 render 产出非空文本。
 * @param definition defineTool 定义。
 * @param args 调用入参。
 * @param value 工具返回值。
 */
function assertToolOutput(definition, args, value) {
    const detached = JSON.parse(JSON.stringify(value));
    const violations = validateJsonSchemaValue(definition.output.schema, detached, 'value');
    assert.deepEqual(violations, [], `${definition.name} 输出不符合 output.schema：${violations.join('; ')}`);
    const content = definition.output.render(args, value);
    assert.ok(Array.isArray(content) && content.length > 0, 'render 必须返回内容块');
    assert.equal(typeof content[0].text, 'string');
    assert.ok(content[0].text.length > 0, 'render 文本不能为空');
}

/** 列目录；不存在时返回空数组。 */
async function listDir(path) {
    try {
        return (await readdir(path)).sort();
    } catch (error) {
        if (error?.code === 'ENOENT') return [];
        throw error;
    }
}

/** 从注册表文档里读某个端点的明文 token（测试要断言「tool result 不含 token」）。 */
async function tokenOf(state, hookId) {
    const document = JSON.parse(await readFile(state.storeFile, 'utf8'));
    const hook = document.hooks.find((entry) => entry.id === hookId);
    assert.ok(hook, `注册表里应该有端点 ${hookId}`);
    return hook.token;
}

/**
 * 起一个独立数据目录的 harness 并 apply（每个用例的 urlFile/settings/store 互不污染）。
 * @param directory 本次运行的临时根目录。
 * @param name 子目录名（也用来区分 storeFile）。
 * @param options 透传给 makeHarness 的桩选项；`config` 覆盖默认配置。
 */
async function startHarness(directory, name, options = {}) {
    const dir = join(directory, name);
    const storeFile = join(dir, 'hooks.json');
    const { ctx, state } = makeHarness(options);
    const defaults = {
        basePath: '/api/session-webhook',
        maxBodyBytes: 4096,
        maxTextBytes: 1024,
        ratePerMinute: 3,
    };
    await apply(ctx, { ...defaults, ...(options.config ?? {}), storeFile });
    state.dir = dir;
    state.storeFile = storeFile;
    return { ctx, state, dir };
}

async function main() {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-session-webhook-'));
    const storeFile = join(directory, 'hooks.json');
    const config = {
        basePath: '/api/session-webhook',
        maxBodyBytes: 4096,
        maxTextBytes: 1024,
        ratePerMinute: 3,
        storeFile,
    };

    try {
        const live = { s1: makeAgent('s1', { sent: [] }) };
        const { ctx, state } = makeHarness({ live, stored: ['s2', 's3'], archived: ['s3'] });
        // Re-create the live agent against the harness state so deliveries record.
        state.agents.set('s1', makeAgent('s1', state));
        // 主 harness 的数据目录（raw 载荷断言要用）。
        state.dir = directory;
        state.storeFile = storeFile;

        await test('apply registers the delivery route and the management channel', async () => {
            await apply(ctx, config);
            assert.equal(state.routes.length, 1);
            assert.deepEqual({ kind: state.routes[0].kind, path: state.routes[0].path },
                { kind: 'prefix', path: '/api/session-webhook' });
            const management = state.fetchRoutes[0];
            assert.ok(management, 'management fetch route registered');
            assert.equal(management.path, '/api/session-webhook-rpc');
            assert.deepEqual(management.methods, ['POST']);
            assert.equal(management.requestBody, 'buffered');
        });

        await test('capability table is constant and lists no stored state', async () => {
            const first = await http(state, { method: 'GET', path: '/api/session-webhook' });
            assert.equal(first.status, 200);
            assert.equal(first.json.service, 'session-webhook');
            assert.deepEqual(first.json.modes, ['steer', 'queue', 'passive']);
            assert.equal(first.json.addressing, 'url-token');
            const second = await http(state, { method: 'GET', path: '/api/session-webhook/' });
            assert.equal(second.res.statusCode, 200);
            assert.equal(second.res.body, first.res.body);
        });

        let hookId;
        let hookUrl;

        await test('create binds a 32-byte token to the session', async () => {
            const result = await rpc(state, 'hooks/create', {
                sessionId: 's1', name: 'github-notify', tags: 'github, notify',
            });
            assert.equal(result.ok, true, JSON.stringify(result));
            hookId = result.value.hook.id;
            hookUrl = result.value.url;
            assert.match(hookUrl, /^http:\/\/127\.0\.0\.1:3080\/api\/session-webhook\/hooks\/si_[A-Za-z0-9_-]{43}$/);
            assert.equal(result.value.hook.name, 'github-notify');
            assert.deepEqual(result.value.hook.tags, ['github', 'notify']);
            assert.equal(result.value.hook.maskedUrl.includes('…'), true);
            assert.equal(JSON.stringify(result.value.hook).includes(result.value.url.split('/').pop()), false);
        });

        await test('capability stays identical after a hook exists (zero enumeration)', async () => {
            const after = await http(state, { method: 'GET', path: '/api/session-webhook' });
            const probe = await http(state, { method: 'GET', path: '/api/session-webhook/hooks' });
            assert.equal(after.status, 200);
            assert.equal(after.res.body.includes('github-notify'), false);
            assert.equal(probe.status, 404);
        });

        await test('unknown token answers 404 without leaking', async () => {
            const result = await http(state, {
                method: 'POST',
                path: '/api/session-webhook/hooks/si_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                body: JSON.stringify({ text: 'hi' }),
            });
            assert.equal(result.status, 404);
            assert.equal(result.json.error.code, 'unknown-endpoint');
        });

        await test('live delivery steers with the endpoint label', async () => {
            const path = new URL(hookUrl).pathname;
            const result = await http(state, {
                method: 'POST', path, body: JSON.stringify({ text: '有 3 条新通知待处理', source: 'github-notify' }),
            });
            assert.equal(result.status, 202, JSON.stringify(result.json));
            assert.equal(result.json.ok, true);
            assert.equal(typeof result.json.deliveryId, 'string');
            await new Promise((resolve) => setTimeout(resolve, 10));
            assert.equal(state.sent.length, 1);
            assert.equal(state.sent[0].mode, 'steer');
            const text = state.sent[0].message.content[0].text;
            assert.equal(text, '[webhook: github-notify]\n有 3 条新通知待处理');
        });

        await test('the message source marks an external webhook, never the user', async () => {
            const sent = state.sent[0].message;
            assert.equal(sent.role, 'user');
            assert.equal(sent.source.kind, 'webhook');
            assert.notEqual(sent.source.kind, 'user');
            assert.equal(sent.source.provider, 'session-webhook');
            assert.equal(sent.source.form, 'notice');
            assert.equal(typeof sent.source.summary, 'string');
            assert.equal(sent.source.summary, 'github-notify: 有 3 条新通知待处理');
            assert.equal(sent.source.ruleId, hookId);
            assert.equal(sent.source.source, hookId);
            assert.match(sent.source.deliveryId, /^dl_/);
        });

        await test('a long first line keeps the notice summary inside the 120-char bound', async () => {
            const message = buildMessage(
                { id: 'wh_long', name: 'longtext' },
                `第一行${'很长'.repeat(200)}\n第二行不应进摘要`,
                'local-curl',
                'dl_long',
            );
            assert.equal(message.source.kind, 'webhook');
            assert.ok(message.source.summary.length <= 120, `summary too long: ${message.source.summary.length}`);
            assert.ok(message.source.summary.endsWith('…'), message.source.summary);
            assert.equal(message.source.summary.includes('第二行'), false);
            assert.equal(message.content[0].text.includes('第二行'), true, 'the body keeps every line');
        });

        await test('GET one endpoint describes itself without the token', async () => {
            const result = await http(state, { method: 'GET', path: new URL(hookUrl).pathname });
            assert.equal(result.status, 200);
            assert.equal(result.json.endpoint.name, 'github-notify');
            assert.equal(result.json.session.archived, false);
            assert.equal(JSON.stringify(result.json).includes('si_'), false);
        });

        await test('idempotencyKey returns the same delivery and adds no message', async () => {
            const path = new URL(hookUrl).pathname;
            const body = JSON.stringify({ text: 'dup', idempotencyKey: 'k-1' });
            const first = await http(state, { method: 'POST', path, body });
            const second = await http(state, { method: 'POST', path, body });
            assert.equal(first.status, 202);
            assert.equal(second.status, 202);
            assert.equal(second.json.deliveryId, first.json.deliveryId);
            assert.equal(second.json.duplicate, true);
            await new Promise((resolve) => setTimeout(resolve, 10));
            assert.equal(state.sent.filter((entry) => entry.message.content[0].text.endsWith('dup')).length, 1);
        });

        await test('disable answers 403 and re-enable restores delivery', async () => {
            const path = new URL(hookUrl).pathname;
            const off = await rpc(state, 'hooks/update', { hookId, enabled: false });
            assert.equal(off.ok, true);
            const denied = await http(state, { method: 'POST', path, body: JSON.stringify({ text: 'x' }) });
            assert.equal(denied.status, 403);
            assert.equal(denied.json.error.code, 'endpoint-disabled');
            const on = await rpc(state, 'hooks/update', { hookId, enabled: true });
            assert.equal(on.value.hook.enabled, true);
        });

        await test('a second endpoint in the same session is independent', async () => {
            const second = await rpc(state, 'hooks/create', { sessionId: 's1', name: 'gitlab-ci', defaultMode: 'queue' });
            assert.equal(second.ok, true);
            const list = await rpc(state, 'hooks/list', { sessionId: 's1' });
            assert.deepEqual(list.value.hooks.map((hook) => hook.name).sort(), ['github-notify', 'gitlab-ci']);
            const path = new URL(second.value.url).pathname;
            await http(state, { method: 'POST', path, body: JSON.stringify({ text: 'build failed' }) });
            await new Promise((resolve) => setTimeout(resolve, 10));
            const queued = state.sent.filter((entry) => entry.message.content[0].text.includes('build failed'));
            assert.equal(queued.length, 1);
            assert.equal(queued[0].mode, 'queue');
        });

        await test('duplicate names inside one session are rejected', async () => {
            const result = await rpc(state, 'hooks/create', { sessionId: 's1', name: 'github-notify' });
            assert.equal(result.ok, false);
            assert.equal(result.error.code, 'name-taken');
            assert.match(result.error.message, /当前会话已有名为「github-notify」的端点/);
        });

        await test('passive against a stored session is refused instead of silently parked', async () => {
            const created = await rpc(state, 'hooks/create', { sessionId: 's2', name: 'ctx-only', defaultMode: 'passive' });
            assert.equal(created.ok, true, JSON.stringify(created));
            const path = new URL(created.value.url).pathname;
            const result = await http(state, { method: 'POST', path, body: JSON.stringify({ text: 'hello' }) });
            assert.equal(result.status, 400);
            assert.equal(result.json.error.code, 'passive-requires-live');
            assert.deepEqual(state.resumed, []);
        });

        await test('cold resume mounts the preset recorded in the Session projection', async () => {
            // 会话日志里记着这个会话跑的是 preset-standard；冷恢复必须把它重新挂上，
            // 否则目标会话会用残缺组合继续跑（工具 78→50、丢 compaction）。
            const harness = makeHarness({
                stored: ['s-preset'],
                projectionsOf: { 's-preset': 'preset-standard' },
            });
            await apply(harness.ctx, { ...config, storeFile: join(directory, 'hooks-preset.json') });
            const created = await rpc(harness.state, 'hooks/create', { sessionId: 's-preset', name: 'cold' });
            assert.equal(created.ok, true, JSON.stringify(created));
            const path = new URL(created.value.url).pathname;
            const result = await http(harness.state, {
                method: 'POST', path: `${path}?wait=1`, body: JSON.stringify({ text: 'wake' }),
            });
            assert.equal(result.status, 200, JSON.stringify(result.json));
            assert.equal(result.json.resumed, true);
            // 1) setup 跑了，且发生在「agent 发布之前」（桩里 setup 早于 state.agents.set）
            assert.equal(harness.state.setupCalls, 1, 'setup 必须被调用一次');
            // 2) 挂的是投影里记录的 preset，不是 header、也不是默认值
            assert.equal(harness.state.mountedPresets.length, 1);
            assert.equal(harness.state.mountedPresets[0].id, 'preset-standard');
            // 3) 挂组合用的是 agentCtx（宿主铸造给这次恢复的那个），不是随便一个 ctx
            assert.equal(harness.state.setupContexts[0], harness.state.mountedPresets[0].agentCtx);
        });

        await test('cold resume with no recorded preset falls back to the registry default', async () => {
            // 投影为空（创建时没记 preset）→ 传 undefined 给 mount，由注册表用 profile 默认。
            // 注意：这里**不能**回头去读 header —— 那是创建时事实，会话可能已换过 preset。
            const harness = makeHarness({ stored: ['s-nopreset'] });
            await apply(harness.ctx, { ...config, storeFile: join(directory, 'hooks-nopreset.json') });
            const created = await rpc(harness.state, 'hooks/create', { sessionId: 's-nopreset', name: 'cold2' });
            assert.equal(created.ok, true, JSON.stringify(created));
            const path = new URL(created.value.url).pathname;
            const result = await http(harness.state, {
                method: 'POST', path: `${path}?wait=1`, body: JSON.stringify({ text: 'wake' }),
            });
            assert.equal(result.status, 200, JSON.stringify(result.json));
            assert.equal(harness.state.mountedPresets.length, 1);
            assert.equal(harness.state.mountedPresets[0].id, undefined);
        });

        await test('cold resume never falls back to the header when the projection is empty', async () => {
            // 证据文档 3.2 ① 的反证。关键在于**投影为空、header 有值**这个组合：
            //   · 正确实现（只读投影）→ 传 undefined，交给注册表用 profile 默认；
            //   · 错误实现（`stateOf() ?? header`）→ 传 header 的旧值，静默挂错组合。
            // 若把两边都设成有值，`??` 永远不触发，测试就没有牙。
            const harness = makeHarness({ stored: ['s-swapped'] });
            harness.state.headers = { 's-swapped': { agentPreset: 'preset-OLD' } };
            harness.state.projectionsOf = {};   // 投影为空（会话没记过 preset）
            await apply(harness.ctx, { ...config, storeFile: join(directory, 'hooks-swapped.json') });
            const created = await rpc(harness.state, 'hooks/create', { sessionId: 's-swapped', name: 'cold5' });
            assert.equal(created.ok, true, JSON.stringify(created));
            const path = new URL(created.value.url).pathname;
            const result = await http(harness.state, {
                method: 'POST', path: `${path}?wait=1`, body: JSON.stringify({ text: 'wake' }),
            });
            assert.equal(result.status, 200, JSON.stringify(result.json));
            assert.equal(harness.state.mountedPresets.length, 1);
            assert.equal(harness.state.mountedPresets[0].id, undefined,
                '投影为空时必须交给注册表默认值，绝不能回落到 header（header 是创建时事实，'
                + '会话可能在 blank 期换过 preset，回落会静默挂错组合）');
        });

        await test('cold resume without agentPresets fails loud instead of returning a degraded agent', async () => {
            // 反例（证据文档第 4 节第 4 条）：profile 没组合 preset 注册表时，冷恢复必须显式失败。
            // 静默返回一个无 preset 的 agent 就是事故成因：它拿到残缺工具集，且自己修不好。
            const harness = makeHarness({ stored: ['s-no-registry'], presets: false });
            await apply(harness.ctx, { ...config, storeFile: join(directory, 'hooks-noreg.json') });
            const created = await rpc(harness.state, 'hooks/create', { sessionId: 's-no-registry', name: 'cold3' });
            assert.equal(created.ok, true, JSON.stringify(created));
            const path = new URL(created.value.url).pathname;
            const result = await http(harness.state, {
                method: 'POST', path: `${path}?wait=1`, body: JSON.stringify({ text: 'wake' }),
            });
            assert.equal(result.status, 409, JSON.stringify(result.json));
            assert.equal(result.json.error.code, 'preset-unavailable');
            // 关键：agent 没有被发布，也没有任何投递落到一个「半成品」agent 上
            assert.equal(harness.state.agents.has('s-no-registry'), false);
            assert.equal(harness.state.sent.length, 0);
        });

        await test('cold resume without sessionProjections fails loud too', async () => {
            const harness = makeHarness({ stored: ['s-no-proj'], projections: false });
            await apply(harness.ctx, { ...config, storeFile: join(directory, 'hooks-noproj.json') });
            const created = await rpc(harness.state, 'hooks/create', { sessionId: 's-no-proj', name: 'cold4' });
            assert.equal(created.ok, true, JSON.stringify(created));
            const path = new URL(created.value.url).pathname;
            const result = await http(harness.state, {
                method: 'POST', path: `${path}?wait=1`, body: JSON.stringify({ text: 'wake' }),
            });
            assert.equal(result.status, 409, JSON.stringify(result.json));
            assert.equal(result.json.error.code, 'preset-unavailable');
            assert.equal(harness.state.sent.length, 0);
        });

        await test('live sessions never touch the preset registry (no cold resume)', async () => {
            // 只给活会话投递的场景不该依赖 preset：这条守住「服务不进 inject」的决定。
            const liveAgent = makeAgent('s-live', { sent: [] });
            const harness = makeHarness({ live: { 's-live': liveAgent }, presets: false });
            await apply(harness.ctx, { ...config, storeFile: join(directory, 'hooks-live.json') });
            const created = await rpc(harness.state, 'hooks/create', { sessionId: 's-live', name: 'live' });
            assert.equal(created.ok, true, JSON.stringify(created));
            const path = new URL(created.value.url).pathname;
            const result = await http(harness.state, {
                method: 'POST', path, body: JSON.stringify({ text: 'ping' }),
            });
            assert.equal(result.status, 202, JSON.stringify(result.json));
            assert.equal(harness.state.setupCalls, 0);
            assert.equal(harness.state.mountedPresets.length, 0);
        });

        await test('stored session is cold-resumed and reports resumed:true on ?wait=1', async () => {
            const created = await rpc(state, 'hooks/create', { sessionId: 's2', name: 'resume-me' });
            const path = new URL(created.value.url).pathname;
            const result = await http(state, {
                method: 'POST', path: `${path}?wait=1`, body: JSON.stringify({ text: 'wake up' }),
            });
            assert.equal(result.status, 200, JSON.stringify(result.json));
            assert.equal(result.json.resumed, true);
            assert.deepEqual(state.resumed, ['s2']);
            const delivered = state.sent.filter((entry) => entry.message.content[0].text.includes('wake up'));
            assert.equal(delivered.length, 1);
        });

        await test('archived session answers 409 and never resumes', async () => {
            const created = await rpc(state, 'hooks/create', { sessionId: 's3', name: 'archived' });
            const path = new URL(created.value.url).pathname;
            const before = state.resumed.length;
            const result = await http(state, { method: 'POST', path, body: JSON.stringify({ text: 'x' }) });
            assert.equal(result.status, 409);
            assert.equal(result.json.error.code, 'session-archived');
            assert.equal(state.resumed.length, before);
        });

        await test('a deleted session answers 404 unknown-session', async () => {
            const created = await rpc(state, 'hooks/create', { sessionId: 's2', name: 'gone' });
            const path = new URL(created.value.url).pathname;
            state.stored.delete('s2');
            state.agents.delete('s2');
            const result = await http(state, { method: 'POST', path, body: JSON.stringify({ text: 'x' }) });
            assert.equal(result.status, 404);
            assert.equal(result.json.error.code, 'unknown-session');
            state.stored.add('s2');
        });

        await test('a resume rejection maps to a typed 409', async () => {
            const broken = makeHarness({ stored: ['s9'], resumeError: Object.assign(new Error('already owned by another process'), { name: 'SessionAlreadyOwnedError' }) });
            await apply(broken.ctx, { ...config, storeFile: join(directory, 'hooks-busy.json') });
            const created = await rpc(broken.state, 'hooks/create', { sessionId: 's9', name: 'busy' });
            const path = new URL(created.value.url).pathname;
            const result = await http(broken.state, { method: 'POST', path: `${path}?wait=1`, body: JSON.stringify({ text: 'x' }) });
            assert.equal(result.status, 409);
            assert.equal(result.json.error.code, 'session-busy');
        });

        await test('rate limit answers 429 with a retry hint', async () => {
            const created = await rpc(state, 'hooks/create', { sessionId: 's1', name: 'burst' });
            const path = new URL(created.value.url).pathname;
            const codes = [];
            for (let index = 0; index < 4; index += 1) {
                const result = await http(state, { method: 'POST', path, body: JSON.stringify({ text: `n${index}` }) });
                codes.push(result.status);
            }
            assert.deepEqual(codes.slice(0, 3), [202, 202, 202]);
            assert.equal(codes[3], 429);
        });

        await test('oversized text and body are refused', async () => {
            const created = await rpc(state, 'hooks/create', { sessionId: 's1', name: 'big' });
            const path = new URL(created.value.url).pathname;
            const longText = await http(state, {
                method: 'POST', path, body: JSON.stringify({ text: 'x'.repeat(2048) }),
            });
            assert.equal(longText.status, 413);
            const hugeBody = await http(state, {
                method: 'POST', path, body: JSON.stringify({ text: 'ok', pad: 'x'.repeat(8192) }),
            });
            assert.equal(hugeBody.status, 413);
        });

        await test('non-object and non-JSON bodies are refused', async () => {
            const created = await rpc(state, 'hooks/create', { sessionId: 's1', name: 'shape' });
            const path = new URL(created.value.url).pathname;
            const arrayBody = await http(state, { method: 'POST', path, body: '[]' });
            assert.equal(arrayBody.status, 400);
            assert.equal(arrayBody.json.error.message, '请求体必须是 JSON 对象');
            const notJson = await http(state, {
                method: 'POST', path, headers: { 'content-type': 'text/plain' }, body: 'x',
            });
            assert.equal(notJson.status, 415);
            assert.match(notJson.json.error.message, /content-type 必须是 application\/json/);
        });

        await test('reveal returns the stored URL and revoke kills it', async () => {
            const created = await rpc(state, 'hooks/create', { sessionId: 's1', name: 'temp' });
            const revealed = await rpc(state, 'hooks/reveal', { hookId: created.value.hook.id });
            assert.equal(revealed.value.url, created.value.url);
            const revoked = await rpc(state, 'hooks/revoke', { hookId: created.value.hook.id });
            assert.equal(revoked.value.revoked, true);
            const after = await http(state, { method: 'GET', path: new URL(created.value.url).pathname });
            assert.equal(after.status, 404);
            const revealAfter = await rpc(state, 'hooks/reveal', { hookId: created.value.hook.id });
            assert.equal(revealAfter.ok, false);
            assert.equal(revealAfter.error.code, 'unknown-endpoint');
        });

        await test('unknown management method answers a typed failure', async () => {
            const result = await rpc(state, 'hooks/nope', {});
            assert.equal(result.ok, false);
            assert.equal(result.error.code, 'unknown-method');
        });

        await test('the registry survives a reload and keeps mode 600', async () => {
            const reloaded = new HookStore({ file: storeFile });
            await reloaded.load();
            const names = reloaded.list('s1').map((hook) => hook.name).sort();
            assert.ok(names.includes('github-notify'));
            assert.ok(names.includes('gitlab-ci'));
            const info = await stat(storeFile);
            assert.equal((info.mode & 0o777).toString(8), '600');
            const document = JSON.parse(await readFile(storeFile, 'utf8'));
            assert.equal(document.version, 1);
        });

        await test('malformed store fails loudly instead of starting empty', async () => {
            const brokenFile = join(directory, 'broken.json');
            const { writeFile } = await import('node:fs/promises');
            await writeFile(brokenFile, '{"version":99}');
            const store = new HookStore({ file: brokenFile });
            await assert.rejects(async () => store.load(), /形状不受支持/);
        });

        await test('apply refuses to start without the required services', async () => {
            for (const missing of ['webServer', 'connection', 'agents']) {
                const { ctx: broken } = makeHarness({});
                delete broken[missing];
                await assert.rejects(async () => apply(broken, config), TypeError);
            }
        });

        await test('the capability route rejects non-GET methods', async () => {
            const result = await http(state, { method: 'POST', path: '/api/session-webhook', body: '{}' });
            assert.equal(result.status, 405);
            assert.equal(result.res.headers.allow, 'GET');
            assert.equal(result.json.error.message, '方法不允许');
        });

        // ── v2：命名入口 / settings.json 三层视图 / urlFile / createdBy / agent 工具 ──

        await test('config/get 返回三层视图（yaml / settings / effective）', async () => {
            const { state } = await startHarness(directory, 'cfg-get');
            const result = await rpc(state, 'config/get', {});
            assert.equal(result.ok, true, JSON.stringify(result));
            const view = result.value;
            assert.deepEqual(view.settings, {});
            assert.equal('publicBaseUrls' in view.yaml, false);
            assert.equal('defaultBase' in view.yaml, false);
            assert.deepEqual(view.yaml.limits, { maxBodyBytes: 4096, maxTextBytes: 1024, ratePerMinute: 3 });
            assert.equal(view.directOrigin, 'http://127.0.0.1:3080');
            assert.equal('directError' in view, false);
            assert.equal(view.basePath, '/api/session-webhook');
            assert.deepEqual(view.effective.publicBaseUrls, { direct: 'http://127.0.0.1:3080' });
            assert.equal(view.effective.defaultBase, 'direct');
            assert.deepEqual(view.effective.limits, { maxBodyBytes: 4096, maxTextBytes: 1024, ratePerMinute: 3 });
        });

        await test('config/set 保存 settings.json 并立即生效（入口 / 限额 / urlFile）', async () => {
            const { state, dir } = await startHarness(directory, 'cfg-set');
            state.agents.set('sc', makeAgent('sc', state));
            const created = await rpc(state, 'hooks/create', { sessionId: 'sc', name: 'before' });
            assert.equal(created.ok, true, JSON.stringify(created));
            const hookId = created.value.hook.id;
            const token = await tokenOf(state, hookId);
            const before = await http(state, { method: 'GET', path: '/api/session-webhook' });
            assert.deepEqual(before.json.limits, { bodyBytes: 4096, textBytes: 1024, ratePerMinute: 3 });

            const saved = await rpc(state, 'config/set', {
                publicBaseUrls: { proxy: 'https://dsh.example/dsh/' },
                defaultBase: 'proxy',
                limits: { maxBodyBytes: 8192, maxTextBytes: 8, ratePerMinute: 100 },
            });
            assert.equal(saved.ok, true, JSON.stringify(saved));
            assert.equal(saved.value.saved, true);
            assert.deepEqual(saved.value.settings, {
                publicBaseUrls: { proxy: 'https://dsh.example/dsh' },
                defaultBase: 'proxy',
                limits: { maxBodyBytes: 8192, maxTextBytes: 8, ratePerMinute: 100 },
            });
            assert.deepEqual(saved.value.yaml.limits, { maxBodyBytes: 4096, maxTextBytes: 1024, ratePerMinute: 3 });
            assert.deepEqual(saved.value.effective.publicBaseUrls, {
                direct: 'http://127.0.0.1:3080',
                proxy: 'https://dsh.example/dsh',
            });
            assert.equal(saved.value.effective.defaultBase, 'proxy');

            // settings.json 落盘（0600、version 1）
            const settingsPath = join(dir, 'settings.json');
            assert.equal(((await stat(settingsPath)).mode & 0o777).toString(8), '600');
            const document = JSON.parse(await readFile(settingsPath, 'utf8'));
            assert.equal(document.version, 1);
            assert.equal(document.defaultBase, 'proxy');

            // urlFile 立即按新入口重写：default 入口（proxy）用短名
            const urlsDir = join(dir, 'urls');
            assert.deepEqual(await listDir(urlsDir), [`${hookId}.direct.url`, `${hookId}.url`].sort());
            assert.equal((await readFile(join(urlsDir, `${hookId}.url`), 'utf8')).trim(),
                `https://dsh.example/dsh/api/session-webhook/hooks/${token}`);
            assert.equal((await readFile(join(urlsDir, `${hookId}.direct.url`), 'utf8')).trim(),
                `http://127.0.0.1:3080/api/session-webhook/hooks/${token}`);

            // 新端点用新默认入口；reveal 也回新默认入口
            const after = await rpc(state, 'hooks/create', { sessionId: 'sc', name: 'after' });
            assert.equal(after.ok, true, JSON.stringify(after));
            assert.match(after.value.url, /^https:\/\/dsh\.example\/dsh\/api\/session-webhook\/hooks\/si_/);
            assert.equal(after.value.defaultBase, 'proxy');
            assert.deepEqual(Object.keys(after.value.urlFiles).sort(), ['direct', 'proxy']);
            const revealed = await rpc(state, 'hooks/reveal', { hookId });
            assert.equal(revealed.value.url, `https://dsh.example/dsh/api/session-webhook/hooks/${token}`);

            // 限额立即生效（投递 handler 已重建）：text 上限降到 8 字节
            const path = new URL(created.value.url).pathname;
            const tooLong = await http(state, { method: 'POST', path, body: JSON.stringify({ text: 'x'.repeat(20) }) });
            assert.equal(tooLong.status, 413);
            const accepted = await http(state, { method: 'POST', path, body: JSON.stringify({ text: 'ok' }) });
            assert.equal(accepted.status, 202, JSON.stringify(accepted.json));
            const capability = await http(state, { method: 'GET', path: '/api/session-webhook' });
            assert.deepEqual(capability.json.limits, { bodyBytes: 8192, textBytes: 8, ratePerMinute: 100 });

            // 再改一次限额（rate 1）：新 handler 自带新限流器
            const limited = await rpc(state, 'config/set', {
                publicBaseUrls: { proxy: 'https://dsh.example/dsh' },
                defaultBase: 'proxy',
                limits: { maxBodyBytes: 8192, maxTextBytes: 8, ratePerMinute: 1 },
            });
            assert.equal(limited.ok, true, JSON.stringify(limited));
            const first = await http(state, { method: 'POST', path, body: JSON.stringify({ text: 'ok' }) });
            const second = await http(state, { method: 'POST', path, body: JSON.stringify({ text: 'ok' }) });
            assert.equal(first.status, 202, JSON.stringify(first.json));
            assert.equal(second.status, 429);
        });

        await test('config/set 拒绝非法输入并给出可映射的中文 code', async () => {
            const { state, dir } = await startHarness(directory, 'cfg-invalid');
            const cases = [
                [{ publicBaseUrls: { PROXY: 'https://edge.example' } }, 'invalid-name'],
                [{ publicBaseUrls: { proxy: 'https://edge.example?x=1' } }, 'invalid-url'],
                [{ publicBaseUrls: { proxy: 'ftp://edge.example' } }, 'invalid-url'],
                [{ publicBaseUrls: { proxy: 'https://edge.example' }, defaultBase: 'nope' }, 'unknown-base'],
                [{ limits: { maxBodyBytes: 1, maxTextBytes: 1, ratePerMinute: 1 } }, 'invalid-limit'],
                [{ limits: { maxBodyBytes: 4096, maxTextBytes: 8192, ratePerMinute: 1 } }, 'invalid-limit'],
                [{ limits: { maxBodyBytes: 4096 } }, 'invalid-limit'],
            ];
            for (const [payload, code] of cases) {
                const result = await rpc(state, 'config/set', payload);
                assert.equal(result.ok, false, JSON.stringify(payload));
                assert.equal(result.error.code, code, JSON.stringify({ payload, error: result.error }));
                assert.equal(typeof result.error.message, 'string');
            }
            // 全部失败时不应该写出 settings.json（校验失败不落盘）
            await assert.rejects(async () => stat(join(dir, 'settings.json')));
        });

        await test('direct origin 取不到：config/get 回 null+directError 不抛错，config/set 仍可保存', async () => {
            const { state, dir } = await startHarness(directory, 'cfg-origin');
            state.agents.set('so', makeAgent('so', state));
            const created = await rpc(state, 'hooks/create', { sessionId: 'so', name: 'origin-probe' });
            assert.equal(created.ok, true, JSON.stringify(created));
            const hookId = created.value.hook.id;
            const filesBefore = await listDir(join(dir, 'urls'));

            state.originFails = true;
            const view = await rpc(state, 'config/get', {});
            assert.equal(view.ok, true, JSON.stringify(view));
            assert.equal(view.value.directOrigin, null);
            assert.match(view.value.directError, /origin/);
            // 没有显式 direct 时，effective 里就无法包含 direct
            assert.deepEqual(view.value.effective.publicBaseUrls, {});

            const saved = await rpc(state, 'config/set', {
                publicBaseUrls: {},
                defaultBase: 'direct',
                limits: { maxBodyBytes: 4096, maxTextBytes: 1024, ratePerMinute: 3 },
            });
            assert.equal(saved.ok, true, JSON.stringify(saved));
            assert.equal(saved.value.saved, true);
            assert.equal(saved.value.directOrigin, null);
            // urlFile 保持原样（没写坏），只是没重写
            assert.deepEqual(await listDir(join(dir, 'urls')), filesBefore);

            // 需要 URL 的操作明确报错，绝不产出相对路径
            const probe = await rpc(state, 'hooks/create', { sessionId: 'so', name: 'needs-origin' });
            assert.equal(probe.ok, false);
            assert.equal(probe.error.code, 'direct-origin-unavailable');
            assert.equal((await rpc(state, 'hooks/reveal', { hookId })).error.code, 'direct-origin-unavailable');

            // origin 恢复后同一端点照旧可用
            state.originFails = false;
            const back = await rpc(state, 'hooks/reveal', { hookId });
            assert.equal(back.ok, true);
            assert.match(back.value.url, /^http:\/\/127\.0\.0\.1:3080\/api\/session-webhook\/hooks\/si_/);
        });

        await test('YAML 配置层非法 / origin 不可用时 apply 启动即失败（fail-loud）', async () => {
            const badUrl = makeHarness({});
            await assert.rejects(
                apply(badUrl.ctx, {
                    ...config, storeFile: join(directory, 'fail-layer', 'hooks.json'),
                    publicBaseUrls: { edge: 'ftp://edge.example' },
                }),
                (error) => error?.code === 'invalid-url');
            const badDefault = makeHarness({});
            await assert.rejects(
                apply(badDefault.ctx, {
                    ...config,
                    storeFile: join(directory, 'fail-default', 'hooks.json'),
                    publicBaseUrls: { edge: 'https://edge.example' },
                    defaultBase: 'missing',
                }),
                (error) => error?.code === 'unknown-base');
            // 已有端点时必须重写 urlFile：origin 取不到就 fail-loud（空表时无需 origin，允许起来）
            const seeded = await startHarness(directory, 'fail-origin');
            seeded.state.agents.set('sf', makeAgent('sf', seeded.state));
            const seededHook = await rpc(seeded.state, 'hooks/create', { sessionId: 'sf', name: 'seed' });
            assert.equal(seededHook.ok, true, JSON.stringify(seededHook));
            const noOrigin = makeHarness({ originError: new Error('webserver: origin read before the listener bound a port') });
            await assert.rejects(
                apply(noOrigin.ctx, { ...config, storeFile: join(directory, 'fail-origin', 'hooks.json') }),
                (error) => error?.code === 'direct-origin-unavailable');
        });

        await test('urlFile：多入口文件名/内容/权限，重启按当前入口集合自愈', async () => {
            const { state, dir } = await startHarness(directory, 'urlfile', {
                config: { publicBaseUrls: { proxy: 'https://dsh.example/dsh' }, defaultBase: 'proxy' },
            });
            state.agents.set('su', makeAgent('su', state));
            const created = await rpc(state, 'hooks/create', { sessionId: 'su', name: 'poller' });
            assert.equal(created.ok, true, JSON.stringify(created));
            const hookId = created.value.hook.id;
            const token = await tokenOf(state, hookId);
            const urlsDir = join(dir, 'urls');
            assert.deepEqual(await listDir(urlsDir), [`${hookId}.direct.url`, `${hookId}.url`].sort());
            assert.equal((await readFile(join(urlsDir, `${hookId}.url`), 'utf8')).trim(),
                `https://dsh.example/dsh/api/session-webhook/hooks/${token}`);
            assert.equal((await readFile(join(urlsDir, `${hookId}.direct.url`), 'utf8')).trim(),
                `http://127.0.0.1:3080/api/session-webhook/hooks/${token}`);
            assert.equal(((await stat(urlsDir)).mode & 0o777).toString(8), '700');
            for (const name of await listDir(urlsDir)) {
                assert.equal(((await stat(join(urlsDir, name))).mode & 0o777).toString(8), '600', `${name} 权限`);
            }

            // 陈旧文件：已删入口 + 已不存在端点 —— 下一次 apply 全量重写时清掉
            await writeFile(join(urlsDir, `${hookId}.obsolete.url`), 'https://stale.example\n');
            await writeFile(join(urlsDir, 'wh_gone.url'), 'https://stale.example\n');
            const restarted = makeHarness({});
            await apply(restarted.ctx, { ...config, storeFile: join(dir, 'hooks.json') });
            assert.deepEqual(await listDir(urlsDir), [`${hookId}.url`]);
            assert.equal((await readFile(join(urlsDir, `${hookId}.url`), 'utf8')).trim(),
                `http://127.0.0.1:3080/api/session-webhook/hooks/${token}`);
        });

        await test('UI 撤销端点会删除该端点的全部 urlFile', async () => {
            const { state, dir } = await startHarness(directory, 'revoke-files', {
                config: { publicBaseUrls: { proxy: 'https://dsh.example/dsh' }, defaultBase: 'proxy' },
            });
            state.agents.set('sr', makeAgent('sr', state));
            const created = await rpc(state, 'hooks/create', { sessionId: 'sr', name: 'revoke-me' });
            const hookId = created.value.hook.id;
            assert.equal((await listDir(join(dir, 'urls'))).length, 2);
            const revoked = await rpc(state, 'hooks/revoke', { hookId });
            assert.equal(revoked.value.revoked, true);
            assert.deepEqual(await listDir(join(dir, 'urls')), []);
        });

        await test('createdBy：UI 建 → ui、工具建 → agent、存量缺字段按 ui', async () => {
            const { state } = await startHarness(directory, 'created-by');
            state.agents.set('s1', makeAgent('s1', state));
            const uiMade = await rpc(state, 'hooks/create', { sessionId: 's1', name: 'ui-made' });
            assert.equal(uiMade.value.hook.createdBy, 'ui');
            const agentMade = await callTool(state, 'session_webhook_create', { name: 'agent-made' });
            assert.equal(agentMade.created, true);
            const list = await rpc(state, 'hooks/list', { sessionId: 's1' });
            const byName = Object.fromEntries(list.value.hooks.map((hook) => [hook.name, hook.createdBy]));
            assert.deepEqual(byName, { 'ui-made': 'ui', 'agent-made': 'agent' });

            // 存量记录没有 createdBy：load 时归一成 'ui'，撤销权限判定不会误判成 agent
            const legacyFile = join(directory, 'legacy', 'hooks.json');
            await mkdir(join(directory, 'legacy'), { recursive: true });
            await writeFile(legacyFile, JSON.stringify({
                version: 1,
                hooks: [{
                    id: 'wh_legacy', sessionId: 's1', name: 'old', tags: [],
                    token: `si_${'a'.repeat(43)}`, defaultMode: 'steer', enabled: true,
                    createdAt: '2026-01-01T00:00:00.000Z',
                }],
            }));
            const reloaded = new HookStore({ file: legacyFile });
            await reloaded.load();
            assert.equal(reloaded.get('wh_legacy').createdBy, 'ui');
        });

        await test('工具 create：只回 maskedUrl 与 urlFile 路径，完整 URL/token 不进结果', async () => {
            const { state } = await startHarness(directory, 'tool-create');
            state.agents.set('s1', makeAgent('s1', state));
            const definition = toolDef(state, 'session_webhook_create');
            const value = await callTool(state, 'session_webhook_create', {
                name: 'ci', tags: ['ci', 'build'], mode: 'queue',
            });
            assertToolOutput(definition, { name: 'ci' }, value);
            assert.equal(value.created, true);
            assert.equal(value.endpoint.sessionId, 's1');
            assert.equal(value.endpoint.name, 'ci');
            assert.equal(value.endpoint.mode, 'queue');
            assert.deepEqual(value.endpoint.tags, ['ci', 'build']);
            assert.equal(value.endpoint.enabled, true);
            assert.equal(value.defaultBase, 'direct');
            assert.ok(value.endpoint.maskedUrl.includes('…'));
            assert.deepEqual(Object.keys(value.urlFiles), ['direct']);
            const token = await tokenOf(state, value.endpoint.id);
            const serialized = JSON.stringify(value);
            assert.equal(serialized.includes(token), false, 'token 不能进 tool result');
            assert.equal(serialized.includes('http://'), false, '完整 URL 不能进 tool result');
        });

        await test('工具 create：同名报 name-taken（带 id/maskedUrl），reuse:true 复用且不改配置', async () => {
            const { state } = await startHarness(directory, 'tool-reuse');
            state.agents.set('s1', makeAgent('s1', state));
            const first = await callTool(state, 'session_webhook_create', { name: 'dup' });
            await assert.rejects(
                callTool(state, 'session_webhook_create', { name: 'dup' }),
                (error) => {
                    assert.equal(error.code, 'name-taken');
                    assert.match(error.message, /^\[name-taken\] /);
                    // details 不会进模型上下文，所以必须进 message 文本
                    assert.ok(error.message.includes(first.endpoint.id), 'details.hookId 必须出现在 message 里');
                    assert.ok(error.message.includes(first.endpoint.maskedUrl), 'details.maskedUrl 必须出现在 message 里');
                    assert.match(error.message, /reuse: true/);
                    return true;
                });
            const reused = await callTool(state, 'session_webhook_create', { name: 'dup', reuse: true });
            assert.equal(reused.created, false);
            assert.equal(reused.endpoint.id, first.endpoint.id);
            assert.equal(reused.endpoint.mode, 'steer');
            const list = await callTool(state, 'session_webhook_list', {});
            const listed = list.endpoints.find((endpoint) => endpoint.id === first.endpoint.id);
            assert.equal(listed.createdBy, 'agent');
        });

        await test('工具 list：列出本会话全部端点（含 UI 建）与使用统计，不含别的会话', async () => {
            const { state } = await startHarness(directory, 'tool-list', { stored: ['s2'] });
            state.agents.set('s1', makeAgent('s1', state));
            const uiMade = await rpc(state, 'hooks/create', { sessionId: 's1', name: 'from-ui' });
            assert.equal(uiMade.ok, true, JSON.stringify(uiMade));
            const agentMade = await callTool(state, 'session_webhook_create', { name: 'from-agent' });
            const otherSession = await rpc(state, 'hooks/create', { sessionId: 's2', name: 'other-session' });
            assert.equal(otherSession.ok, true, JSON.stringify(otherSession));

            // 给 agent 端点投递一次，让使用统计列有值
            const targetUrl = (await readFile(agentMade.urlFiles.direct, 'utf8')).trim();
            const delivered = await http(state, {
                method: 'POST', path: new URL(targetUrl).pathname, body: JSON.stringify({ text: '统计一下' }),
            });
            assert.equal(delivered.status, 202, JSON.stringify(delivered.json));
            await new Promise((resolve) => setTimeout(resolve, 20));

            const definition = toolDef(state, 'session_webhook_list');
            const value = await callTool(state, 'session_webhook_list', {});
            assertToolOutput(definition, {}, value);
            assert.deepEqual(value.endpoints.map((endpoint) => endpoint.name).sort(), ['from-agent', 'from-ui']);
            const byName = Object.fromEntries(value.endpoints.map((endpoint) => [endpoint.name, endpoint]));
            assert.equal(byName['from-ui'].createdBy, 'ui');
            assert.equal(byName['from-agent'].createdBy, 'agent');
            assert.equal(byName['from-agent'].deliveryCount, 1);
            assert.equal(byName['from-agent'].lastStatus, 'delivered');
            assert.equal(typeof byName['from-agent'].lastUsedAt, 'string');
            assert.deepEqual(Object.keys(byName['from-agent'].urlFiles), ['direct']);
            assert.equal(value.endpoints.some((endpoint) => endpoint.name === 'other-session'), false);
        });

        await test('工具 revoke：UI 建的报 ui-owned-endpoint；agent 建的删除后 URL 404、urlFile 消失', async () => {
            const { state, dir } = await startHarness(directory, 'tool-revoke');
            state.agents.set('s1', makeAgent('s1', state));
            const uiMade = await rpc(state, 'hooks/create', { sessionId: 's1', name: 'ui-owned' });
            assert.equal(uiMade.ok, true, JSON.stringify(uiMade));
            const agentMade = await callTool(state, 'session_webhook_create', { name: 'agent-owned' });
            const targetUrl = (await readFile(agentMade.urlFiles.direct, 'utf8')).trim();

            await assert.rejects(
                callTool(state, 'session_webhook_revoke', { name: 'ui-owned' }),
                (error) => {
                    assert.equal(error.code, 'ui-owned-endpoint');
                    assert.match(error.message, /^\[ui-owned-endpoint\] /);
                    assert.match(error.message, /界面/);
                    return true;
                });
            const stillThere = await rpc(state, 'hooks/list', { sessionId: 's1' });
            assert.ok(stillThere.value.hooks.some((hook) => hook.id === uiMade.value.hook.id));

            const definition = toolDef(state, 'session_webhook_revoke');
            const revoked = await callTool(state, 'session_webhook_revoke', { name: 'agent-owned' });
            assertToolOutput(definition, { name: 'agent-owned' }, revoked);
            assert.equal(revoked.revoked, true);
            assert.equal(revoked.id, agentMade.endpoint.id);

            const after = await http(state, { method: 'GET', path: new URL(targetUrl).pathname });
            assert.equal(after.status, 404);
            assert.equal(after.json.error.code, 'unknown-endpoint');
            assert.equal((await listDir(join(dir, 'urls'))).some((name) => name.startsWith(agentMade.endpoint.id)), false);
        });

        await test('工具 revoke：id/name 互斥校验、跨会话与无 agent 上下文明确报错', async () => {
            const { state } = await startHarness(directory, 'tool-selector', { stored: ['s2'] });
            state.agents.set('s1', makeAgent('s1', state));
            const mine = await callTool(state, 'session_webhook_create', { name: 'mine' });
            const other = await rpc(state, 'hooks/create', { sessionId: 's2', name: 'theirs' });
            assert.equal(other.ok, true, JSON.stringify(other));
            await assert.rejects(
                callTool(state, 'session_webhook_revoke', {}),
                (error) => error.code === 'bad-request' && /^\[bad-request\] /.test(error.message));
            await assert.rejects(
                callTool(state, 'session_webhook_revoke', { id: mine.endpoint.id, name: 'mine' }),
                (error) => error.code === 'bad-request' && /^\[bad-request\] /.test(error.message));
            await assert.rejects(
                callTool(state, 'session_webhook_revoke', { id: other.value.hook.id }),
                (error) => error.code === 'unknown-endpoint' && /^\[unknown-endpoint\] /.test(error.message));
            await assert.rejects(
                toolDef(state, 'session_webhook_revoke').execute({ name: 'mine' }, {}),
                (error) => error.code === 'no-session' && /^\[no-session\] /.test(error.message));
        });


        await test('settings.json 按键覆盖：只写 defaultBase 时入口表仍来自 YAML', async () => {
            const dir = join(directory, 'layer-merge');
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, 'settings.json'), JSON.stringify({
                version: 1,
                defaultBase: 'proxy',
                limits: { maxBodyBytes: 2048, maxTextBytes: 1024, ratePerMinute: 5 },
            }));
            const { ctx, state } = makeHarness({});
            await apply(ctx, {
                ...config,
                storeFile: join(dir, 'hooks.json'),
                publicBaseUrls: { proxy: 'https://dsh.example/dsh' },
                defaultBase: 'direct',
            });
            const view = (await rpc(state, 'config/get', {})).value;
            assert.deepEqual(view.yaml.publicBaseUrls, { proxy: 'https://dsh.example/dsh' });
            assert.equal(view.yaml.defaultBase, 'direct');
            assert.deepEqual(view.settings, {
                defaultBase: 'proxy',
                limits: { maxBodyBytes: 2048, maxTextBytes: 1024, ratePerMinute: 5 },
            });
            // 入口表来自 YAML（settings 没有这个键），defaultBase/limits 来自 settings
            assert.deepEqual(view.effective.publicBaseUrls, {
                direct: 'http://127.0.0.1:3080',
                proxy: 'https://dsh.example/dsh',
            });
            assert.equal(view.effective.defaultBase, 'proxy');
            assert.deepEqual(view.effective.limits, { maxBodyBytes: 2048, maxTextBytes: 1024, ratePerMinute: 5 });
        });

        await test('settings.json 的 defaultBase 不在合并后入口表里时 apply 启动失败（fail-loud）', async () => {
            const dir = join(directory, 'layer-bad-default');
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, 'settings.json'), JSON.stringify({ version: 1, defaultBase: 'nope' }));
            const { ctx } = makeHarness({});
            await assert.rejects(
                apply(ctx, { ...config, storeFile: join(dir, 'hooks.json') }),
                (error) => error?.code === 'unknown-base');
        });


        await test('config/reset 逐键回退：入口覆盖保留、publicBaseUrls 重置后 YAML 入口重新生效', async () => {
            const { state, dir } = await startHarness(directory, 'cfg-reset', {
                config: {
                    publicBaseUrls: { yamlbase: 'https://yaml.example/dsh' },
                    limits: { maxBodyBytes: 4096, maxTextBytes: 1024, ratePerMinute: 3 },
                },
            });
            state.agents.set('sx', makeAgent('sx', state));
            const created = await rpc(state, 'hooks/create', { sessionId: 'sx', name: 'cfg-hook' });
            assert.equal(created.ok, true, JSON.stringify(created));
            const hookId = created.value.hook.id;
            const token = await tokenOf(state, hookId);

            const saved = await rpc(state, 'config/set', {
                publicBaseUrls: { proxy: 'https://proxy.example' },
                defaultBase: 'proxy',
                limits: { maxBodyBytes: 8192, maxTextBytes: 8, ratePerMinute: 100 },
            });
            assert.equal(saved.ok, true, JSON.stringify(saved));

            // 只重置 defaultBase + limits：publicBaseUrls 的覆盖仍在（仍只走 proxy）
            const partial = await rpc(state, 'config/reset', { keys: ['defaultBase', 'limits'] });
            assert.equal(partial.ok, true, JSON.stringify(partial));
            assert.deepEqual(partial.value.settings, { publicBaseUrls: { proxy: 'https://proxy.example' } });
            assert.deepEqual(partial.value.effective.publicBaseUrls, {
                direct: 'http://127.0.0.1:3080',
                proxy: 'https://proxy.example',
            });
            assert.equal(partial.value.effective.defaultBase, 'direct');   // 回落到 YAML 的 direct
            assert.deepEqual(partial.value.effective.limits, { maxBodyBytes: 4096, maxTextBytes: 1024, ratePerMinute: 3 });
            // limits 的 reset 也要重建 handler：capability 回到 YAML 值
            const capability = await http(state, { method: 'GET', path: '/api/session-webhook' });
            assert.deepEqual(capability.json.limits, { bodyBytes: 4096, textBytes: 1024, ratePerMinute: 3 });
            // default 入口回到 direct：短名文件是 direct URL，proxy 变成带后缀文件
            assert.deepEqual(await listDir(join(dir, 'urls')), [`${hookId}.proxy.url`, `${hookId}.url`].sort());
            assert.equal((await readFile(join(dir, 'urls', `${hookId}.url`), 'utf8')).trim(),
                `http://127.0.0.1:3080/api/session-webhook/hooks/${token}`);
            assert.equal((await readFile(join(dir, 'urls', `${hookId}.proxy.url`), 'utf8')).trim(),
                `https://proxy.example/api/session-webhook/hooks/${token}`);

            // 再重置 publicBaseUrls：覆盖层清空，YAML 入口重新生效，urlFile 按 YAML 入口重写
            const resetBases = await rpc(state, 'config/reset', { keys: ['publicBaseUrls'] });
            assert.equal(resetBases.ok, true, JSON.stringify(resetBases));
            assert.deepEqual(resetBases.value.settings, {});
            assert.deepEqual(resetBases.value.effective.publicBaseUrls, {
                direct: 'http://127.0.0.1:3080',
                yamlbase: 'https://yaml.example/dsh',
            });
            assert.equal(resetBases.value.effective.defaultBase, 'direct');
            // 覆盖层清空 → settings.json 删除
            await assert.rejects(async () => stat(join(dir, 'settings.json')));
            assert.deepEqual(await listDir(join(dir, 'urls')), [`${hookId}.url`, `${hookId}.yamlbase.url`].sort());
            assert.equal((await readFile(join(dir, 'urls', `${hookId}.yamlbase.url`), 'utf8')).trim(),
                `https://yaml.example/dsh/api/session-webhook/hooks/${token}`);

            // 幂等：没有 settings.json 时再次 reset 仍成功
            const again = await rpc(state, 'config/reset', { keys: ['publicBaseUrls'] });
            assert.equal(again.ok, true);
            assert.equal(again.value.saved, true);
        });

        await test('config/reset：未知 key 报 bad-request、悬空 defaultBase 先校验不落盘、缺省清空全部', async () => {
            const { state, dir } = await startHarness(directory, 'cfg-reset-guard');
            state.agents.set('sy', makeAgent('sy', state));
            await rpc(state, 'hooks/create', { sessionId: 'sy', name: 'guard-hook' });

            const unknown = await rpc(state, 'config/reset', { keys: ['nope'] });
            assert.equal(unknown.ok, false);
            assert.equal(unknown.error.code, 'bad-request');
            const notArray = await rpc(state, 'config/reset', { keys: 'defaultBase' });
            assert.equal(notArray.ok, false);
            assert.equal(notArray.error.code, 'bad-request');

            const saved = await rpc(state, 'config/set', {
                publicBaseUrls: { proxy: 'https://proxy.example' },
                defaultBase: 'proxy',
                limits: { maxBodyBytes: 4096, maxTextBytes: 1024, ratePerMinute: 3 },
            });
            assert.equal(saved.ok, true, JSON.stringify(saved));

            // 只删入口表会把 defaultBase 悬空：必须报错，且 settings.json / 生效值都不动
            const orphan = await rpc(state, 'config/reset', { keys: ['publicBaseUrls'] });
            assert.equal(orphan.ok, false);
            assert.equal(orphan.error.code, 'unknown-base');
            const after = (await rpc(state, 'config/get', {})).value;
            assert.deepEqual(after.settings.publicBaseUrls, { proxy: 'https://proxy.example' });
            assert.equal(after.effective.defaultBase, 'proxy');
            assert.equal(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).defaultBase, 'proxy');

            // 缺省 keys = 清空全部覆盖：settings.json 消失、回到纯 YAML
            const all = await rpc(state, 'config/reset', {});
            assert.equal(all.ok, true, JSON.stringify(all));
            assert.deepEqual(all.value.settings, {});
            assert.equal(all.value.effective.defaultBase, 'direct');
            await assert.rejects(async () => stat(join(dir, 'settings.json')));
        });


        await test('工具错误出口：details 拼进 message，非 InjectError 标 [internal]', async () => {
            await assert.rejects(
                withToolErrors(async () => {
                    throw fail(413, 'payload-too-large', '请求体太大', { limit: 42 });
                }),
                (error) => {
                    assert.equal(error.code, 'payload-too-large');
                    assert.equal(error.message, '[payload-too-large] 请求体太大（limit=42）');
                    return true;
                });
            // message 里已经包含的 details 值不重复拼接（name-taken 的 id/maskedUrl 由上面的用例覆盖）
            await assert.rejects(
                withToolErrors(async () => {
                    throw fail(409, 'name-taken', '当前会话已有名为「x」的端点（id: wh_1）', { hookId: 'wh_1' });
                }),
                (error) => {
                    assert.equal(error.message, '[name-taken] 当前会话已有名为「x」的端点（id: wh_1）');
                    return true;
                });
            // 真实 bug：不冒充业务错误，但带 [internal] 前缀便于模型区分
            await assert.rejects(
                withToolErrors(async () => { throw new TypeError('boom'); }),
                (error) => {
                    assert.equal(error.code, 'internal');
                    assert.match(error.message, /^\[internal\] boom/);
                    assert.ok(error.cause instanceof TypeError);
                    return true;
                });
        });

        await test('apply 注册三个 agent 工具；没有 tools 服务的 profile 自动跳过', async () => {
            assert.deepEqual(state.toolDefs.map((definition) => definition.name),
                ['session_webhook_create', 'session_webhook_list', 'session_webhook_revoke']);
            const { ctx: bare, state: bareState } = makeHarness({ tools: false });
            await apply(bare, { ...config, storeFile: join(directory, 'no-tools', 'hooks.json') });
            assert.equal(bareState.toolDefs.length, 0);
            assert.equal(bareState.fetchRoutes.length, 1);
            assert.equal(bareState.routes.length, 1);
        });

        await test('apply 注册插件 skill；没有 skills 服务的 profile 自动跳过', async () => {
            assert.equal(state.skillsRegistered.length, 1);
            const skill = state.skillsRegistered[0];
            assert.equal(skill.name, 'dsh-session-webhook');
            assert.ok(skill.description.length <= 500, `description 超过目录摘要上限：${skill.description.length}`);
            assert.ok(skill.description.length > 80, 'description 应该是一段有用的触发描述');
            assert.match(skill.content, /session_webhook_create/);
            assert.match(skill.content, /raw/);
            assert.match(skill.content, /jq/);
            assert.match(skill.content, /token/);
            assert.match(skill.content, /72h/);
            const { ctx: noSkills, state: noSkillsState } = makeHarness({ skills: false });
            await apply(noSkills, { ...config, storeFile: join(directory, 'no-skills', 'hooks.json') });
            assert.equal(noSkillsState.skillsRegistered.length, 0);
            assert.equal(noSkillsState.routes.length, 1);
        });

        // ── raw 投递（v0.3） ─────────────────────────────────────────────

        await test('capability 表声明 formats；raw 端点自述带 format 与 per-hook 上限', async () => {
            const capability = await http(state, { method: 'GET', path: '/api/session-webhook' });
            assert.deepEqual(capability.json.formats, ['envelope', 'raw']);

            const result = await rpc(state, 'hooks/create', {
                sessionId: 's1', name: 'gh-raw', format: 'raw', maxBodyBytes: 2048,
            });
            assert.equal(result.value.hook.format, 'raw');
            assert.equal(result.value.hook.maxBodyBytes, 2048);
            const token = await tokenOf(state, result.value.hook.id);
            const described = await http(state, {
                method: 'GET', path: `/api/session-webhook/hooks/${token}`,
            });
            assert.equal(described.json.endpoint.format, 'raw');
            assert.equal(described.json.endpoint.maxBodyBytes, 2048);
            assert.equal(described.json.limits.bodyBytes, 2048);
        });

        await test('raw 投递：JSON body 原样落盘两文件，通知含路径与事件头、不含 token', async () => {
            state.sent.length = 0;
            const created = await rpc(state, 'hooks/create', { sessionId: 's1', name: 'gh-raw-json', format: 'raw' });
            const token = await tokenOf(state, created.value.hook.id);
            const body = JSON.stringify({ action: 'opened', number: 42, pull_request: { title: 'x'.repeat(400) } });
            const result = await http(state, {
                method: 'POST',
                path: `/api/session-webhook/hooks/${token}`,
                headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-hub-signature-256': 'sha256=secret' },
                body,
            });
            assert.equal(result.status, 202, JSON.stringify(result.json));
            assert.equal(result.json.format, 'raw');
            assert.equal(result.json.mode, 'steer');

            await new Promise((resolve) => setTimeout(resolve, 10));
            assert.equal(state.sent.length, 1);
            const message = state.sent[0].message;
            const text = message.content[0].text;
            // 通知结构：事件描述 + 载荷位置 + 提示，绝不含 token 与 body 内容。
            assert.match(text, /\[webhook: gh-raw-json\] \(raw\)/);
            assert.match(text, /x-github-event=pull_request/);
            assert.match(text, /sha256=[0-9a-f]{12}/);
            assert.match(text, /jq/);
            assert.doesNotMatch(text, new RegExp(token));
            assert.doesNotMatch(text, /pull_request.*\{/, '通知里不能出现请求体内容');
            assert.equal(text.includes('x'.repeat(100)), false, '长 body 不能进通知');
            // 其余请求头只给名字，不给值（签名头是秘密）。
            assert.match(text, /x-hub-signature-256/);
            assert.doesNotMatch(text, /sha256=secret/, '签名头的值不能进通知');
            assert.equal(message.source.kind, 'webhook');
            assert.match(message.source.deliveryId, /^dl_/);

            // 磁盘：envelope 含全部请求头原值与完整 path；body 文件字节与请求一致。
            const deliveryId = message.source.deliveryId;
            const meta = JSON.parse(await readFile(join(state.dir, 'raw', created.value.hook.id, `${deliveryId}.json`), 'utf8'));
            assert.equal(meta.method, 'POST');
            assert.equal(meta.path, `/api/session-webhook/hooks/${token}`);
            assert.equal(meta.headers['x-hub-signature-256'], 'sha256=secret');
            assert.equal(meta.headers['x-github-event'], 'pull_request');
            assert.equal(meta.bodyBytes, Buffer.byteLength(body));
            const storedBody = await readFile(join(state.dir, 'raw', created.value.hook.id, `${deliveryId}.body`), 'utf8');
            assert.equal(storedBody, body, 'body 文件必须是原样字节');
            const { createHash } = await import('node:crypto');
            assert.equal(meta.sha256, createHash('sha256').update(body).digest('hex'));
            state.sent.length = 0;
        });

        await test('raw 投递：form 与二进制 body 也接受（不校验 content-type）', async () => {
            const created = await rpc(state, 'hooks/create', { sessionId: 's1', name: 'form-hook', format: 'raw' });
            const token = await tokenOf(state, created.value.hook.id);
            const form = 'a=1&b=hello';
            const formResult = await http(state, {
                method: 'POST',
                path: `/api/session-webhook/hooks/${token}`,
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: form,
            });
            assert.equal(formResult.status, 202, JSON.stringify(formResult.json));
            // 二进制 body：非法 UTF-8 序列 → 通知标注「二进制载荷」。
            const bin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
            const binResult = await http(state, {
                method: 'POST',
                path: `/api/session-webhook/hooks/${token}`,
                headers: { 'content-type': 'image/png' },
                body: bin,
            });
            assert.equal(binResult.status, 202, JSON.stringify(binResult.json));
            await new Promise((resolve) => setTimeout(resolve, 10));
            const binText = state.sent[state.sent.length - 1].message.content[0].text;
            assert.match(binText, /二进制载荷/);
            state.sent.length = 0;
        });

        await test('raw 投递：?mode= 覆盖与非法值、?idempotencyKey= 去重、?wait=1 语义', async () => {
            const created = await rpc(state, 'hooks/create', { sessionId: 's1', name: 'query-hook', format: 'raw' });
            const token = await tokenOf(state, created.value.hook.id);
            const queued = await http(state, {
                method: 'POST', path: `/api/session-webhook/hooks/${token}?mode=queue`, body: '{"k":1}',
            });
            assert.equal(queued.json.mode, 'queue');
            const bad = await http(state, {
                method: 'POST', path: `/api/session-webhook/hooks/${token}?mode=telepathy`, body: '{"k":1}',
            });
            assert.equal(bad.status, 400);
            assert.equal(bad.json.error.code, 'bad-request');
            const first = await http(state, {
                method: 'POST', path: `/api/session-webhook/hooks/${token}?idempotencyKey=k1`, body: '{"k":1}',
            });
            const second = await http(state, {
                method: 'POST', path: `/api/session-webhook/hooks/${token}?idempotencyKey=k1`, body: '{"k":1}',
            });
            assert.equal(second.json.deliveryId, first.json.deliveryId);
            assert.equal(second.json.duplicate, true);
            // wait 语义在另一个端点上验证（限流按端点计，别把额度耗尽）。
            const waitHook = await rpc(state, 'hooks/create', { sessionId: 's1', name: 'wait-hook', format: 'raw' });
            const waitToken = await tokenOf(state, waitHook.value.hook.id);
            const waited = await http(state, {
                method: 'POST', path: `/api/session-webhook/hooks/${waitToken}?wait=1`, body: '{"k":2}',
            });
            assert.equal(waited.status, 200);
            assert.equal(waited.json.delivered, true);
            assert.equal(waited.json.format, 'raw');
            state.sent.length = 0;
        });

        await test('raw 投递：per-hook 上限 413 生效，超全局顶在 create 就被拒', async () => {
            const created = await rpc(state, 'hooks/create', {
                sessionId: 's1', name: 'small-hook', format: 'raw', maxBodyBytes: 1024,
            });
            const token = await tokenOf(state, created.value.hook.id);
            const tooBig = await http(state, {
                method: 'POST', path: `/api/session-webhook/hooks/${token}`,
                headers: { 'content-length': String(2048) },
                body: 'x'.repeat(2048),
            });
            assert.equal(tooBig.status, 413, JSON.stringify(tooBig.json));
            assert.equal(tooBig.json.error.code, 'payload-too-large');
            // 全局 maxBodyBytes=4096，per-hook 不能超过它。
            const rejected = await rpc(state, 'hooks/create', {
                sessionId: 's1', name: 'greedy-hook', format: 'raw', maxBodyBytes: 999999,
            });
            assert.equal(rejected.ok, false);
            assert.equal(rejected.error.code, 'bad-request');
            state.sent.length = 0;
        });

        await test('raw 载荷：TTL 与数量上限清扫、revoke 删除整个端点目录', async () => {
            const created = await rpc(state, 'hooks/create', {
                sessionId: 's1', name: 'sweep-hook', format: 'raw',
            });
            const hookId = created.value.hook.id;
            const token = await tokenOf(state, hookId);
            // 触发两次投递，目录里应有两对文件。
            for (let index = 0; index < 2; index += 1) {
                await http(state, {
                    method: 'POST', path: `/api/session-webhook/hooks/${token}`, body: `{"i":${String(index)}}`,
                });
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
            const rawDir = join(state.dir, 'raw', hookId);
            const files = await listDir(rawDir);
            assert.equal(files.length, 4, `应有 2 对文件：${files.join(',')}`);
            // 构造过期：把其中一对的 mtime 改到 TTL 之前（默认 72h）。
            const delivery = state.sent[0].message.source.deliveryId;
            const past = new Date(Date.now() - 73 * 60 * 60 * 1000);
            await utimes(join(rawDir, `${delivery}.json`), past, past);
            await utimes(join(rawDir, `${delivery}.body`), past, past);
            state.sent.length = 0;
            // 再来一次投递触发惰性清扫：过期的那对被删。
            await http(state, {
                method: 'POST', path: `/api/session-webhook/hooks/${token}`, body: '{"i":99}',
            });
            await new Promise((resolve) => setTimeout(resolve, 50));
            const after = await listDir(rawDir);
            assert.equal(after.length, 4, `惰性清扫后应剩 2 对：${after.join(',')}`);
            assert.equal(after.includes(`${delivery}.json`), false, '过期文件被清掉');
            state.sent.length = 0;
            // revoke：该端点的载荷目录消失（其它端点的目录不动）。
            await rpc(state, 'hooks/revoke', { hookId });
            assert.equal((await listDir(join(state.dir, 'raw'))).includes(hookId), false,
                'revoke 后端点目录消失');
        });

        await test('store 存量记录归一：缺 format 当 envelope，缺 maxBodyBytes 当跟随全局', async () => {
            const legacy = {
                version: 1,
                hooks: [{
                    id: 'wh_legacy', sessionId: 's1', name: 'legacy', tags: [],
                    token: 'si_legacy00000000000000000000000000000000000',
                    defaultMode: 'steer', enabled: true, createdBy: 'ui',
                    createdAt: '2026-10-27T00:00:00.000Z', lastUsedAt: null,
                    lastStatus: null, lastError: null, deliveryCount: 0,
                }],
                deliveries: [],
            };
            const dir = await mkdtemp(join(tmpdir(), 'dsh-session-webhook-legacy-'));
            try {
                const storeFile = join(dir, 'hooks.json');
                await writeFile(storeFile, JSON.stringify(legacy), 'utf8');
                const { ctx: legacyCtx, state: legacyState } = makeHarness({ live: { s1: makeAgent('s1', { sent: [] }) } });
                legacyState.agents.set('s1', makeAgent('s1', legacyState));
                await apply(legacyCtx, { ...config, storeFile });
                legacyState.dir = dir;
                const listed = await rpc(legacyState, 'hooks/list', { sessionId: 's1' });
                assert.equal(listed.value.hooks[0].format, 'envelope');
                assert.equal(listed.value.hooks[0].maxBodyBytes, undefined);
                // 旧端点投递走 envelope 分支（照常工作）。
                const token = 'si_legacy00000000000000000000000000000000000';
                const delivered = await http(legacyState, {
                    method: 'POST', path: `/api/session-webhook/hooks/${token}`,
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ text: 'legacy works' }),
                });
                assert.equal(delivered.status, 202, JSON.stringify(delivered.json));
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        await test('工具创建 raw 端点：format/maxBodyBytes 参数与输出 schema 生效', async () => {
            const value = await callTool(state, 'session_webhook_create',
                { name: 'agent-raw', format: 'raw', maxBodyBytes: 2048, mode: 'queue' }, 's1');
            assert.equal(value.created, true);
            assert.equal(value.endpoint.format, 'raw');
            assert.equal(value.endpoint.maxBodyBytes, 2048);
            assert.equal(value.endpoint.mode, 'queue');
            assertToolOutput(toolDef(state, 'session_webhook_create'), { name: 'agent-raw' }, value);
            // 非法 format / 越界 maxBodyBytes 都被拒（schema 枚举先拦 format，
            // maxBodyBytes 的取值域由 execute 的归一函数拦）。
            await assert.rejects(
                callTool(state, 'session_webhook_create', { name: 'bad-format', format: 'xml' }, 's1'));
            await assert.rejects(
                callTool(state, 'session_webhook_create', { name: 'bad-limit', format: 'raw', maxBodyBytes: 512 }, 's1'),
                (error) => error.message.startsWith('[bad-request]'));
            // 撤销 agent 建的 raw 端点会把载荷目录一并删掉。
            const hookDir = join(state.dir, 'raw', value.endpoint.id);
            await callTool(state, 'session_webhook_revoke', { id: value.endpoint.id }, 's1');
            assert.deepEqual(await listDir(hookDir), [], 'revoke 工具也删载荷目录');
        });

    } finally {
        await rm(directory, { recursive: true, force: true });
    }

    console.log(`\n${passed} passed, ${failures.length} failed`);
    if (failures.length > 0) process.exitCode = 1;
}

await main();
