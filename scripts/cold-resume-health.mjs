#!/usr/bin/env node
/**
 * 冷恢复健康检查：从会话日志直接判断「这个会话有没有被降级」。
 *
 * 为什么需要：外部投递（webhook / send_to_session）命中已存会话时会冷恢复它。
 * 若冷恢复漏了 preset 重挂，目标会话会以**残缺组合**继续跑（工具集塌缩、丢自动压缩），
 * 且这个降级是**终身**的——命中已 live 会话时只 steer 不 resume，残缺组合会一直跟着该 agent。
 *
 * 本脚本只读会话日志，**不依赖插件内部 API、不连服务**，所以任何项目都能直接拿去用。
 *
 *   node scripts/cold-resume-health.mjs <session-id | 日志路径> [...]
 *   node scripts/cold-resume-health.mjs --all            # 扫全部会话，只报可疑的
 *
 * ## 输出契约（外部消费方直接依赖，改动需 bump 版本）
 *
 * 退出码（两种模式语义一致）：
 *   0 = 全部健康（**含「曾降级但已恢复」**——它现在是健康的，不该让 CI 红）
 *   1 = 存在**当前仍处于降级态**的会话
 *   2 = 用法错误 / 找不到日志
 *
 * 输出格式：人类可读文本，**不做机器解析契约**。唯一稳定的机器接口是退出码。
 * 若需要结构化输出请用 `--json`（尚未提供；有需求再加，会作为新契约引入）。
 *
 * 契约版本：v1（2026-10-29 起）。判据或退出码语义若有变化，
 * 会在文件头标注 v2 并在 CHANGELOG 记一条。
 *
 * 判据（见 docs/TOOL-CONTRACT.md §5.1）：
 *   1. 每次 reason=resume 的工具数不应比上一次 request/header 少；
 *   2. bash 必须一直在——它是 preset 专属工具，丢了就是 preset 没挂上；
 *   3. compaction 能力不体现在工具列表里（它是 agent/request-error 上的监听器），
 *      所以工具健康 ≠ 压缩健康；本脚本把 compaction/* 事件数一并报出来供人工判断。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const SESSIONS_ROOT = join(process.env.DSH_HOME ?? join(process.env.HOME ?? '/root', '.dsh'), 'sessions');

/** 会话日志是**多帧** zstd：必须按 magic 切帧，只解第一帧会漏掉大部分事件。 */
function readEvents(file) {
    let buf;
    try {
        buf = readFileSync(file);
    } catch {
        return [];
    }
    const starts = [];
    let i = 0;
    while ((i = buf.indexOf(MAGIC, i)) !== -1) {
        starts.push(i);
        i += 4;
    }
    let text = '';
    for (let k = 0; k < starts.length; k += 1) {
        const end = k + 1 < starts.length ? starts[k + 1] : buf.length;
        try {
            text += zstdDecompressSync(buf.subarray(starts[k], end)).toString('utf8');
        } catch {
            // 单帧损坏不该让整次检查失败
        }
    }
    const events = [];
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
            events.push(JSON.parse(line));
        } catch {
            // 截断的尾行
        }
    }
    return events;
}

/** 从 request/header 事件抽出工具集快照。 */
function toolSnapshots(events) {
    const out = [];
    for (const ev of events) {
        if (ev.type !== 'request/header') continue;
        const tools = ev.data?.header?.tools ?? [];
        const names = new Set(tools.map((tool) => tool.name));
        out.push({
            seq: ev.seq,
            reason: ev.data?.reason ?? '(unknown)',
            at: ev.at ?? ev.time,
            count: names.size,
            names,
            bash: names.has('bash'),
        });
    }
    return out;
}

/** 统计该会话消息的来源 kind（`webhook` = 本插件投递；其余 kind 来自宿主或其它插件）。 */
function sourceKinds(events) {
    const kinds = new Map();
    for (const ev of events) {
        if (ev.type !== 'user/message') continue;
        const kind = ev.data?.source?.kind ?? '(none)';
        kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    }
    return kinds;
}

function formatTime(at) {
    if (typeof at !== 'number') return '?';
    return new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
}

/**
 * 分析一个会话。
 * @returns {{id: string, file: string, healthy: boolean, snapshots: Array, problems: string[], compactions: number}}
 */
