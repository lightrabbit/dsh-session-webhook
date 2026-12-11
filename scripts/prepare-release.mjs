import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const bump = process.argv[2];
if (!['patch', 'minor', 'major'].includes(bump)) {
    throw new Error('用法：npm run release:prepare -- <patch|minor|major>');
}
const git = (args, allowFailure = false) => {
    try {
        return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    } catch (error) {
        if (allowFailure) return '';
        throw error;
    }
};
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

assert(!git(['status', '--porcelain']), '工作区必须干净');
assert(git(['branch', '--show-current']) === 'master', '必须从 master 准备发布');
assert(git(['config', '--get', 'commit.gpgsign']) === 'true', '必须开启 commit.gpgsign');
assert(git(['config', '--get', 'gpg.format']) === 'ssh', '本仓发布使用 SSH 签名');
assert(git(['config', '--get', 'tag.gpgsign']) === 'true', '必须开启 tag.gpgsign');
git(['fetch', 'origin', 'master', '--tags']);
assert(git(['rev-list', '--left-right', '--count', 'origin/master...HEAD']).split(/\s+/)[0] === '0', '远端 master 有本地未包含的提交，先同步以免覆盖');
for (const ref of ['HEAD', 'origin/master']) {
    const args = ref === 'HEAD' ? ['HEAD', '--not', 'origin/master'] : [];
    for (const commit of git(['rev-list', ...args, ref]).split('\n').filter(Boolean)) {
        assert(['G', 'U'].includes(git(['show', '-s', '--format=%G?', commit])), `提交未通过签名验证：${commit}`);
    }
}

execFileSync('npm', ['ci'], { cwd: root, stdio: 'inherit' });
execFileSync('npm', ['run', 'check'], { cwd: root, stdio: 'inherit' });
execFileSync('npm', ['version', bump, '--no-git-tag-version'], { cwd: root, stdio: 'inherit' });
const next = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version;
const tag = `v${next}`;
assert(!git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], true), `本地已有 tag：${tag}`);
assert(!git(['ls-remote', '--exit-code', '--tags', 'origin', `refs/tags/${tag}`], true), `远端已有 tag：${tag}`);
const registryResult = (() => {
    try {
        return JSON.parse(execFileSync('npm', ['view', `${pkg.name}@${next}`, 'version', '--json'], {
            cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        }));
    } catch (error) {
        return JSON.parse(error.stdout);
    }
})();
assert(!registryResult.version, `npm 已有版本 ${next}`);
assert(registryResult.error?.code === 'E404', `npm 版本查询失败：${registryResult.error?.summary ?? '未知错误'}`);
const contract = resolve(root, 'docs/TOOL-CONTRACT.md');
const before = readFileSync(contract, 'utf8');
const versionLine = `> 版本：\`${pkg.name}@${next}\`，${new Date().toISOString().slice(0, 10)}。`;
const after = before.replace(/^> 版本：`dsh-session-webhook@[^`]+`，\d{4}-\d{2}-\d{2}。/m, versionLine);
assert(after !== before, 'docs/TOOL-CONTRACT.md 的版本行格式不符合预期');
// 文档更新仍走显式 UTF-8 写入，修改范围只是一行版本号。
const { writeFileSync } = await import('node:fs');
writeFileSync(contract, after);
execFileSync('git', ['add', 'package.json', 'package-lock.json', 'docs/TOOL-CONTRACT.md'], { cwd: root, stdio: 'inherit' });
execFileSync('git', ['commit', '-S', '-m', `chore(release): 发布 ${tag}`,
    '-m', `- 更新 package 版本与依赖锁中的版本。\n- 同步工具契约版本。\n- 验证：npm run check；完整签名与候选包校验由 tag 触发的 CI 执行。`], { cwd: root, stdio: 'inherit' });
execFileSync('git', ['tag', '-s', tag, '-m', `发布 ${tag}`], { cwd: root, stdio: 'inherit' });
execFileSync('git', ['verify-commit', 'HEAD'], { cwd: root, stdio: 'inherit' });
execFileSync('git', ['verify-tag', tag], { cwd: root, stdio: 'inherit' });
console.log(`\n已创建签名版本提交与 ${tag}，尚未推送、尚未发包。`);
console.log(`推送命令：git push origin master && git push origin ${tag}`);
console.log('随后必须在 GitHub Actions 人工审批 npm-publish；tag 本身不会绕过审批。');
