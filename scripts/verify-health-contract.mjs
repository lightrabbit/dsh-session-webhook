#!/usr/bin/env node
/**
 * `cold-resume-health.mjs` 的**契约测试**。
 *
 * 为什么单独有这个文件：下游项目直接调用那个脚本并按退出码判 CI，
 * 所以「退出码语义」是**对外契约**，改动必须被测试挡住。判据本身（怎么判定降级）也可能变，
 * 但退出码的含义不能悄悄变。
 *
 * 契约定版 v1：
 *   0 = 全部健康（**含曾降级但已恢复**）
 *   1 = 存在当前仍降级的会话
 *   2 = 用法错误 / 找不到日志
 *
 *   node scripts/verify-health-contract.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

const SCRIPT = new URL('./cold-resume-health.mjs', import.meta.url).pathname;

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

/** 跑脚本，返回 { status, stdout, stderr }。 */
function run(args, env = {}) {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], {
        encoding: 'utf8',
        env: { ...process.env, ...env },
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/**
 * 造一个会话日志：多帧 zstd，每行一条 JSON 事件。
 * 只写本测试需要的事件类型（request/header 与 user/message）。
 */
async function writeSession(root, workspace, id, events) {
    // 脚本读的是 $DSH_HOME/sessions/<workspace>/<id>/session.v4.jsonl.zstd
    const dir = join(root, 'sessions', workspace, id);
    await mkdir(dir, { recursive: true });
    // 每帧一条事件，模拟 dsh 的落盘形态（多帧，必须按 magic 切）
    const frames = events.map((event) => zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`, 'utf8')));
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(frames));
}

/**
 * 造一条 request/header 事件。
 * @param count **工具总数**（含 bash）—— 断言里写的数字就是脚本会数出来的数字。
 * @param withBash 是否包含 bash（它是判断 preset 是否挂上的关键工具）。
 */
function header(seq, reason, count, withBash, at) {
    const others = Array.from({ length: withBash ? count - 1 : count }, (_, index) => ({ name: `tool_${index}` }));
    const tools = withBash ? [...others, { name: 'bash' }] : others;
    return { seq, type: 'request/header', at, data: { reason, header: { tools } } };
}

const HEALTHY = 'session-healthy';
const RECOVERED = 'session-recovered';
const DEGRADED = 'session-degraded';

async function main() {
    const root = await mkdtemp(join(tmpdir(), 'dsh-health-contract-'));
    try {
        // 健康：工具数稳定，bash 全程在场
        await writeSession(root, '--ws-a--', HEALTHY, [
            header(1, 'initial', 77, true, 1000),
            header(2, 'resume', 77, true, 2000),
        ]);
        // 曾降级但已恢复：51 → 26（丢 bash）→ 81（bash 回来）
        await writeSession(root, '--ws-a--', RECOVERED, [
            header(1, 'initial', 51, true, 1000),
            header(2, 'resume', 26, false, 2000),
            header(3, 'resume', 81, true, 3000),
        ]);
        // 仍降级：78 → 50（丢 bash），之后没再恢复
        await writeSession(root, '--ws-b--', DEGRADED, [
            header(1, 'initial', 78, true, 1000),
            header(2, 'resume', 50, false, 2000),
        ]);

        const env = { DSH_HOME: root };

        await test('无参数 → 退出码 2（用法错误）', () => {
            const { status, stderr } = run([], env);
            assert.equal(status, 2, stderr);
            assert.match(stderr, /用法/);
        });

        await test('找不到会话 → 退出码 2', () => {
            const { status } = run(['no-such-session'], env);
            assert.equal(status, 2);
        });

        await test('健康会话 → 退出码 0', () => {
            const { status, stdout } = run([HEALTHY], env);
            assert.equal(status, 0, stdout);
            assert.match(stdout, /健康/);
        });

        await test('曾降级但已恢复 → 退出码 0（不能因为历史降级让 CI 红）', () => {
            const { status, stdout } = run([RECOVERED], env);
            assert.equal(status, 0, stdout);
            assert.match(stdout, /已恢复/);
        });

        await test('仍降级 → 退出码 1', () => {
            const { status, stdout } = run([DEGRADED], env);
            assert.equal(status, 1, stdout);
            assert.match(stdout, /仍处于降级态/);
        });

        await test('--all 有仍降级会话 → 退出码 1，且两种模式语义一致', () => {
            const { status, stdout } = run(['--all'], env);
            assert.equal(status, 1, stdout);
            assert.match(stdout, /仍降级 1 个/);
        });

        await test('--all 只剩已恢复会话 → 退出码 0', async () => {
            // 删掉仍降级的那个会话
            await rm(join(root, 'sessions', '--ws-b--'), { recursive: true, force: true });
            const { status, stdout } = run(['--all'], env);
            assert.equal(status, 0, stdout);
            assert.match(stdout, /已恢复 1 个，仍降级 0 个/);
        });

        await test('bash 从来不存在的会话不被误判为降级（IM 桥接会话形态）', async () => {
            // IM 桥接类非 preset 会话天生没有 bash：不能只看「没有 bash」就判坏。
            await writeSession(root, '--ws-c--', 'im-bridge-x', [
                header(20, 'initial', 12, false, 1000),
                header(21, 'resume', 12, false, 2000),
            ]);
            const { status, stdout } = run(['im-bridge-x'], env);
            assert.equal(status, 0, stdout);
            assert.match(stdout, /健康/);
        });

        await test('多帧 zstd 全部被解析（只解首帧会漏掉后面的降级）', async () => {
            // 自包含：前面的用例会删掉 --ws-b--，这里自己造一个「第 3 帧才降级」的会话。
            // 若脚本只解第一帧，就会把工具数下降整段漏掉、判成健康。
            const id = 'session-multiframe';
            await writeSession(root, '--ws-d--', id, [
                header(1, 'initial', 78, true, 1000),
                header(2, 'resume', 78, true, 2000),   // 仍健康
                header(3, 'resume', 50, false, 3000),  // 第 3 帧才降级
            ]);
            const { status, stdout } = run([id], env);
            assert.equal(status, 1, `应检出第 3 帧才出现的降级：${stdout}`);
            assert.match(stdout, /工具数下降 78 → 50/);
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }

    console.log(`\n${failures.length === 0 ? '' : `${failures.length} failed, `}${passed} passed`);
    if (failures.length > 0) process.exitCode = 1;
}

await main();
