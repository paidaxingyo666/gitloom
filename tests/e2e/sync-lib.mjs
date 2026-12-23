// 同步功能各用例文件共用：启动环境、还原仓库、打开页面。
// GITLOOM_VITE 复用已运行的 vite；GITLOOM_NO_BUILD 跳过后端构建；GITLOOM_SHOTS 指定截图目录；GITLOOM_BROWSER=webkit 换用 WebKit（PW_WEBKIT 可指定可执行文件）。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, webkit } from '@playwright/test';
import { browserExecutable, startEnv } from './env.mjs';

export const mac = process.platform === 'darwin';
export const mod = mac ? 'Meta' : 'Control';
export const SHOTS = process.env.GITLOOM_SHOTS;
const WEBKIT = process.env.GITLOOM_BROWSER === 'webkit';
export let env, browser, base;

function webkitExecutable() {
  if (process.env.PW_WEBKIT) return process.env.PW_WEBKIT;
  const cache = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  const dirs = fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => d.startsWith('webkit-')) : [];
  const last = dirs.sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))[0];
  return last && path.join(cache, last, 'pw_run.sh');
}


export const app = (...a) => env.git('shop-app', ...a);
export const api = (...a) => env.git('shop-api', ...a);
export const bare = (...a) => env.git('shop-app.git', ...a);
export const other = (...a) => env.git('other-clone', ...a);
export const file = (repo, p) => path.join(env.demo, repo, p);
export const write = (repo, p, s) => (fs.mkdirSync(path.dirname(file(repo, p)), { recursive: true }), fs.writeFileSync(file(repo, p), s));
export const read = (repo, p) => fs.readFileSync(file(repo, p), 'utf8');
export const quiet = (fn) => {
  try {
    fn();
  } catch {}
};
export const branches = (git, prefix) => git('for-each-ref', '--format=%(refname) %(objectname)', prefix).split('\n').filter(Boolean).map((l) => l.split(' '));

/** 在用例文件最外层的 before 中调用。 */
export async function setup() {
  env = await startEnv({ noBuild: !!process.env.GITLOOM_NO_BUILD });
  browser = WEBKIT ? await webkit.launch({ executablePath: webkitExecutable() }) : await chromium.launch({ executablePath: browserExecutable() });
  app('reset', '-q', '--hard');
  app('clean', '-fdq');
  api('checkout', '-q', '.');
  base = { local: app('rev-parse', 'main'), tracked: app('rev-parse', 'origin/main'), remote: bare('rev-parse', 'main'), api: api('rev-parse', 'main'), refs: branches(bare, 'refs/heads') };
}
export async function teardown() {
  await browser?.close();
  env?.stop();
  if (env) fs.rmSync(env.dir, { recursive: true, force: true });
}

/** 每个用例从相同状态开始：本地与远程各领先两个提交，工作区干净。 */
export function reset() {
  for (const op of ['merge', 'rebase']) quiet(() => execFileSync('git', [op, '--abort'], { cwd: file('shop-app', ''), stdio: 'ignore' }));
  app('checkout', '-qf', '-B', 'main', base.local);
  app('clean', '-fdq');
  app('stash', 'clear');
  for (const [ref] of branches(app, 'refs/heads')) if (/\/(e2e|空)/.test(ref)) app('update-ref', '-d', ref);
  for (const [ref] of branches(app, 'refs/remotes')) if (/e2e/.test(ref)) app('update-ref', '-d', ref);
  app('update-ref', 'refs/remotes/origin/main', base.tracked);
  app('branch', '-q', '--set-upstream-to', 'origin/main', 'main');
  for (const [ref] of branches(bare, 'refs/heads')) if (!base.refs.some(([r]) => r === ref)) bare('update-ref', '-d', ref);
  for (const [ref, hash] of base.refs) bare('update-ref', ref, hash);
  for (const t of bare('tag').split('\n').filter((t) => t.startsWith('e2e'))) bare('tag', '-d', t);
  for (const t of app('tag').split('\n').filter((t) => t.startsWith('e2e'))) app('tag', '-d', t);
  quiet(() => fs.rmSync(file('shop-app.git', 'hooks/pre-receive')));
  other('checkout', '-qf', '-B', 'main', base.remote);
  api('checkout', '-qf', 'main');
  for (const r of api('remote').split('\n').filter(Boolean)) api('remote', 'remove', r);
}

