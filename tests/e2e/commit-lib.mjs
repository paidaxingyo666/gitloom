// 提交窗口用例的公共部分：环境、每个用例的初始设置与界面操作。
// GITLOOM_ENGINE=webkit 改用 WebKit（macOS 桌面版的内核）；GITLOOM_SHOTS 指定截图目录。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach } from 'node:test';
import { chromium, webkit } from '@playwright/test';
import { browserExecutable, startEnv } from './env.mjs';
import { isolatedGitEnv } from './fixture.mjs';

export const SHOTS = process.env.GITLOOM_SHOTS;
export const engine = process.env.GITLOOM_ENGINE === 'webkit' ? 'webkit' : 'chromium';
export let env, genv, page;
let browser;
let seq = 0;

function webkitExecutable() {
  const cache = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  const dir = fs.existsSync(cache) && fs.readdirSync(cache).filter((d) => d.startsWith('webkit-')).sort().pop();
  return dir ? path.join(cache, dir, 'pw_run.sh') : undefined;
}

before(async () => {
  env = await startEnv({ vite: process.env.GITLOOM_VITE, dir: process.env.GITLOOM_E2E_DIR, noBuild: !!process.env.GITLOOM_NO_BUILD, project: null });
  genv = { ...isolatedGitEnv(env.demo), GIT_EDITOR: 'true' };
  browser = engine === 'webkit' ? await webkit.launch({ executablePath: webkitExecutable() }) : await chromium.launch({ executablePath: browserExecutable() });
});
after(async () => {
  await browser?.close();
  env?.stop();
});
beforeEach(() => settings({}));
afterEach(async (t) => {
  if (page && !page.isClosed()) {
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `last-${t.name.split(' ')[0]}.png`) }).catch(() => {});
    await page.context().close();
  }
});

export const settings = (patch) =>
  env.rpc('app.patchSettings', {
    patch: {
      appearance: { language: 'en', theme: 'dark' },
      git: { stagingAreaEnabled: false, runHooks: true, warnAboutCrlf: true },
      commit: { signOff: false, clearInitialMessage: false },
      changes: { showIgnored: false, groupByDirectory: false, changelistsEnabled: true, partialChangelistsEnabled: true, groupByRepository: true, createChangelistsAutomatically: false, deleteEmptyInactiveList: 'ask' },
      ui: { 'commit.commitAll': true, 'commit.setUserNameGlobally': false, 'commit.rollbackDeleteAdded': false },
      ...patch,
    },
  });

export const freshDir = (suffix = '') => path.join(env.dir, 'repos', `${process.pid}-${++seq}${suffix}`);

export function repo(files = { 'a.txt': 'a\n', 'b.txt': 'b\n', 'dir/c.txt': 'c\n' }, at) {
  const cwd = at ?? freshDir();
  fs.mkdirSync(cwd, { recursive: true });
  const git = (...a) => execFileSync('git', a, { cwd, env: genv, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trimEnd();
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
  for (const [p, t] of Object.entries(files)) write(p, t);
  commit('base');
  return { cwd, git, write, read, commit, exists: (p) => fs.existsSync(path.join(cwd, p)), names: (rev = 'HEAD') => git('show', '--name-only', '--format=', rev).split('\n').filter(Boolean).sort() };
}

/** main 与 feature 改了同一个文件，合并停在冲突。 */
export function conflicted() {
  const r = repo({ 'x.txt': 'base\n', 'y.txt': 'y\n' });
  r.git('checkout', '-q', '-b', 'feature');
  r.write('x.txt', 'theirs\n');
  r.write('y.txt', 'y theirs\n');
  r.commit('Feature');
  r.git('checkout', '-q', 'main');
  r.write('x.txt', 'ours\n');
  r.commit('Main');
  assert.throws(() => r.git('merge', 'feature'));
  return r;
}

export async function open(cwd, o = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'en-US', ...o.context });
  page = await context.newPage();
  page.setDefaultTimeout(6000);
  if (process.env.GITLOOM_DEBUG) page.on('console', (m) => console.log('[page]', m.text().slice(0, 500)));
  await page.addInitScript(() => new MutationObserver(() => document.querySelector('vite-error-overlay')?.remove()).observe(document, { childList: true, subtree: true }));
  const url = new URL(env.url);
  url.searchParams.set('project', cwd);
  url.searchParams.set('platform', o.platform ?? 'windows');
  await page.goto(url.href);
  await page.locator('.cmt-buttons').waitFor({ timeout: 15000 });
  await until(() => page.evaluate(async () => (await import('/src/features/commit/message.ts')).useMessage.getState().ready), '提交面板就绪');
}

export const row = (name) => page.locator('.cmt-tree').getByRole('treeitem').filter({ hasText: name }).first();
export const check = (name) => row(name).locator('.tr-check').click();
export const state = async (name) => row(name).getAttribute('aria-checked');
export const editor = () => page.locator('.cmt-message .cm-content');
export const type = async (t) => {
  // 提交、检查期间消息框只读。
  await page.locator('.cmt-buttons-main button:enabled:not([aria-disabled=true])').first().waitFor();
  await editor().click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(t);
};
export const message = () => editor().evaluate((e) => [...e.querySelectorAll('.cm-line')].map((l) => l.textContent).join('\n'));
export const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
export const commitButton = (name = 'Commit') => page.locator('.cmt-buttons-main').getByRole('button', { name, exact: true }).first();
export const dialog = (title) => page.locator('[role=dialog], [role=alertdialog]').filter({ hasText: title });
export const menuItem = (name) => page.getByRole('menuitem', { name }).first();
export const toast = (text) => page.getByText(text).first().waitFor();
export const until = async (fn, what) => {
  const end = Date.now() + 6000;
  for (;;) {
    let v;
    try {
      v = await fn();
    } catch {
      v = false;
    }
    if (v) return v;
    if (Date.now() > end) assert.fail(`等待超时：${what ?? fn}`);
    await new Promise((r) => setTimeout(r, 60));
  }
};
export const drag = async (from, to) => {
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  await page.mouse.move(a.x + 80, a.y + 10);
  await page.mouse.down();
  await page.mouse.move(a.x + 90, a.y + 20, { steps: 3 });
  await page.mouse.move(b.x + 80, b.y + 12, { steps: 5 });
  await page.mouse.up();
};
/** 当前项目参数，供直接调用后端。 */
export const req = () => page.evaluate(async () => ({ project: (await import('/src/state/project.ts')).useProject.getState().project.id }));
export const snapshot = async () => env.rpc('changes.get', await req());
export const shot = (name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `${name}.png`) }) : undefined);
