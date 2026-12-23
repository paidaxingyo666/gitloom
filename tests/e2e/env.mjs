// 启动一套隔离环境：演示仓库 + devserver（真实 Rust 后端）+ vite。
// 用法：node tests/e2e/env.mjs [--dir <目录>] [--port <vite 端口>] [--dev <后端端口>] [--project shop-app|.] [--vite <已运行的地址>] [--no-build]
// 打印一行 JSON（含 url），按 Ctrl+C 结束。也可以 import { startEnv } 在脚本里使用。
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFixture, isolatedGitEnv } from './fixture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const freePort = () =>
  new Promise((res, rej) => {
    const s = net.createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });

export async function startEnv(opts = {}) {
  const dir = fs.realpathSync(opts.dir ? (fs.mkdirSync(opts.dir, { recursive: true }), opts.dir) : fs.mkdtempSync(path.join(os.tmpdir(), 'gitloom-e2e-')));
  const demo = path.join(dir, 'demo');
  if (!fs.existsSync(demo)) createFixture(demo);
  const devPort = opts.dev ?? (await freePort());
  const vitePort = opts.port ?? (await freePort());
  const token = 'dev';
  const target = process.env.CARGO_TARGET_DIR ?? path.join(ROOT, 'target');
  const exe = path.join(target, 'debug', process.platform === 'win32' ? 'devserver.exe' : 'devserver');
  if (!opts.noBuild) execFileSync('cargo', ['build', '-q', '-p', 'devserver'], { cwd: ROOT, stdio: 'inherit' });
  const procs = [];
  const run = (cmd, args, extra, ready) =>
    new Promise((resolve, reject) => {
      const p = spawn(cmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], ...extra });
      procs.push(p);
      let out = '';
      const onData = (d) => {
        out += d;
        if (out.includes(ready)) resolve(p);
      };
      p.stdout.on('data', onData);
      p.stderr.on('data', onData);
      p.once('exit', (c) => reject(new Error(`${cmd} exited ${c}: ${out.slice(-2000)}`)));
    });
  await run(exe, [], { env: { ...isolatedGitEnv(demo), GITLOOM_DEV_PORT: String(devPort), GITLOOM_DEV_TOKEN: token, GITLOOM_DATA_DIR: path.join(dir, 'data') } }, 'gitloom devserver');
  // 可复用已在运行的 vite（--vite 或 GITLOOM_VITE），多套环境并行时各自只起后端。
  const shared = opts.vite ?? process.env.GITLOOM_VITE;
  if (!shared)
    await run(process.execPath, [path.join(ROOT, 'node_modules/vite/bin/vite.js'), '--port', String(vitePort), '--strictPort'], {}, `:${vitePort}`);
  const project = opts.project === undefined ? path.join(demo, 'shop-app') : opts.project ? path.join(demo, opts.project) : null;
  const q = new URLSearchParams({ dev: String(devPort), token });
  if (project) q.set('project', project);
  const rpc = async (cmd, args = {}) => {
    const r = await (await fetch(`http://127.0.0.1:${devPort}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-token': token }, body: JSON.stringify({ cmd, args }) })).json();
    if (r.err) throw Object.assign(new Error(r.err.message), r.err);
    return r.ok;
  };
  /** 用例自行写入会执行命令的配置后，预先确认信任，免得页面停在询问对话框。 */
  const trust = async (path) => {
    try {
      const p = await rpc('project.open', { path });
      await rpc('project.close', { project: p.id });
    } catch (e) {
      if (e.code !== 'untrustedConfig') throw e;
      await rpc('project.trustConfig', { repositories: e.details.repositories.map(({ root, fingerprint }) => ({ root, fingerprint })) });
    }
  };
  const git = (cwd, ...args) => execFileSync('git', args, { cwd: path.join(demo, cwd), env: isolatedGitEnv(demo) }).toString().trimEnd();
  return { dir, demo, url: `${shared ?? `http://127.0.0.1:${vitePort}`}/?${q}`, rpc, trust, git, stop: () => procs.forEach((p) => p.kill()) };
}

/** 使用本机已缓存的 Chromium，避免重新下载浏览器。 */
export function browserExecutable() {
  if (process.env.PW_EXE) return process.env.PW_EXE;
  const base = { darwin: path.join(os.homedir(), 'Library/Caches/ms-playwright'), win32: path.join(os.homedir(), 'AppData/Local/ms-playwright'), linux: path.join(os.homedir(), '.cache/ms-playwright') }[process.platform];
  if (!base || !fs.existsSync(base)) return undefined;
  for (const d of fs.readdirSync(base).filter((d) => d.startsWith('chromium_headless_shell-')).sort().reverse()) {
    for (const sub of fs.readdirSync(path.join(base, d))) {
      for (const n of ['chrome-headless-shell', 'headless_shell', 'chrome-headless-shell.exe']) {
        const f = path.join(base, d, sub, n);
        if (fs.existsSync(f)) return f;
      }
    }
  }
  return undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (n) => {
    const i = process.argv.indexOf(`--${n}`);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const env = await startEnv({ dir: arg('dir'), port: arg('port') && Number(arg('port')), dev: arg('dev') && Number(arg('dev')), project: arg('project'), vite: arg('vite'), noBuild: process.argv.includes('--no-build') });
  console.log(JSON.stringify({ url: env.url, demo: env.demo }));
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => (env.stop(), process.exit(0)));
}
