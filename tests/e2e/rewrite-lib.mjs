// 历史改写各测试文件共用的环境与操作。每个文件独立启动后端，可以并行。
// GITLOOM_VITE 复用已运行的 vite，GITLOOM_NO_BUILD 跳过后端构建，GITLOOM_E2E_DIR 指定数据目录，
// GITLOOM_SHOTS 指定截图目录，GITLOOM_WEBKIT 给出 WebKit 可执行文件时改用 WebKit。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from '@playwright/test';
import { browserExecutable, startEnv } from './env.mjs';

export const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const shots = process.env.GITLOOM_SHOTS;
const features = fileURLToPath(new URL('../../src/features', import.meta.url));
export const registers = fs.readdirSync(features).flatMap((d) => ['register.ts', 'register.tsx'].filter((f) => fs.existsSync(path.join(features, d, f))).map((f) => `/src/features/${d}/${f}`));
export let env;
let browser, seq = 0;

before(async () => {
  if (shots) fs.mkdirSync(shots, { recursive: true });
  env = await startEnv({ dir: process.env.GITLOOM_E2E_DIR && path.join(process.env.GITLOOM_E2E_DIR, String(process.pid)), noBuild: !!process.env.GITLOOM_NO_BUILD });
  const exe = process.env.GITLOOM_WEBKIT;
  browser = await (exe ? webkit.launch({ executablePath: exe }) : chromium.launch({ executablePath: browserExecutable() }));
});
after(async () => {
  await browser?.close();
  env?.stop();
  if (env) fs.rmSync(env.dir, { recursive: true, force: true });
});

/** 每个用例使用自己新建的仓库，互不影响。 */
export function newRepo() {
  const name = `rw-${process.pid}-${++seq}`;
  const cwd = path.join(env.demo, name);
  fs.mkdirSync(cwd);
  const git = (...a) => env.git(name, ...a);
  const read = (p) => fs.readFileSync(path.join(cwd, p), 'utf8');
  const write = (p, s) => fs.writeFileSync(path.join(cwd, p), s);
  let clock = 1_760_000_000;
  const commit = (message, files) => {
    for (const [p, s] of Object.entries(files)) write(p, s);
    git('add', '-A');
    clock += 60;
    git('commit', '-q', '-m', message, '--date', `${clock} +0800`);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  commit('Initial commit', { 'base.txt': 'base\n', 'shared.txt': 'one\ntwo\nthree\n' });
  const log = (n = 20, ref = 'HEAD') => git('log', '--format=%s', `-${n}`, '--first-parent', ref).split('\n');
  return { name, cwd: fs.realpathSync(cwd), git, read, write, commit, log };
}

/** 反复检查直到为真；仓库结果与页面状态都用它等待。 */
export async function until(check, timeout = 20000) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`等待超时：${check}`);
    await new Promise((res) => setTimeout(res, 60));
  }
}

export async function open(r, fn, { ui = {}, theme, query = {}, size = [1360, 860], server = env, prepare } = {}) {
  const ctx = await browser.newContext({ viewport: { width: size[0], height: size[1] }, locale: 'en-US', colorScheme: theme ?? 'dark' });
  const page = await ctx.newPage();
  page.setDefaultTimeout(20000);
  // 其他文件的编译错误遮罩会挡住点击；功能本身的错误由 pageerror 发现。
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => document.head.appendChild(document.createElement('style')).append('vite-error-overlay{display:none}')));
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.stack ?? e)));
  const url = new URL(server.url);
  url.searchParams.set('project', r.cwd);
  url.searchParams.set('lang', 'en');
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  await prepare?.(page);
  try {
    await page.goto(url.href);
    await until(() => page.evaluate(async () => (await import('/src/state/project.ts')).useProject.getState().repos.length > 0), 20000);
    // 长期运行的 vite 不会把启动后新增的 register.ts 加进 glob，这里补齐；已加载的模块不会重复执行。
    await page.evaluate((list) => Promise.all(list.map((f) => import(f).catch((e) => console.error(f, e)))), registers);
    await until(() => page.evaluate(async () => (await import('/src/app/serviceUtil.ts')).hasService('rebaseOnto')));
    await page.evaluate(async (v) => {
      const { setUiState } = await import('/src/state/settings.ts');
      for (const [k, x] of Object.entries(v)) setUiState(k, x);
    }, ui);
    await fn(page);
    assert.deepEqual(errors, []);
  } catch (e) {
    if (shots) await page.screenshot({ path: path.join(shots, `failed-${r.name.split('-').at(-1)}.png`) }).catch(() => {});
    if (errors.length) e.message += `\n${errors.join('\n')}`;
    throw e;
  } finally {
    await ctx.close();
  }
}

