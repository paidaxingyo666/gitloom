// 分支的边界流程：弹窗快捷键与预选、编辑远程、同名引用、恢复本地更改时的冲突。
// 运行：GITLOOM_VITE=http://127.0.0.1:1430 node --test tests/e2e/branches-flows.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import { suite, until } from './branches-lib.mjs';

describe('分支流程', { concurrency: 1 }, () => {
  const t = suite('shop-app', 'flows');
  const current = () => t.git('branch', '--show-current');

  test('弹窗中按快捷键：关闭弹窗并执行动作', async () => {
    const { page } = t;
    await page.click('[data-branch-widget] button');
    await page.getByTestId('branches-popup').waitFor();
    await page.keyboard.press('Meta+Alt+N');
    await page.locator('#br-name').waitFor();
    assert.equal(await page.getByTestId('branches-popup').count(), 0);
  });

  test('最近分支含当前分支，预选上一个分支', async () => {
    const { page } = t;
    t.git('checkout', '-q', 'feature/payment');
    t.git('checkout', '-q', 'main');
    await page.reload();
    await page.click('[data-branch-widget] button');
    const popup = page.getByTestId('branches-popup');
    await popup.locator('.plist-active', { hasText: 'payment' }).waitFor();
    assert.match(await popup.locator('[data-type=ref]').first().innerText(), /^main/);
  });

  test('编辑远程：名称无效时焦点回到出错的输入框', async () => {
    const { page } = t;
    await t.menu(page.locator('[data-testid=branches-dashboard] .vl-row', { hasText: /^origin$/ }), 'Edit Remote');
    const name = page.locator('#br-remote-name');
    await name.fill('up stream');
    await t.button('OK').click();
    await until(() => name.evaluate((e) => e === document.activeElement));
    await name.fill('upstream');
    await t.button('OK').click();
    await until(() => t.git('remote') === 'upstream');
    assert.equal(t.git('rev-parse', '--abbrev-ref', 'main@{u}'), 'upstream/main');
  });

  test('签出远程分支时变基到远程', async () => {
    const remote = t.git('rev-parse', 'origin/feature/payment');
    t.git('update-ref', 'refs/heads/feature/payment', t.git('commit-tree', `${remote}^{tree}`, '-p', `${remote}~1`, '-m', 'local extra'));
    await t.row('payment').filter({ hasText: '1' }).waitFor();
    await t.menu(t.row('payment', 'remote'), 'Checkout');
    await t.button('Rebase onto Remote').click();
    await until(() => current() === 'feature/payment' && t.git('merge-base', 'HEAD', remote) === remote);
  });

  test('单击动作默认全关，两项互斥且可再关闭', async () => {
    const { page } = t;
    const checked = () => page.locator('.menu-item').evaluateAll((l) => l.slice(0, 2).map((x) => x.getAttribute('aria-checked')));
    await page.getByTestId('branches-dashboard').getByRole('button', { name: 'Branches Pane Settings' }).click();
    assert.deepEqual(await checked(), ['false', 'false']);
    const [filter, navigate] = ['Update Branch Filter', 'Navigate Log'].map((x) => page.locator('.menu-item', { hasText: x }));
    await navigate.click();
    await until(async () => (await checked()).join() === 'false,true');
    await filter.click();
    await until(async () => (await checked()).join() === 'true,false');
    await filter.click();
    await until(async () => (await checked()).join() === 'false,false');
  });

  test('标签与分支同名时，从分支新建不会取到标签', async () => {
    t.git('branch', 'amb', 'feature/payment');
    t.git('tag', 'amb', 'main~3');
    await t.menu(t.row(/^amb$/), /^New Branch from/);
    await t.page.locator('#br-name').fill('from-amb');
    await t.button('Create').click();
    await until(() => current() === 'from-amb');
    assert.equal(t.git('rev-parse', 'HEAD'), t.git('rev-parse', 'refs/heads/amb'));
  });

  test('远程标签已被改动时拒绝删除', async () => {
    t.git('tag', 'moved');
    t.git('push', '-q', 'origin', `${t.git('rev-parse', 'main~3')}:refs/tags/moved`);
    try {
      await t.menu(t.page.locator('[data-testid=branches-dashboard] .vl-row', { hasText: 'moved' }), /^Delete$/);
      await t.page.getByText('Delete on Remote', { exact: true }).click();
      await t.page.getByText('The tag on the remote differs from the deleted local tag.').first().waitFor();
      assert.notEqual(t.git('ls-remote', 'origin', 'refs/tags/moved'), '');
    } finally {
      t.git('push', '-q', 'origin', ':refs/tags/moved');
    }
  });

  for (const [how, applied] of [['Abort and Rollback', false], ['Skip', false], ['Accept Right', true]])
    test(`智能签出搁置后冲突：${how}`, async () => {
      await t.env.rpc('app.patchSettings', { patch: { git: { saveChangesPolicy: 'shelve' } } });
      const file = t.file('src/order.ts');
      const line = 'sum += item.price * item.count * (item.taxRate ?? 1);';
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(text.includes(line));
      fs.writeFileSync(file, text.replace(line, 'sum += 42;'));
      const { page } = t;
      await page.reload();
      await t.menu(t.row('totals'), /^Checkout$/);
      await t.button('Smart Checkout').click();
      if (!applied) await t.button('Abort…').click();
      await t.button(how).click();
      if (applied) await until(() => fs.readFileSync(file, 'utf8').includes('sum += 42;'));
      else {
        await page.getByText('Local changes were not restored').first().waitFor();
        assert.equal(t.git('status', '--short'), '');
      }
      assert.equal(current(), 'conflict/totals');
    });
});