export const until = async (fn, msg, ms = 8000) => {
  for (const end = Date.now() + ms; ; ) {
    const r = await fn();
    if (r) return r;
    if (Date.now() > end) assert.fail(`timeout: ${msg}`);
    await new Promise((r) => setTimeout(r, 60));
  }
};
export const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `${name}.png`) }) : null);

const DEFAULTS = {
  git: { autoFetch: false, updateMethod: 'merge', autoUpdateIfPushRejected: false, pushTags: 'none', syncBranches: true, saveChangesPolicy: 'shelve', protectedBranches: ['master'], previewPushOnCommitAndPush: true, previewPushProtectedOnly: false, useCredentialHelper: true, fetchTagsMode: '' },
  ui: { 'sync.updateDontAsk': null, 'sync.pullOptions': null, 'sync.autoFetchSuggested': true, 'push.showDetails': null },
};

export async function withPage(fn, { project = 'shop-app', lang = 'en', theme = 'dark', git = {}, ui = {}, viewport = { width: 1440, height: 900 }, platform, init } = {}) {
  await env.rpc('app.patchSettings', { patch: { theme, ui: { ...DEFAULTS.ui, ...ui }, git: { ...DEFAULTS.git, ...git } } });
  const ctx = await browser.newContext({ viewport, locale: lang === 'en' ? 'en-US' : 'zh-CN', colorScheme: theme });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.stack ?? e)));
  const url = new URL(env.url);
  url.searchParams.set('project', project === '.' ? env.demo : file(project, ''));
  url.searchParams.set('lang', lang);
  if (platform) url.searchParams.set('platform', platform);
  await init?.(page, ctx);
  try {
    await page.goto(url.href);
    await page.addStyleTag({ content: 'vite-error-overlay { display: none }' });
    await page.locator('[data-tool-window="commit"]').waitFor({ timeout: 20000 });
    await until(() => page.evaluate(async () => (await import('/src/state/project.ts')).useProject.getState().ready), 'project ready', 20000);
    await fn(page);
    assert.deepEqual(errors, []);
  } catch (e) {
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'failed.png') });
    throw e;
  } finally {
    await ctx.close();
  }
}

/** 从其他功能会调用的入口触发，不等待对话框关闭。 */
export const call = (page, name, ...args) => page.evaluate(async ([n, a]) => void (await import('/src/services.ts')).services[n](...a), [name, args]);
export const dialog = (page) => page.locator('[role=dialog], [role=alertdialog]').last();
export const button = (page, name) => dialog(page).getByRole('button', { name, exact: true });
export const toast = (page, text) => page.getByText(text).first().waitFor();
export const pushTree = (page) => page.locator('.push-tree');
export const row = (page, text) => pushTree(page).locator('.vl-row', { hasText: text }).first();
export const link = (page, name) => pushTree(page).getByRole('button', { name, exact: true });
export const loaded = (page) => until(async () => (await page.locator('.push-tree').count()) && !(await pushTree(page).locator('.spinner').count()), 'push commits loaded');
/** 让本地基于远程最新提交，推送因此不会被拒。 */
export const upToRemote = () => {
  app('fetch', '-q', 'origin');
  app('rebase', '-q', 'origin/main');
};
export const upstreamCommit = (p, text, message = 'incoming') => {
  write('other-clone', p, text);
  other('add', '-A');
  other('commit', '-q', '-m', message);
  other('push', '-q', 'origin', 'HEAD:main');
};
