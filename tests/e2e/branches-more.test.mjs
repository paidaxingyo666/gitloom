// 分支的其余流程：组合操作、上游、远程标签与多仓库。
// 运行：GITLOOM_VITE=http://127.0.0.1:1430 node --test tests/e2e/branches-more.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import { suite, until } from './branches-lib.mjs';

// 两组各有自己的后端与仓库，可并行。
describe('分支', { concurrency: 2 }, () => {
describe('单仓库', { concurrency: 1 }, () => {
  const t = suite('shop-app', 'more');
  const current = () => t.git('branch', '--show-current');

  test('控件显示合并、优选、还原状态，且收藏在重载后保留', async () => {
    const { page } = t;
    const run = (...a) => {
      try {
        t.git(...a);
      } catch {
        /* 冲突时 git 以非零退出，正是需要的状态 */
      }
    };
    run('merge', '--no-commit', '--no-ff', 'feature/payment');
    await t.widget('Merging main');
    t.git('merge', '--abort');
    run('cherry-pick', 'conflict/totals');
    await t.widget('Cherry-picking in main');
    t.git('cherry-pick', '--abort');
    run('revert', '--no-commit', 'HEAD');
    await t.widget('Reverting in main');
    t.git('revert', '--abort');
    await page.locator('[data-branch-widget] button', { hasText: /^main$/ }).waitFor();
    await t.row('payment').click();
    await page.getByRole('button', { name: /favorite/i }).first().click();
    const marked = async () => (await t.env.rpc('repo.info', { root: t.file('').replace(/\/$/, '') })).localBranches.find((b) => b.name === 'feature/payment').favorite;
    await until(marked);
    await page.reload();
    await t.row('payment').click();
    assert.ok(await marked());
    await page.getByRole('button', { name: /favorite/i }).first().click();
    await until(async () => !(await marked()));
  });

  test('右键菜单随所选节点变化：多个引用、HEAD 加分支、远程、远程分组', async () => {
    const { page } = t;
    const node = (name) => page.locator('[data-testid=branches-dashboard] .vl-row[data-index]').filter({ hasText: name }).first();
    const items = async (row) => {
      await row.click({ button: 'right' });
      await page.locator('.menu-item').first().waitFor();
      const v = (await page.locator('.menu-item').allInnerTexts()).map((x) => x.split('\n')[0].trim());
      await page.keyboard.press('Escape');
      await page.locator('.menu-item').first().waitFor({ state: 'detached' });
      return v;
    };
    const add = { modifiers: ['ControlOrMeta'] };
    await t.row('payment').click();
    await t.row('discount').click(add);
    assert.deepEqual(await items(t.row('discount')), ['Compare Branches', 'Show Files Diff', 'Update Selected', 'Delete Branches']);
    // 三个引用时没有“两项比较”。
    await t.row('totals').click(add);
    await t.row('totals').click({ button: 'right' });
    assert.equal(await page.locator('.menu-item', { hasText: 'Compare Branches' }).getAttribute('aria-disabled'), 'true');
    assert.equal(await page.locator('.menu-item', { hasText: 'Show Files Diff' }).count(), 0);
    await page.keyboard.press('Escape');
    await node('HEAD (').click();
    await t.row('payment').click(add);
    assert.deepEqual(await items(t.row('payment')), ['Compare Branches', 'Show Files Diff']);
    await node(/^origin$/).click();
    assert.deepEqual(await items(node(/^origin$/)), ['Edit Remote…', 'Remove Remote']);
    await node(/^Remote$/).click();
    assert.deepEqual(await items(node(/^Remote$/)), ['Manage Remotes…']);
    t.git('remote', 'add', 'second', t.git('remote', 'get-url', 'origin'));
    t.git('fetch', '-q', 'second');
    await node(/^second$/).waitFor();
    await node(/^origin$/).click();
    await node(/^second$/).click(add);
    assert.deepEqual(await items(node(/^second$/)), ['Remove Remotes']);
  });

  test('签出并变基：冲突时进入变基状态', async () => {
    await t.menu(t.row('totals'), 'Checkout and Rebase onto');
    await t.widget('Rebasing conflict/totals');
    assert.ok(fs.existsSync(t.file('.git/rebase-merge')) || fs.existsSync(t.file('.git/rebase-apply')));
    t.git('rebase', '--abort');
  });

  test('签出并更新：拉取远程新提交', async () => {
    const old = t.git('rev-parse', 'feature/discount');
    const next = t.git('commit-tree', 'feature/discount^{tree}', '-p', old, '-m', 'remote work');
    t.git('push', '-q', 'origin', `${next}:refs/heads/feature/discount`);
    try {
      await t.menu(t.row('discount'), 'Checkout and Update');
      await until(() => current() === 'feature/discount' && t.git('rev-parse', 'HEAD') === next);
    } finally {
      t.git('push', '-qf', 'origin', `${old}:refs/heads/feature/discount`);
    }
  });

  test('设置与取消上游', async () => {
    const { page } = t;
    const up = () => t.git('for-each-ref', '--format=%(upstream:short)', 'refs/heads/feature/payment');
    await t.menu(t.row('payment'), 'Set Upstream…');
    await page.getByText('Upstream of feature/payment').waitFor();
    await page.getByText('Unset Upstream', { exact: true }).click();
    await t.button('Unset').click();
    await until(() => up() === '');
    await t.menu(t.row('payment'), 'Set Upstream…');
    await page.getByRole('option', { name: 'origin/feature/payment' }).or(page.getByRole('menuitem', { name: 'origin/feature/payment' })).first().click();
    await until(() => up() === 'origin/feature/payment');
  });

  test('在远程上删除标签', async () => {
    t.git('tag', 'gone-tag');
    t.git('push', '-q', 'origin', 'gone-tag');
    await t.menu(t.page.locator('[data-testid=branches-dashboard] .vl-row', { hasText: 'gone-tag' }), /^Delete$/);
    await t.page.getByText('Delete on Remote', { exact: true }).click();
    const dialog = t.page.locator('.dlg-layer');
    await until(async () => t.git('ls-remote', 'origin', 'refs/tags/gone-tag') === '' || (await dialog.count()) > 0);
    if (await dialog.count()) await dialog.getByRole('button', { name: /^Delete/ }).click();
    await until(() => t.git('ls-remote', 'origin', 'refs/tags/gone-tag') === '');
  });
});

describe('多仓库', { concurrency: 1 }, () => {
  const t = suite('.', 'multi');

  test('后面的仓库失败时回滚已成功的仓库', async () => {
    const { page, env } = t;
    await page.locator('[data-branch-widget] button').click();
    await page.getByText('Common Local Branches').waitFor();
    await page.keyboard.press('Escape');
    await t.action('git.newBranch');
    await page.locator('#br-name').fill('all/new');
    fs.writeFileSync(t.file('.git/refs/heads/all'), '');
    try {
      await t.button('Create').click();
      await t.button('Rollback').click();
      await page.getByText('Rollback successful').first().waitFor();
    } finally {
      fs.rmSync(t.file('.git/refs/heads/all'), { force: true, recursive: true });
    }
    for (const r of ['shop-api', 'other-clone']) {
      assert.equal(env.git(r, 'branch', '--show-current'), 'main');
      assert.equal(env.git(r, 'branch', '--list', 'all/new'), '');
    }
  });

  test('关闭同步后只作用于当前仓库', async () => {
    const { page, env } = t;
    await env.rpc('app.patchSettings', { patch: { git: { syncBranches: false } } });
    await page.reload();
    await page.waitForSelector('[data-branch-widget] button:not([disabled])');
    await t.action('git.newBranch');
    await page.locator('#br-name').fill('only-one');
    await t.button('Create').click();
    const has = () => ['shop-app', 'shop-api', 'other-clone'].filter((r) => env.git(r, 'branch', '--list', 'only-one'));
    await until(() => has().length === 1);
    await page.waitForTimeout(300);
    assert.equal(has().length, 1);
  });
});
});
