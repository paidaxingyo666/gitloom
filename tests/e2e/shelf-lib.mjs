// 搁置、贮藏与补丁用例共用的环境。GITLOOM_WEBKIT 指向 WebKit 可执行文件时改用它运行。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before } from 'node:test';
import { chromium, webkit } from '@playwright/test';
import { browserExecutable, startEnv } from './env.mjs';

const mac = process.platform === 'darwin';
export const mod = mac ? 'Meta' : 'Control';
const WEBKIT = process.env.GITLOOM_WEBKIT;
const SHOTS = process.env.GITLOOM_SHOTS;
export let env, repo, project, root;
let browser;

before(async () => {
  env = await startEnv({ noBuild: !!process.env.GITLOOM_NO_BUILD });
  browser = WEBKIT ? await webkit.launch({ executablePath: WEBKIT }) : await chromium.launch({ executablePath: browserExecutable() });
  repo = path.join(env.demo, 'shop-app');
});
after(async () => {
  await browser?.close();
  env?.stop();
  if (env) fs.rmSync(env.dir, { recursive: true, force: true });
});

export const abs = (p) => path.join(repo, p);
export const read = (p) => fs.readFileSync(abs(p), 'utf8');
export const write = (p, s) => (fs.mkdirSync(path.dirname(abs(p)), { recursive: true }), fs.writeFileSync(abs(p), s));
// 轮询时的 git status 会抢 index.lock，使应用正在执行的命令失败。
export const git = (...a) => env.git('shop-app', '--no-optional-locks', ...a);
export const status = () => git('status', '--porcelain', '-uall');
export const F = 'src/order.ts';
export const shot = (page, name) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `${name}.png`) }) : null);

export const until = async (fn, msg, ms = 8000) => {
  for (const end = Date.now() + ms; ; ) {
    let r;
    try {
      r = await fn();
    } catch (e) {
      r = null;
      msg = `${msg} (${e.message})`;
    }
    if (r) return r;
    if (Date.now() > end) assert.fail(`timeout: ${msg}`);
    await new Promise((r) => setTimeout(r, 60));
  }
};

export const shelves = (o = {}) => env.rpc('shelf.list', { project, includeDeleted: true, ...o });

/** 每个用例从干净的工作区开始，由 setup 写入改动。 */
export async function withPage(setup, fn, { lang = 'en', theme = 'dark', settings = {}, viewport = { width: 1440, height: 900 } } = {}) {
  git('reset', '-q', '--hard');
  git('clean', '-fdq');
  git('stash', 'clear');
  if (project) for (const l of await shelves()) await env.rpc('shelf.delete', { project, id: l.id, permanent: true });
  await setup();
  const ctx = await browser.newContext({ viewport, locale: lang === 'en' ? 'en-US' : 'zh-CN', colorScheme: theme, ...(WEBKIT ? null : { permissions: ['clipboard-read', 'clipboard-write'] }) });
  if (WEBKIT) // WebKit 的自动化环境不放行剪贴板，用内存中的一份代替。
    await ctx.addInitScript(() => {
      let text = '';
      Object.defineProperty(navigator, 'clipboard', { value: { readText: async () => text, writeText: async (t) => void (text = t) } });
    });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.stack ?? e)));
  try {
    await page.goto(`${env.url}&lang=${lang}`);
    // 开发服务器的编译错误浮层会挡住点击，与被测功能无关。
    await page.addStyleTag({ content: 'vite-error-overlay { display: none }' });
    await page.locator('[data-tool-window="commit"]').waitFor({ timeout: 20000 });
    [project, root] = await until(
      () =>
        page.evaluate(async () => {
          const s = (await import('/src/state/project.ts')).useProject.getState();
          const c = (await import('/src/state/changes.ts')).useChanges.getState().snapshot;
          return c && s.project && s.repos[0] ? [s.project.id, s.repos[0].root] : null;
        }),
      'project loaded',
      20000,
    );
    await page.evaluate(async (s) => (await import('/src/state/settings.ts')).patchSettings(s), { ...settings, git: { combinedStashesAndShelves: false, ...settings.git } });
    await page.evaluate(async () => (await import('/src/state/changes.ts')).reloadChanges(true));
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
export const item = (p, extra) => ({ root, path: p, ...extra });
export const dialog = (page) => page.locator('[role=dialog], [role=alertdialog]').last();
export const button = (page, name) => dialog(page).getByRole('button', { name, exact: true });
export const menuItem = (page, name) => page.getByRole('menuitem', { name, exact: true });
export const toast = (page, text) => page.getByText(text).first().waitFor();
export const tab = (page, name) => page.locator('[data-tool-window="commit"]').getByRole('tab', { name, exact: true }).click();
export const shelfTree = (page) => page.locator('[data-context="shelf"]:visible');
export const row = (page, text) => shelfTree(page).locator('.vl-row', { hasText: text }).first();
export const files = (page) => page.locator('[data-context="shelf.files"]');
export const clip = (page) => page.evaluate(() => navigator.clipboard.readText());

export const edit = (from, to, p = F) => write(p, read(p).replace(from, to));
export const firstLine = (p = F) => read(p).split('\n')[0];
export const change = () => write(F, `// shelved\n${read(F)}`);
/** 由后端直接建立一份搁置并回滚。 */
export const shelve = async (page, paths, description, keepLocal = false) => {
  await page.evaluate(async () => (await import('/src/state/changes.ts')).reloadChanges(true));
  const { id } = await env.rpc('shelf.create', { project, items: paths.map((p) => item(p)), description, keepLocal });
  await until(() => page.evaluate(async (id) => (await import('/src/features/shelf/store.ts')).useShelves.getState().lists?.some((l) => l.id === id), id), 'shelf listed');
  return id;
};
export const applyPatchFile = async (page, file) => {
  await call(page, 'applyPatch', 'file', { path: file });
  await dialog(page).getByText('Apply Patch').first().waitFor();
};
