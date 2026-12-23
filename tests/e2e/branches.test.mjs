// 分支功能端到端测试：界面操作后核对 git 仓库的真实结果。
// 运行：GITLOOM_VITE=http://127.0.0.1:1430 node --test tests/e2e/branches.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { suite, until } from './branches-lib.mjs';

describe('分支', { concurrency: 1 }, () => {
  const t = suite('shop-app', 'single');
  const current = () => t.git('branch', '--show-current');
  const exists = (ref) => t.git('for-each-ref', '--format=%(refname:short)', ref) !== '';

  test('弹窗：快捷键打开、分组、搜索、子菜单、收藏', async () => {
    const { page } = t;
    // 从未签出过的分支才留在“本地”组。
    t.git('branch', 'never/used');
    await t.row('used').waitFor();
    await page.keyboard.press('Control+Shift+Backquote');
    const popup = page.getByTestId('branches-popup');
    await popup.waitFor();
    const groups = await popup.locator('[data-type=group][aria-level="1"]').allInnerTexts();
    assert.deepEqual(groups.map((g) => g.trim()), ['Recent', 'Local', 'Remote', 'Tags']);
    await page.keyboard.type('f d');
    const active = popup.locator('.plist-active');
    await active.filter({ hasText: 'discount' }).waitFor();
    await page.keyboard.press('Space');
    await until(async () => (await t.env.rpc('repo.info', { root: t.file('') .replace(/\/$/, '') })).localBranches.find((b) => b.name === 'feature/discount').favorite, '收藏未保存');
    await page.keyboard.press('Enter');
    const items = (await page.locator('.menu-item').allInnerTexts()).map((x) => x.trim());
    assert.deepEqual(items.slice(0, 8), [
      'Checkout', "New Branch from 'feature/discount'…", "Checkout and Rebase onto 'main'", 'Checkout and Update', "Compare with 'main'", 'Show Diff with Working Tree',
      "Rebase 'main' onto 'feature/discount'", "Merge 'feature/discount' into 'main'",
    ]);
    await page.keyboard.press('ArrowLeft');
    await page.locator('.menu-item').first().waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    assert.equal(await popup.locator('input').inputValue(), '');
    await page.keyboard.press('Escape');
    await popup.waitFor({ state: 'detached' });
  });

  test('弹窗中签出本地分支', async () => {
    await t.page.click('[data-branch-widget] button');
    await t.page.keyboard.type('payment');
    await t.page.locator('.plist-active', { hasText: 'payment' }).waitFor();
    await t.page.keyboard.press('Enter');
    await t.page.keyboard.press('Enter');
    await t.widget('feature/payment');
    assert.equal(current(), 'feature/payment');
  });

  test('新建分支：键入清洗、重名校验、签出', async () => {
    const { page } = t;
    await t.action('git.newBranch');
    const input = page.locator('#br-name');
    await input.fill('feature/payment');
    await t.button('Create').click();
    await page.getByText('Branch name feature/payment already exists').first().waitFor();
    await input.press('ControlOrMeta+a');
    await input.pressSequentially('my new?branch');
    assert.equal(await input.inputValue(), 'my-newbranch');
    await t.button('Create').click();
    await t.widget('my-newbranch');
    assert.equal(current(), 'my-newbranch');
    assert.equal(t.git('rev-parse', 'my-newbranch'), t.git('rev-parse', 'main'));
  });

  test('智能检出保留本地改动，默认焦点在“不签出”', async () => {
    const { page } = t;
    fs.appendFileSync(t.file('src/order.ts'), '// mine\n');
    await t.menu(t.row('totals'), 'Checkout');
    await t.button('Smart Checkout').waitFor();
    assert.match(await page.evaluate(() => document.activeElement.textContent), /Don.t Checkout/);
    await t.button('Smart Checkout').click();
    await until(() => current() === 'conflict/totals');
    await until(() => fs.readFileSync(t.file('src/order.ts'), 'utf8').endsWith('// mine\n'), '本地改动丢失');
  });

  test('强制检出丢弃冲突的改动；取消则什么都不变', async () => {
    fs.appendFileSync(t.file('src/order.ts'), '// mine\n');
    await t.menu(t.row('totals'), 'Checkout');
    await t.button("Don't Checkout").click();
    assert.equal(current(), 'main');
    await t.menu(t.row('totals'), 'Checkout');
    await t.button('Force Checkout').click();
    await until(() => current() === 'conflict/totals');
    assert.equal(t.git('status', '--porcelain'), '');
  });

  test('未跟踪文件冲突：通知并可查看，不删除文件', async () => {
    const { page } = t;
    fs.mkdirSync(t.file('src/payment'), { recursive: true });
    fs.writeFileSync(t.file('src/payment/alipay.ts'), 'mine\n');
    await t.menu(t.row('payment'), 'Checkout');
    await page.getByText('Move or commit them before checkout').first().waitFor();
    await page.getByText(/View Files/i).first().click();
    await page.getByRole('dialog').getByText('alipay.ts').first().waitFor();
    assert.equal(fs.readFileSync(t.file('src/payment/alipay.ts'), 'utf8'), 'mine\n');
    assert.equal(current(), 'main');
  });

  test('签出远程分支：本地有额外提交时三选一', async () => {
    const { page } = t;
    const remote = t.git('rev-parse', 'origin/feature/payment');
    t.git('update-ref', 'refs/heads/feature/payment', t.git('commit-tree', 'origin/feature/payment^{tree}', '-p', remote, '-m', 'extra'));
    await page.waitForTimeout(600);
    await t.menu(t.row('payment', 'remote'), 'Checkout');
    const ask = page.getByRole('alertdialog');
    await ask.getByText(/has commits that do not exist in 'origin\/feature\/payment'/).waitFor();
    assert.deepEqual(await ask.locator('button:not([aria-label])').allInnerTexts(), ['Cancel', 'Drop Local Commits', 'Rebase onto Remote']);
    await ask.getByRole('button', { name: 'Drop Local Commits' }).click();
    await until(() => current() === 'feature/payment' && t.git('rev-parse', 'HEAD') === remote);
  });

  test('签出修订进入分离 HEAD', async () => {
    await t.action('git.checkoutRevision');
    await t.page.locator('#br-ref').fill('v1.0.0');
    await t.button('OK').click();
    await until(() => current() === '' && t.git('rev-parse', 'HEAD') === t.git('rev-parse', 'v1.0.0^{commit}'));
    await t.widget('v1.0.0');
  });

  test('删除未合并的分支并恢复提交与上游', async () => {
    const hash = t.git('commit-tree', 'origin/feature/payment^{tree}', '-p', 'origin/feature/payment', '-m', 'unmerged work');
    t.git('update-ref', 'refs/heads/feature/payment', hash);
    await t.page.waitForTimeout(600);
    await t.menu(t.row('payment'), /^Delete$/);
    await until(() => !exists('refs/heads/feature/payment'));
    await t.page.getByText('View Commits').first().click();
    await t.page.getByRole('dialog').getByText('unmerged work').waitFor();
    await t.page.getByRole('dialog').getByRole('button', { name: 'Restore' }).click();
    await until(() => t.git('rev-parse', 'feature/payment') === hash);
    assert.equal(t.git('rev-parse', '--abbrev-ref', 'feature/payment@{u}'), 'origin/feature/payment');
  });

  test('删除远程分支：确认框，本地分支默认保留', async () => {
    t.git('push', '-q', 'origin', 'feature/discount:refs/heads/tmp/gone');
    t.git('branch', '-q', '--track', 'tmp/gone', 'origin/tmp/gone');
    const row = t.page.locator('[data-testid=branches-dashboard] .vl-row', { hasText: 'gone' });
    await row.nth(1).waitFor();
    await t.menu(row.nth(1), /^Delete$/);
    const dialog = t.page.getByRole('dialog');
    const box = dialog.getByRole('checkbox');
    await box.waitFor();
    assert.equal(await box.isChecked(), false);
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await until(() => t.git('ls-remote', 'origin', 'refs/heads/tmp/gone') === '');
    assert.ok(exists('refs/heads/tmp/gone'));
  });

  test('重命名：远程不变，可取消上游', async () => {
    await t.menu(t.row('payment'), 'Rename…');
    await t.page.locator('#br-name').fill('feature/pay');
    await t.page.getByRole('checkbox', { name: /upstream|tracking/i }).check();
    await t.page.getByRole('dialog').getByRole('button', { name: 'Rename' }).click();
    await until(() => exists('refs/heads/feature/pay') && !exists('refs/heads/feature/payment'));
    assert.ok(exists('refs/remotes/origin/feature/payment'));
    assert.equal(t.git('for-each-ref', '--format=%(upstream)', 'refs/heads/feature/pay'), '');
  });

  test('标签：附注创建、推送、删除、恢复', async () => {
    const { page } = t;
    await t.action('git.newTag');
    await page.locator('#br-tag').fill('v9');
    await page.getByRole('textbox', { name: 'Message:' }).fill('release nine');
    await t.button('Create Tag').click();
    await until(() => t.git('cat-file', '-t', 'v9') === 'tag');
    const object = t.git('rev-parse', 'v9');
    const row = t.page.locator('[data-testid=branches-dashboard] .vl-row', { hasText: 'v9' });
    await t.menu(row, 'Push to origin');
    await until(() => t.git('ls-remote', 'origin', 'refs/tags/v9').startsWith(object));
    await t.menu(row, /^Delete$/);
    await until(() => !exists('refs/tags/v9'));
    await page.getByText('Restore', { exact: true }).first().click();
    await until(() => t.git('rev-parse', 'v9') === object);
    t.git('push', '-q', 'origin', ':refs/tags/v9');
  });

  test('分支面板：双击筛选日志、搜索、多选比较', async () => {
    const { page } = t;
    await t.row('payment').dblclick();
    await until(async () => !(await page.locator('.log-table').innerText()).includes('Add page 12'), '日志未按分支筛选');
    const search = page.getByPlaceholder('Branch or tag');
    await search.fill('tota');
    await until(async () => (await page.locator('[data-testid=branches-dashboard] .vl-row').allInnerTexts()).every((x) => !x.includes('payment')));
    await page.locator('[data-testid=branches-dashboard] .vl-row[aria-selected=true]', { hasText: 'totals' }).waitFor();
    await search.fill('');
    await t.row('payment').click();
    await t.row('discount').click({ modifiers: ['ControlOrMeta'] });
    await t.menu(t.row('discount'), 'Show Files Diff');
    await page.getByRole('tab', { name: /Changes Between/ }).waitFor();
    await page.locator('.br-panel .vl-row', { hasText: 'alipay.ts' }).waitFor();
  });

  test('比较分支：两个方向各自的独有提交', async () => {
    const { page } = t;
    await t.menu(t.row('payment'), /^Compare with/);
    const halves = page.getByTestId('compare-branches').locator('[role=grid], [role=table], .vl');
    await halves.first().waitFor();
    const text = () => page.getByTestId('compare-branches').innerText();
    await until(async () => (await text()).includes('支付：接入微信支付') && (await text()).includes('Add date helper'));
    await page.getByTestId('compare-branches').locator('.vl-row', { hasText: '接入微信支付' }).click();
    await page.getByTestId('compare-branches').getByText('wechat.ts').waitFor();
  });

  test('与工作树比较：工作树在左', async () => {
    fs.appendFileSync(t.file('README.md'), 'local\n');
    await t.menu(t.row('totals'), 'Show Diff with Working Tree');
    const panel = t.page.locator('.br-panel');
    await panel.getByText(/Difference between current working tree on/).waitFor();
    for (const f of ['README.md', 'order.ts', 'format.ts']) await panel.locator('.vl-row', { hasText: f }).waitFor();
    const expected = t.git('diff', '--name-only', '-M', 'conflict/totals').split('\n').length;
    assert.match(await panel.innerText(), new RegExp(`${expected} files`));
  });

  test('远程仓库：URL 不通时二次确认保存，再移除', async () => {
    const { page } = t;
    await t.action('git.manageRemotes');
    await t.button('Add').click();
    await page.locator('#br-remote-name').fill('backup');
    await page.locator('#br-remote-url').fill('/no/such/repo');
    await page.getByRole('checkbox', { name: 'Fetch remote' }).uncheck();
    const ok = page.getByRole('dialog').last().getByRole('button', { name: 'OK', exact: true });
    await ok.click();
    await page.getByText('Press OK again to save the remote anyway.').waitFor();
    await ok.click();
    await until(() => t.git('remote').includes('backup'));
    await page.locator('.vl-row', { hasText: 'backup' }).click();
    await t.button('Remove').click();
    await t.button('Yes').click();
    await until(() => !t.git('remote').includes('backup'));
  });

  test('工作树：新建、列出、删除，主工作树不可删', async () => {
    const { page } = t;
    const dir = path.join(t.env.demo, 'shop-app-wt');
    await page.evaluate(() => (window.open = () => null));
    await t.action('git.newWorktree');
    await page.getByRole('checkbox', { name: 'New branch:' }).check();
    await page.getByRole('textbox', { name: 'New branch:' }).fill('wt/one');
    await page.locator('#br-wt-project').fill('shop-app-wt');
    await t.button('Create Worktree').click();
    await until(() => fs.existsSync(path.join(dir, 'README.md')));
    await t.action('git.worktrees');
    const tab = page.locator('[data-context=worktrees]');
    await tab.locator('.vl-row', { hasText: 'wt/one' }).waitFor();
    await tab.locator('.vl-row').first().click();
    assert.equal(await tab.getByRole('button', { name: 'Delete…' }).getAttribute('aria-disabled') ?? String(await tab.getByRole('button', { name: 'Delete…' }).isDisabled()), 'true');
    fs.writeFileSync(path.join(dir, 'dirty.txt'), 'x');
    await tab.locator('.vl-row', { hasText: 'wt/one' }).click();
    // 与 IDEA 相同，macOS 上退格键也是删除。
    await page.keyboard.press(process.platform === 'darwin' ? 'Backspace' : 'Delete');
    await t.button('Delete Worktree').click();
    await t.button('Delete Anyway').click();
    await until(() => !fs.existsSync(dir) && t.git('worktree', 'list').split('\n').length === 1);
  });

  test('分支清理：只勾选已合并的并删除', async () => {
    const { page } = t;
    t.git('branch', 'done/one', 'main~3');
    t.git('branch', 'done/two', 'feature/payment');
    await page.waitForTimeout(600);
    await t.action('git.cleanupBranches');
    await page.locator('#br-clean-prefix').fill('done/');
    await t.button('Calculate Merge Status').click();
    await page.getByText('Not merged').waitFor();
    await page.locator('.vl-row', { hasText: 'done/one' }).getByText('Merged').waitFor();
    await t.button('Delete Branches').click();
    await t.button('Delete').click();
    await until(() => !exists('refs/heads/done/one'));
    assert.ok(exists('refs/heads/done/two'));
  });

  test('日志提交右键菜单含分支子菜单', async () => {
    const { page } = t;
    await page.locator('.log-table .vl-row', { hasText: 'Round' }).click({ button: 'right' });
    await page.locator('.menu-item', { hasText: "Branch 'conflict/totals'" }).hover();
    await page.locator('.menu-item', { hasText: "Merge 'conflict/totals' into 'main'" }).waitFor();
  });
});
