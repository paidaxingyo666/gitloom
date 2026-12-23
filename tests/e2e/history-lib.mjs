// 历史领域端到端用例共用：独立环境、页面与常用操作。引入本文件即登记 before/after。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before } from 'node:test';
import { chromium } from '@playwright/test';
import { browserExecutable, startEnv } from './env.mjs';

export const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
export let env, browser, root, repo;

before(async () => {
  env = await startEnv({ noBuild: !!process.env.GITLOOM_NO_BUILD });
  browser = await chromium.launch({ executablePath: browserExecutable() });
  repo = path.join(env.demo, 'shop-app');
});
after(async () => {
  await browser?.close();
  env?.stop();
  if (env) fs.rmSync(env.dir, { recursive: true, force: true });
});

export const read = (p) => fs.readFileSync(path.join(repo, p), 'utf8');
export const write = (p, s) => fs.writeFileSync(path.join(repo, p), s);
export const git = (...a) => env.git('shop-app', ...a);

/** 服务已登记，且仓库与变更都已载入。 */
export const loaded = (page) =>
  until(
    () =>
      page.evaluate(async () => {
        const { hasService } = await import('/src/app/serviceUtil.ts');
        const { useProject } = await import('/src/state/project.ts');
        const { useChanges } = await import('/src/state/changes.ts');
        return hasService('openFile') && useProject.getState().repos.length > 0 && !!useChanges.getState().snapshot;
      }),
    '项目载入完成',
  );

/** 打开新页面；用例里登记的文件在结束后恢复。 */
export async function withPage(fn, keep = []) {
  const saved = keep.map((p) => [p, fs.existsSync(path.join(repo, p)) ? read(p) : null]);
  const index = fs.readFileSync(path.join(repo, '.git/index'));
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US', permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.stack ?? e)));
  try {
    await page.goto(`${env.url}&lang=en`);
    await page.locator('[data-tool-window="git"]').waitFor({ timeout: 20000 });
    await loaded(page);
    root = await page.evaluate(async () => (await import('/src/state/project.ts')).useProject.getState().repos[0].root);
    await fn(page);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    for (const [p, s] of saved) s === null ? fs.rmSync(path.join(repo, p), { force: true }) : write(p, s);
    if (keep.length) fs.writeFileSync(path.join(repo, '.git/index'), index);
  }
}

/** 从其他功能会调用的入口触发。 */
export const call = (page, name, ...args) => page.evaluate(async ([n, a]) => void (await import('/src/services.ts')).services[n](...a), [name, args]);
export const openFile = async (page, p, extra = {}) => {
  await call(page, 'openFile', { ref: { kind: 'worktree', root, path: p }, ...extra });
  await page.locator('[data-editor-active] .cm-content').waitFor();
};
export const editor = (page) => page.locator('[data-editor-active] .cm-content').first();
export const tabTitle = (page) => page.locator('[data-editor-area] [role=tab][aria-selected=true]').innerText();
export const menuItem = (page, name) => page.getByRole('menuitem', { name, exact: true }).or(page.getByRole('menuitemcheckbox', { name, exact: true }));
export const until = async (fn, msg) => {
  for (let i = 0; i < 80; i++) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(msg);
};
/** 当前可见注解：行号 → 各列文字。 */
export const annotations = (page) =>
  page.evaluate(() => {
    const ed = document.querySelector('[data-editor-active]');
    const rows = (sel) => [...ed.querySelectorAll(sel)].map((e) => ({ y: Math.round(e.getBoundingClientRect().top), e }));
    const nums = new Map(rows('.ged-numbers .cm-gutterElement').filter((r) => /^\d+$/.test(r.e.textContent.trim())).map((r) => [r.y, Number(r.e.textContent)]));
    return Object.fromEntries(rows('.ann-gutter .cm-gutterElement').filter((r) => nums.has(r.y)).map((r) => [nums.get(r.y), [...r.e.querySelectorAll('.ged-cell-part')].map((x) => x.textContent)]));
  });