/** 调用服务但不等待：多数服务会先打开对话框。 */
export const call = (page, name, ...args) =>
  page.evaluate(
    async ([n, a]) => {
      const { services } = await import('/src/services.ts');
      void services[n](...a);
    },
    [name, args],
  );
export const action = async (page, id) => {
  const ok = await page.evaluate(async (i) => {
    const { getAction, runAction } = await import('/src/actions/registry.ts');
    const { useProject } = await import('/src/state/project.ts');
    return runAction(i) || `${getAction(i)?.isEnabled} ${JSON.stringify(useProject.getState().repos)}`;
  }, id);
  assert.equal(ok, true);
};
export const commitOf = async (r, rev) => (await env.rpc('log.details', { commits: [{ root: r.cwd, hash: r.git('rev-parse', rev) }] }))[0];
export const dialog = (page, title) => page.getByRole('dialog', { name: title }).or(page.getByRole('alertdialog', { name: title })).last();
export const note = (page, text) => page.locator('.noti-balloon', { hasText: text }).last();
export async function shot(page, name) {
  if (!shots) return;
  for (const theme of ['dark', 'light']) {
    await page.emulateMedia({ colorScheme: theme });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(shots, `${name}-${theme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'dark' });
}

export const button = (scope, name) => scope.getByRole('button', { name, exact: true });
export const act = (page, title, text) => note(page, title).getByText(text, { exact: true }).click();
export const shared = (a) => `one\n${a}\nthree\n`;

/** main 与 topic 对同一行作了不同修改。 */
export function conflicting() {
  const r = newRepo();
  r.git('checkout', '-q', '-b', 'topic');
  r.commit('Topic change', { 'shared.txt': shared('topic') });
  r.git('checkout', '-q', 'main');
  r.commit('Main change', { 'shared.txt': shared('main') });
  return r;
}
export async function resolve(page, side) {
  const d = dialog(page, 'Conflicts');
  await d.locator('.vl-row', { hasText: 'shared.txt' }).click();
  await button(d, `Accept ${side}`).click();
  await d.waitFor({ state: 'detached' });
}
export const dirty = (r) => r.git('--no-optional-locks', 'status', '--porcelain');

/** 五个互不冲突的提交：c1…c5。 */
export function five() {
  const r = newRepo();
  for (let i = 1; i <= 5; i++) r.commit(`c${i}`, { [`f${i}.txt`]: `${i}\n` });
  return r;
}

/** 把两个仓库放进同一个目录，作为多仓库项目打开。 */
export function groupOf(...repos) {
  const name = `rwg-${process.pid}-${++seq}`;
  fs.mkdirSync(path.join(env.demo, name));
  const cwd = path.join(fs.realpathSync(env.demo), name);
  const members = repos.map((r, i) => {
    fs.renameSync(r.cwd, path.join(cwd, `r${i}`));
    const git = (...a) => env.git(`${name}/r${i}`, ...a);
    const at = (p) => path.join(cwd, `r${i}`, p);
    return { cwd: path.join(cwd, `r${i}`), git, read: (p) => fs.readFileSync(at(p), 'utf8'), write: (p, s) => fs.writeFileSync(at(p), s), log: (n = 10) => git('log', '--format=%s', `-${n}`).split('\n') };
  });
  return { name, cwd, members };
}

/** 等界面看到仓库处于某状态。 */
export const state = (page, want, i = 0) => until(() => page.evaluate(async ([w, n]) => (await import('/src/state/project.ts')).useProject.getState().repos[n]?.state === w, [want, i]));

/** 拦截某个后端命令。reply 返回 undefined 时照常发给后端。 */
export const intercept = (page, cmd, reply) =>
  page.route('**/rpc', async (route) => {
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() : null;
    const r = body?.cmd === cmd ? await reply(body.args) : undefined;
    if (r === undefined) return route.fallback();
    return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify(r) });
  });

/** 仓库里的结果先于界面收尾出现；紧接着再发起操作会被忙碌保护拦下。 */
export const idle = (page, root) => until(() => page.evaluate(async (r) => !(await import('/src/features/rewrite/common.ts')).isBusy(r), root));
