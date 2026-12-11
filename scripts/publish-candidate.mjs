import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, resolve } from 'node:path';

const name = 'dsh-session-webhook';

/** 逐版本查询 registry：404 表示未发布；其它非 2xx 一律视为故障。 */
export async function queryVersion(version) {
    // registry 的逐版本文档对未发布版本返回稳定 HTTP 404，避免 npm CLI 的日志格式差异。
    const response = await fetch(`https://registry.npmjs.org/${name}/${version}`, {
        headers: { accept: 'application/json', 'user-agent': 'dsh-session-webhook-release' },
        signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`npm registry 查询失败：HTTP ${response.status}`);
    const result = await response.json();
    if (result.name !== name || result.version !== version || typeof result.dist?.integrity !== 'string') {
        throw new Error('npm registry 响应名称、版本或完整性字段不符');
    }
    return result.dist;
}

export function verifyPackage(file, version, sha256) {
    const path = resolve(file);
    if (!existsSync(path)) {
        throw new Error(`候选包不存在：${path}。请检查 download-artifact 的 path 是否指向这里，以及 job 中是否有 checkout/clean 清空了工作区。`);
    }
    if (basename(path) !== `${name}-${version}.tgz`) throw new Error('候选包文件名与版本不符');
    const bytes = readFileSync(path);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== sha256) throw new Error('候选包 SHA-256 与审批前记录不符');
    const manifest = JSON.parse(execFileSync('tar', ['-xOf', path, 'package/package.json'], { encoding: 'utf8' }));
    if (manifest.name !== name || manifest.version !== version) throw new Error('候选包内名称或版本不符');
    return { path, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const args = process.argv.slice(2);
    if (args[0] === '--query-only') {
        const version = args[1];
        if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('用法：--query-only X.Y.Z');
        const result = await queryVersion(version);
        console.log(result ? `npm 已存在 ${version}` : `npm 尚无 ${version}，允许作为新版本`);
    } else {
        const [file, version, sha256] = args;
        const candidate = verifyPackage(file, version, sha256);
        const spec = process.env.RELEASE_NPM;
        if (spec !== 'npm@11.15.0') throw new Error('发布 npm CLI 必须固定为已验证版本');
        // `--` 之后首先是包提供的二进制名（npm 包只有 npm/npx），再跟子命令。
        // 注意：--ignore-scripts 会以 npm_config_* 透传给内层 npm publish；
        // 本包没有 publish 类 lifecycle script，故无影响，属有意为之。
        const npmArgs = ['exec', '--yes', '--ignore-scripts', '--package', spec, '--', 'npm'];
        const existing = await queryVersion(version);
        if (existing) {
            if (existing.integrity !== candidate.integrity || !existing.signatures?.length) {
                throw new Error('npm 已有版本字节不同或缺发布签名，拒绝续跑');
            }
            console.log('npm 已有相同签名候选，跳过上传');
        } else {
            execFileSync('npm', [...npmArgs, 'publish', candidate.path, '--provenance'], { stdio: 'inherit' });
        }
    }
}
