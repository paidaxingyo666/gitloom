// 三方合并各用例文件共用的环境：真实后端 + 真实仓库。GITLOOM_WEBKIT 指向 WebKit 可执行文件时改用它运行。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before } from 'node:test';
import { chromium, webkit } from '@playwright/test';
import { browserExecutable, startEnv } from './env.mjs';
import { isolatedGitEnv } from './fixture.mjs';

const WEBKIT = process.env.GITLOOM_WEBKIT;
export const SHOTS = process.env.GITLOOM_SHOTS;
export let env;
export let genv;
let browser;
// macOS 上 Ctrl+单击由系统变成右键，界面平台须与运行浏览器的系统一致才能覆盖这条路径。
export const HOST = process.platform === 'darwin' ? 'macos' : 'windows';
export const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
let seq = 0;
let current;

before(async () => {
  // 上次运行留下的界面偏好（例如按目录分组）会影响用例。
  if (process.env.GITLOOM_E2E_DIR) fs.rmSync(path.join(process.env.GITLOOM_E2E_DIR, 'data'), { recursive: true, force: true });
  env = await startEnv({ vite: process.env.GITLOOM_VITE, dir: process.env.GITLOOM_E2E_DIR, noBuild: !!process.env.GITLOOM_NO_BUILD, project: null });
  genv = { ...isolatedGitEnv(env.demo), GIT_EDITOR: 'true' };
  browser = WEBKIT ? await webkit.launch({ executablePath: WEBKIT }) : await chromium.launch({ executablePath: browserExecutable() });
});
after(async () => {
  await browser?.close();
  env?.stop();
});

// 失败时留一张现场截图。
afterEach(async (t) => {
  if (SHOTS && current && !current.isClosed()) await current.screenshot({ path: path.join(SHOTS, `failed-${t.name.slice(0, 12).replace(/\W+/g, '')}${seq}.png`) }).catch(() => {});
});

/** 每个用例使用自己的新仓库。 */
export function repo(name) {
  const cwd = path.join(env.dir, 'repos', `${process.pid}-${++seq}-${name}`);
  fs.mkdirSync(cwd, { recursive: true });
  const git = (...a) => execFileSync('git', a, { cwd, env: genv, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trimEnd();
  const tryGit = (...a) => {
    try {
      git(...a);
    } catch {
      // 预期以冲突结束。
    }
  };
  const write = (p, t) => {
    fs.mkdirSync(path.dirname(path.join(cwd, p)), { recursive: true });
    fs.writeFileSync(path.join(cwd, p), t);
  };
  const read = (p) => fs.readFileSync(path.join(cwd, p), 'utf8');
  const commit = (m) => {
    git('add', '-A');
    git('commit', '-q', '-m', m);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  return { cwd, git, tryGit, write, read, commit, unmerged: () => git('diff', '--name-only', '--diff-filter=U') };
}

/** main 与 feature 各改一些文件；run 决定如何进入冲突。 */
export function conflicted(name, base, ours, theirs, run = (r) => r.tryGit('merge', 'feature')) {
  const r = repo(name);
  const put = (files) => {
    for (const [p, t] of Object.entries(files)) t === null ? fs.rmSync(path.join(r.cwd, p)) : r.write(p, t);
  };
  put({ '.keep': '', ...base });
  r.commit('base');
  r.git('checkout', '-q', '-b', 'feature');
  put(theirs);
  r.commit('Feature change\n\nline two\nline three\nline four');
  r.git('checkout', '-q', 'main');
  put(ours);
  r.commit('Main change');
  run(r);
  return r;
}

export async function open(r, opts = {}) {
  const context = await browser.newContext({ viewport: opts.viewport ?? { width: 1440, height: 900 }, locale: opts.locale ?? 'en-US', ...(WEBKIT ? null : { permissions: ['clipboard-read', 'clipboard-write'] }) });
  const page = await context.newPage();
  page.errors = [];
  page.setDefaultTimeout(6000);
  if (process.env.GITLOOM_DEBUG) page.on('console', (m) => console.log('[page]', m.text().slice(0, 600)));
  current = page;
  page.on('pageerror', (e) => page.errors.push(String(e)));
  const url = new URL(env.url);
  url.searchParams.set('project', r.cwd);
  url.searchParams.set('platform', opts.platform ?? HOST);
  await env.rpc('app.patchSettings', { patch: { appearance: { theme: opts.theme ?? 'dark' } } });
  await page.goto(url.href);
  await page.evaluate(async () => {
    const { useProject } = await import('/src/state/project.ts');
    while (!useProject.getState().ready || !useProject.getState().project) await new Promise((r) => setTimeout(r, 30));
  });
  // 开发服务器的报错浮层会盖住整个窗口。
  await page.addStyleTag({ content: 'vite-error-overlay { display: none }' });
  // 长期运行的 vite 可能缓存了较早的功能清单，这里确保已登记。
  await page.evaluate(() => import('/src/features/merge/register.ts'));
  return page;
}

/** 调用其他功能使用的服务；结果存到 window.result。 */
export const call = (page, name, ...args) =>
  page.evaluate(
    async ([n, a]) => {
      const { services } = await import('/src/services.ts');
      window.result = undefined;
      void services[n](...a).then((v) => (window.result = v));
    },
    [name, args],
  );
export const result = (page) => page.waitForFunction(() => window.result !== undefined).then((h) => h.evaluate(() => window.result));
export const dialog = (page, title) => page.getByRole('dialog', { name: title });
export const button = (page, name) => page.getByRole('button', { name, exact: true });
export const status = (page, text) => page.getByTestId('merge-status').getByText(text, { exact: true }).waitFor();
export const text = (page, pane = 'base') =>
  page.evaluate((p) => {
    const el = document.querySelector(`[data-testid=merge-${p}] .cm-content`);
    return (el.cmTile?.root.view ?? el.cmView?.rootView.view).state.doc.toString();
  }, pane);
export const icon = (page, pane, action, n = 0) => page.getByTestId(`merge-${pane}`).locator(`[data-action^="${action}:"]`).nth(n);
export const settle = (page) => page.waitForTimeout(400);
export const shot = async (page, name) => {
  if (!SHOTS) return;
  await settle(page);
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};
export async function close(page) {
  assert.deepEqual(page.errors, []);
  await page.context().close();
}
export async function merge(r, opts) {
  const page = await open(r, opts);
  await call(page, 'resolveConflicts', undefined, { file: { root: r.cwd, path: 'a.txt' } });
  await status(page, opts?.status ?? /\d+ (change|conflict)/);
  return page;
}

export const L = (...x) => x.join('\n') + '\n';
export const BASE = L('one', 'two', 'three', 'x', 'five', 'six', 'seven', 'eight', 'nine');
export const OURS = L('one', 'two LEFT', 'three', 'z', 'five', 'six', 'seven', 'eight', 'nine');
export const THEIRS = L('one', 'two', 'three', 'y', 'five', 'six', 'seven', 'eight RIGHT', 'nine');
export const simple = (name, run) => conflicted(name, { 'a.txt': BASE }, { 'a.txt': OURS }, { 'a.txt': THEIRS }, run);