function analyze(file, id) {
    const events = readEvents(file);
    const snapshots = toolSnapshots(events);
    const compactions = events.filter((ev) => String(ev.type).startsWith('compaction/')).length;
    const problems = [];

    if (snapshots.length === 0) {
        return { id, file, healthy: true, snapshots, problems: ['（无 request/header 事件，跳过）'], compactions };
    }

    // 判据 1：resume 之后工具数不应下降
    for (let k = 1; k < snapshots.length; k += 1) {
        const prev = snapshots[k - 1];
        const cur = snapshots[k];
        if (cur.reason !== 'resume') continue;
        if (cur.count < prev.count) {
            const lost = [...prev.names].filter((name) => !cur.names.has(name));
            problems.push(
                `seq=${cur.seq} resume 工具数下降 ${prev.count} → ${cur.count}（丢 ${lost.length} 个：`
                + `${lost.slice(0, 6).join(', ')}${lost.length > 6 ? ' …' : ''}）@ ${formatTime(cur.at)}`);
        }
    }

    // 判据 2：**丢失** bash（而不是「从来没有 bash」）。
    // 注意这个区别很重要：IM 桥接类会话本来就不挂 preset、天生没有 bash，
    // 用「没有 bash 就是坏」会把它判成降级 —— 那是误报。
    // 真正的降级指纹是「之前有、后来没了」。
    const hadBash = snapshots.some((snap) => snap.bash);
    if (hadBash) {
        const bashLost = snapshots.find((snap) => !snap.bash);
        if (bashLost !== undefined) {
            problems.push(`seq=${bashLost.seq} ${bashLost.reason} 时 bash 消失（= 原本挂着 preset，恢复时没重挂）@ ${formatTime(bashLost.at)}`);
        }
    }

    // 判据 2b：连初始快照都没有 bash，但工具数量级像 preset 会话（≥60）—— 可疑但无法断言
    if (!hadBash && snapshots[0].count >= 60) {
        problems.push(`初始快照（${snapshots[0].count} 个工具）就没有 bash：${''
            }既可能是非 preset 会话，也可能从一开始就没挂上，需人工确认`);
    }

    // 判据 3：曾经降级过、现在是否已恢复
    const last = snapshots[snapshots.length - 1];
    const recovered = problems.length > 0 && last.bash && last.count >= snapshots[0].count
        && hadBash === true;

    return { id, file, healthy: problems.length === 0, recovered, snapshots, problems, compactions };
}

function sessionLogPath(idOrPath) {
    if (idOrPath.includes('/')) return idOrPath;
    for (const workspace of readdirSync(SESSIONS_ROOT)) {
        const dir = join(SESSIONS_ROOT, workspace, idOrPath);
        const file = join(dir, 'session.v4.jsonl.zstd');
        try {
            if (statSync(file).isFile()) return file;
        } catch {
            // 不是这个 workspace
        }
    }
    return undefined;
}

function allSessionLogs() {
    const out = [];
    for (const workspace of readdirSync(SESSIONS_ROOT)) {
        let sessions;
        try {
            sessions = readdirSync(join(SESSIONS_ROOT, workspace));
        } catch {
            continue;
        }
        for (const id of sessions) {
            const file = join(SESSIONS_ROOT, workspace, id, 'session.v4.jsonl.zstd');
            try {
                if (statSync(file).isFile()) out.push({ id, file });
            } catch {
                // 没有日志
            }
        }
    }
    return out;
}

function report(result, verbose) {
    const badge = result.healthy ? '✅' : '⚠️ ';
    console.log(`\n───── ${badge} ${result.id}`);
    console.log(`  日志: ${result.file}`);

    if (verbose && result.snapshots.length > 0) {
        console.log('  工具集轨迹:');
        let prev = null;
        for (const snap of result.snapshots) {
            // 只打印「工具数变化」或 resume 点的行，避免几十条重复
            if (prev === snap.count && snap.reason !== 'resume') continue;
            const mark = snap.bash ? '✅' : '❌';
            console.log(`    seq=${String(snap.seq).padStart(5)} ${String(snap.reason).padEnd(8)} `
                + `tools=${String(snap.count).padStart(3)} bash=${mark}  ${formatTime(snap.at)}`);
            prev = snap.count;
        }
        console.log(`  compaction/* 事件: ${result.compactions} 条（0 只说明没触发过压缩，不等于坏）`);
        const kinds = [...sourceKinds(readEvents(result.file)).entries()]
            .map(([kind, n]) => `${kind}×${n}`).join(', ');
        console.log(`  消息来源: ${kinds}`);
    }

    if (result.healthy) {
        if (verbose) console.log('  ✅ 健康：无工具数下降，bash 全程在场');
        return;
    }
    for (const problem of result.problems) console.log(`  · ${problem}`);
    if (result.recovered) {
        console.log('  ✅ 但最后一次快照已恢复（bash 在场、工具数不低于初始）—— 无需新开会话');
    } else {
        console.log('  ❌ 仍处于降级态：下一次带 setup 的 resume（Web 控制器或已修复的投递插件）可修回');
    }
}

const args = process.argv.slice(2);
if (args.length === 0) {
    console.error('用法: node scripts/cold-resume-health.mjs <session-id|日志路径> [...] | --all');
    process.exit(2);
}

let exitCode = 0;
if (args[0] === '--all') {
    const suspects = [];
    for (const { id, file } of allSessionLogs()) {
        const result = analyze(file, id);
        if (!result.healthy) suspects.push(result);
    }
    const stillBad = suspects.filter((result) => result.recovered !== true);
    const recovered = suspects.length - stillBad.length;
    console.log(`扫描完成：${suspects.length} 个会话曾出现工具数下降或 bash 丢失`
        + `（已恢复 ${recovered} 个，仍降级 ${stillBad.length} 个）`);
    for (const result of suspects) report(result, false);
    // 注意：只有「仍降级」才让 CI 红。曾降级但已恢复的会话现在是健康的，
    // 把它算失败会让 CI 永久红下去（历史降级不会消失）。
    if (stillBad.length > 0) exitCode = 1;
} else {
    for (const target of args) {
        const file = sessionLogPath(target);
        if (file === undefined) {
            console.error(`找不到会话日志: ${target}`);
            exitCode = 2;
            continue;
        }
        const result = analyze(file, target);
        report(result, true);
        if (!result.healthy) {
            exitCode = result.recovered === true ? 0 : 1;
        }
    }
}
process.exit(exitCode);
