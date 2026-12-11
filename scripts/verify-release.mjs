import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** 从 package.json 推导仓库归属；CI 不接受输入参数指定其它仓库。 */
const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const repository = pkg.repository?.url?.match(/github\.com\/([^/]+\/[^/.]+)(?:\.git)?$/)?.[1];
if (!repository) throw new Error('package.json 缺少有效的 GitHub repository');
const ci = process.argv.includes('--ci');
const identityOnly = process.argv.includes('--identity-only');
if (identityOnly && !ci) throw new Error('--identity-only 只能与 --ci 一起使用');
const gh = (path) => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8' }));

function git(args) {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function verifySshSignature(kind, ref, owner) {
    if (git(['config', '--get', 'gpg.format']) !== 'ssh') {
        throw new Error('只允许 SSH 签名，避免混用另一套公钥体系');
    }
    const keys = gh(`users/${owner}/ssh_signing_keys`);
    if (!Array.isArray(keys) || keys.length === 0) throw new Error('维护者在 GitHub 没有登记 SSH 签名公钥');
    const identity = kind === 'tag'
        ? git(['for-each-ref', `refs/tags/${ref}`, '--format=%(taggeremail:trim)'])
        : git(['show', '-s', '--format=%ce', ref]);
    if (!/^[^@\s]+@[^@\s]+$/.test(identity)) throw new Error(`无法识别签名身份：${identity}`);
    const account = gh(`users/${owner}`);
    if (account.type !== 'User' || account.login !== owner) throw new Error('维护者 GitHub 账户异常');
    const dir = mkdtempSync(join(tmpdir(), 'release-signing-'));
    try {
        const signers = join(dir, 'allowed_signers');
        const keyText = [...new Set(keys.map(({ key }) => key))].join('\n');
        writeFileSync(signers, `${identity} ${keyText}\n`, { mode: 0o600 });
        execFileSync('git', ['-c', 'gpg.ssh.program=ssh-keygen', '-c', `gpg.ssh.allowedsignersfile=${signers}`,
            'verify-' + kind, ref], { cwd: root, stdio: 'inherit' });
        console.log(`签名有效：${kind} ${ref}，身份 ${identity}，公钥来自 GitHub 用户 ${owner}`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

if (ci) {
    const tag = process.env.GITHUB_REF_NAME ?? '';
    if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`非法发布 tag：${tag}`);
    if (pkg.version !== tag.slice(1)) throw new Error(`package.json 版本 ${pkg.version} 与 tag ${tag} 不一致`);
    if (process.env.GITHUB_REF_TYPE !== 'tag' || process.env.GITHUB_REPOSITORY !== repository) {
        throw new Error('发布工作流只能由此仓库的版本 tag 触发');
    }
    const head = git(['rev-parse', 'HEAD']);
    const remote = JSON.parse(execFileSync('gh', ['api', `repos/${repository}/commits/${head}`], { encoding: 'utf8' }));
    if (remote.sha !== head || remote.commit?.verification?.verified !== true) {
        throw new Error('GitHub 未确认 HEAD 的签名有效，拒绝构建候选包');
    }
    if (remote.commit.verification.reason !== 'valid') throw new Error(`签名状态异常：${remote.commit.verification.reason}`);
    if (remote.commit?.author?.email !== remote.commit?.committer?.email) {
        throw new Error('作者与提交者邮箱不一致，拒绝发布');
    }
    verifySshSignature('commit', 'HEAD', repository.split('/')[0]);
    verifySshSignature('tag', tag, repository.split('/')[0]);
    if (git(['rev-parse', `${tag}^{}`]) !== head) throw new Error('tag 必须指向 HEAD 提交');
    if (git(['cat-file', '-t', tag]) !== 'tag') throw new Error('只允许带维护者签名的 annotated tag');
    if (git(['for-each-ref', `refs/tags/${tag}`, '--format=%(taggeremail:trim)']) !== git(['show', '-s', '--format=%ce', 'HEAD'])) {
        throw new Error('tag 签名者与 HEAD 提交者必须一致');
    }
    git(['merge-base', '--is-ancestor', 'HEAD', 'origin/master']);
    if (git(['rev-parse', 'HEAD']) !== git(['rev-parse', 'origin/master'])) {
        throw new Error('版本提交必须先成为 master 的 HEAD');
    }
    let existing;
    try {
        existing = JSON.parse(execFileSync('npm', ['view', `${pkg.name}@${pkg.version}`, 'version', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    } catch (error) {
        existing = JSON.parse(error.stdout);
    }
    if (existing.version) throw new Error(`npm 已存在 ${pkg.name}@${pkg.version}`);
    if (existing.error?.code !== 'E404') throw new Error(`npm 版本查询失败：${existing.error?.summary ?? '未知错误'}`);
    console.log('发布身份、tag、签名、master HEAD 与 npm 版本校验通过');
    if (identityOnly) process.exit(0);
} else {
    if (git(['status', '--porcelain'])) throw new Error('工作区不干净');
    for (const file of ['lib/index.js', 'lib/client.js']) {
        if (!existsSync(join(root, file))) throw new Error(`缺少构建产物：${file}`);
    }
    console.log('本地发布产物检查通过（签名与版本占用由发布 CI 校验）');
}

rmSync(join(root, 'release'), { recursive: true, force: true });
const pack = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], { cwd: root, encoding: 'utf8' }))[0];
if (!pack || pack.name !== pkg.name || pack.version !== pkg.version) throw new Error('npm pack 的包名或版本不符');
for (const required of ['lib/index.js', 'lib/client.js', 'cordis.patch.yml', 'locale/zh.json', 'locale/en.json', 'package.json']) {
    if (!pack.files.some(({ path }) => path === required)) throw new Error(`发布包缺少 ${required}`);
}
if (pack.files.some(({ path }) => path === 'package-lock.json')) {
    // npm 会换成 npm-shrinkwrap.json；普通的 package-lock.json 不应进入包。
    throw new Error('普通 package-lock.json 不应进入发布包');
}
console.log(`发布包检查通过：${pack.name}@${pack.version}，${pack.files.length} 个文件`);
