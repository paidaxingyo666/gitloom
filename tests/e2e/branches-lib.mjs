// 分支用例的共用环境：每个用例前把仓库恢复原样，并打开新页面。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach } from 'node:test';
import { chromium } from '@playwright/test';
import { browserExecutable, startEnv } from './env.mjs';

const vite = process.env.GITLOOM_VITE;
const base = process.env.GITLOOM_E2E_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'gitloom-branches-'));
let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: browserExecutable() });
});
after(() => browser?.close());

/** name：数据目录名，并行的组各用一个。 */
export function suite(project, name) {
  const t = {};
  let refs;
  const git = (...a) => t.env.git('shop-app', ...a);
  before(async () => {
    const dir = path.join(base, name);
    fs.rmSync(dir, { recursive: true, force: true });
    t.env = await startEnv({ dir, vite, noBuild: !!vite, project });
    await t.env.rpc('app.patchSettings', { patch: { appearance: { language: 'en' }, git: { autoFetch: false } } });
    git('reset', '-q', '--hard');
    git('clean', '-fdq');
    refs = git('for-each-ref', '--format=%(refname) %(objectname)');
    fs.copyFileSync(path.join(t.env.demo, 'shop-app/.git/config'), path.join(dir, 'config'));
  });
  after(() => t.env?.stop());
  beforeEach(async () => {
    for (const op of ['merge', 'rebase', 'cherry-pick', 'revert']) {
      try {
        t.env.git('shop-app', op, '--abort');
      } catch {
        /* 没有进行中的操作 */
      }
    }
    git('checkout', '-qf', '--detach');
    git('clean', '-fdq');
    for (const r of git('for-each-ref', '--format=%(refname)').split('\n')) if (!refs.includes(`${r} `)) git('update-ref', '-d', r);
    for (const l of refs.split('\n')) if (!l.startsWith('refs/remotes/origin/HEAD')) git('update-ref', ...l.split(' '));
    git('checkout', '-q', 'main');
    fs.copyFileSync(path.join(base, name, 'config'), path.join(t.env.demo, 'shop-app/.git/config'));
    // 日志筛选会被记住，清掉以免影响下一个用例。
    const { ui } = await t.env.rpc('app.settings', {});
    await t.env.rpc('app.patchSettings', { patch: { ui: Object.fromEntries(Object.keys(ui).map((k) => [k, null])) } });
    t.page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    t.errors = [];
    t.page.on('pageerror', (e) => t.errors.push(e.message));
    t.page.setDefaultTimeout(8000);
    await t.page.goto(t.env.url);
    await t.page.waitForSelector('[data-branch-widget] button:not([disabled])', { timeout: 30000 });
    await t.page.waitForSelector('[data-testid=branches-dashboard] .vl-row', { timeout: 15000 });
  });
  afterEach(async (ctx) => {
    // 截图供排查失败用例。
    if (process.env.GITLOOM_E2E_SHOTS) await t.page.screenshot({ path: path.join(process.env.GITLOOM_E2E_SHOTS, `${ctx.name.slice(0, 12)}.png`) });
    await t.page.close();
    assert.deepEqual(t.errors, []);
  });
  t.git = git;
  t.file = (p) => path.join(t.env.demo, 'shop-app', p);
  t.action = (id) => t.page.evaluate(async (i) => (await import('/src/actions/registry.ts')).runAction(i), id);
  t.button = (name) => t.page.getByRole('button', { name, exact: true });
  t.widget = (text) => t.page.locator('[data-branch-widget] button', { hasText: text }).waitFor();
  t.row = (text, kind = 'local') => t.page.locator(`[data-testid=branches-dashboard] .vl-row[data-index]`, { hasText: text }).nth(kind === 'remote' ? 1 : 0);
  /** 在分支面板的右键菜单中选择一项。 */
  t.menu = async (row, item) => {
    await row.click({ button: 'right' });
    await t.page.locator('.menu-item', { hasText: item }).first().click();
  };
  return t;
}

/** 等待 git 状态满足条件。 */
export async function until(fn, message) {
  for (let i = 0; i < 80; i++) {
    let ok = false;
    try {
      ok = await fn();
    } catch {
      ok = false;
    }
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(message ?? String(fn));
}
