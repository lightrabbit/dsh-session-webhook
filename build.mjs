/**
 * 构建入口（`npm run build` → `node build.mjs`）。
 *
 * 两半产物，路径都被 profile 的 `link:` 安装钉死，不能改：
 *   host   —— src/host/*.ts --(tsc 直出 ESM)--> lib/index.js + lib/*.js
 *              宿主侧只依赖 `node:*` 与 `@deepseek-ai/*`，没有第三方 CJS 包，
 *              所以不需要打包；留着 import 说明符比 bundle 更好审计。
 *   client —— src/client/main.ts --(esbuild 单文件)--> 套 __ModuleLoader__ 壳 --> lib/client.js
 *              浏览器侧必须是一个自包含文件，且 `require('react')` 只能在 factory
 *              作用域里出现（壳由本文件生成，不写在 main.ts 里，见下）。
 *
 * 用法：node build.mjs [host|client|all]（默认 all）
 */
import { spawnSync } from 'node:child_process';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const packageRoot = dirname(fileURLToPath(import.meta.url));
const libDir = resolve(packageRoot, 'lib');

/** 客户端模块表的包 id：必须与 package.json 的 name 一致。 */
const CLIENT_PLUGIN_ID = 'dsh-session-webhook';

/**
 * 定位 TypeScript 编译器：优先用本仓库 devDependencies 锁定的版本，
 * 缺失时回落到 PATH 上的全局 tsc（任务环境里是 5.9.3）。
 */
function resolveTsc() {
  const local = resolve(packageRoot, 'node_modules', '.bin', 'tsc');
  if (spawnSync(local, ['--version'], { stdio: 'ignore' }).status === 0) return local;
  if (spawnSync('tsc', ['--version'], { stdio: 'ignore' }).status === 0) return 'tsc';
  throw new Error('build: 找不到 tsc（npm i -D typescript 或全局安装 typescript）');
}

/** 用 tsc 编译 host 半边；产物直接落到 lib/。 */
function buildHost() {
  const tsc = resolveTsc();
  const result = spawnSync(tsc, ['-p', resolve(packageRoot, 'tsconfig.host.json')], {
    cwd: packageRoot,
    stdio: 'inherit',
  });
  if (result.status !== 0) throw new Error(`build: tsc 失败（exit ${String(result.status)}）`);
  console.log('build: host → lib/index.js + lib/*.js');
}

/**
 * 用 esbuild 打 client 单文件，并套上模块表壳。
 *
 * 为什么壳必须在这里生成、而不是写在 main.ts 里：`external: ['react']` +
 * `format: 'cjs'` 会把 `import * as React from 'react'` 变成模块体**顶层**的
 * `require("react")`。如果壳和业务代码同处一个入口，这行 require 会在 factory
 * 之外求值，那里没有 require，页面直接白屏。把 bundle 整段塞进 factory 体里，
 * require 才拿得到模块表注入的实现。
 */
async function buildClient() {
  const result = await build({
    entryPoints: [resolve(packageRoot, 'src', 'client', 'main.ts')],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: ['chrome100'],
    jsx: 'automatic',
    // React 与 react/jsx-runtime 都由宿主的 static module table 提供（dsh-web-frontend 的
    // staticModules 里就列着 react / react/jsx-runtime / react-dom / react-dom/client），
    // 打进产物会出现两份 React。jsx-runtime 是 TSX automatic runtime 用的 specifier。
    external: ['react', 'react-dom', 'react/jsx-runtime', 'react-dom/client'],
    write: false,
    legalComments: 'none',
    charset: 'utf8',
    logLevel: 'warning',
  });
  const bundled = result.outputFiles?.[0]?.text;
  if (bundled === undefined || bundled === '') throw new Error('build: esbuild 没有产出 client bundle');

  const wrapped = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(CLIENT_PLUGIN_ID)},
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
${bundled}
    return module.exports;
  }
});
`;

  await mkdir(libDir, { recursive: true });
  // 先写临时文件再原子改名：线上进程/浏览器随时可能在读这个文件。
  const target = join(libDir, 'client.js');
  const temporary = `${target}.${String(process.pid)}.tmp`;
  await writeFile(temporary, wrapped, 'utf8');
  await rename(temporary, target);
  console.log(`build: client → ${target}（${String(Buffer.byteLength(wrapped))} bytes）`);

  // 兼容镜像：根 client.js 是 v1 原型时代的产物路径。dsh-client-modules 把
  // 「manifest → exports["./client"]」永久缓存在进程里，所以
  // 在跑着的进程重启之前，它仍按启动时缓存的旧路径读根 client.js。
  //
  // 这里只在根 client.js 仍然存在时才镜像一份，保证两条路径内容永不漂移；
  // 重启后删掉根 client.js，这个镜像就自动停止（无需改代码）。
  const legacy = join(packageRoot, 'client.js');
  if (existsSync(legacy)) {
    const legacyTemporary = `${legacy}.${String(process.pid)}.tmp`;
    await writeFile(legacyTemporary, wrapped, 'utf8');
    await rename(legacyTemporary, legacy);
    console.log(`build: client → ${legacy}（兼容镜像，重启后删除该文件即可停用）`);
  }
}

const target = process.argv[2] ?? 'all';
if (target === 'host' || target === 'all') buildHost();
if (target === 'client' || target === 'all') await buildClient();
if (target !== 'host' && target !== 'client' && target !== 'all') {
  throw new Error(`build: 未知目标 ${JSON.stringify(target)}（可用 host|client|all）`);
}
