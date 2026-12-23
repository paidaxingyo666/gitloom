// 同步功能的边界情况：多个远程部分失败、更新非当前分支、切换项目、窄窗口、Windows 平台。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { app, bare, base, button, call, dialog, env, file, loaded, pushTree, reset, row, setup, shot, teardown, toast, until, upToRemote, withPage, write } from './sync-lib.mjs';

before(setup);
after(teardown);

const update = (page, name) => page.evaluate(async ([n, root]) => (await import('/src/features/branches/checkout.ts')).updateBranches([root], [n]), [name, app('rev-parse', '--show-toplevel')]);
const switchTo = (page, name) => page.evaluate(async (p) => void (await import('/src/app/projects.ts')).openProjectPath(p, 'this'), file(name, ''));
const project = (page) => page.evaluate(async () => (await import('/src/state/project.ts')).useProject.getState().project?.name);
const inside = async (page) => {
  const { box, w, h, overflow } = await page.evaluate(() => {
    const d = [...document.querySelectorAll('[role=dialog]')].at(-1);
    const f = d.querySelector('.dlg-footer');
    return { box: d.getBoundingClientRect().toJSON(), w: innerWidth, h: innerHeight, overflow: f.scrollWidth - f.clientWidth };
  });
  assert.ok(box.left >= 0 && box.top >= 0 && box.right <= w && box.bottom <= h, JSON.stringify(box));
  assert.ok(overflow <= 0, `footer overflows by ${overflow}`);
};

describe('edge cases', () => {
  it('多个远程部分失败时按远程列出，其余照常获取', async () => {
    reset();
    app('remote', 'add', 'broken', path.join(env.dir, 'no such.git'));
    try {
      await withPage(async (page) => {
        await call(page, 'fetch');
        await toast(page, 'Fetch failed');
        await toast(page, /broken/);
        await until(() => app('rev-parse', 'origin/main') === base.remote, 'origin fetched');
        await shot(page, 'fetch-partial-dark');
      });
    } finally {
      app('remote', 'remove', 'broken');
    }
  });

  it('更新非当前分支只做快进；不能快进时报错且分支不变', async () => {
    reset();
    app('branch', '-q', '--track', 'e2e-ff', 'origin/main');
    app('branch', '-q', '--track', 'e2e-diverged', 'origin/main');
    app('update-ref', 'refs/heads/e2e-diverged', base.local);
    await withPage(async (page) => {
      await update(page, 'e2e-ff');
      assert.equal(app('rev-parse', 'e2e-ff'), base.remote);
      await update(page, 'e2e-diverged');
      await toast(page, 'Update failed');
      assert.equal(app('rev-parse', 'e2e-diverged'), base.local);
      assert.equal(app('rev-parse', 'main'), base.local);
    });
  });

  it('按住 Shift 点击更新会再次弹出选项框，否则直接执行', async () => {
    reset();
    await withPage(
      async (page) => {
        const icon = page.locator('.titlebar-git button').nth(1);
        await icon.click({ modifiers: ['Shift'] });
        await dialog(page).getByText('Merge').first().waitFor();
        await page.keyboard.press('Escape');
        await until(async () => !(await page.locator('[role=dialog]').count()), 'dialog closed');
        await icon.click();
        await toast(page, /1 file updated in 2 commits/);
        assert.equal(await page.locator('[role=dialog]').count(), 0);
      },
      { ui: { 'sync.updateDontAsk': true } },
    );
  });

  it('推送中途切换项目：推送完成，新项目不受影响并立即检查传入提交', async () => {
    reset();
    upToRemote();
    const hook = file('shop-app.git', 'hooks/pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\nsleep 2\n', { mode: 0o755 });
    await withPage(async (page) => {
      await call(page, 'openPush');
      await loaded(page);
      await button(page, 'Push').click();
      await page.getByText('Pushing…').first().waitFor();
      await switchTo(page, 'other-clone');
      // 推送仍在进行，离开前要确认。
      await page.getByRole('alertdialog').or(page.getByRole('dialog')).getByRole('button', { name: 'Leave', exact: true }).click();
      await until(async () => (await project(page)) === 'other-clone', 'switched');
      await until(() => bare('rev-parse', 'main') === app('rev-parse', 'main'), 'pushed');
      await until(async () => page.evaluate(async () => (await import('/src/features/sync/incoming.ts')).useIncoming.getState().lastCheck), 'new project checked');
      await until(() => page.evaluate(async () => !(await import('/src/features/sync/push/run.ts')).isPushing()), 'push finished');
      await call(page, 'openPush');
      await loaded(page);
      await dialog(page).getByText('Push Commits to other-clone').waitFor();
      await shot(page, 'push-switched-dark');
    });
  });

  it('窄窗口下对话框不溢出；中文长分支名截断', async () => {
    reset();
    const name = `e2e/${'很长的分支名'.repeat(12)}`;
    app('checkout', '-q', '-b', name);
    try {
      await withPage(
        async (page) => {
          await call(page, 'openPush');
          await loaded(page);
          await inside(page);
          const target = page.locator('.push-target');
          const [t, tree] = [await target.boundingBox(), await pushTree(page).boundingBox()];
          assert.ok(t.width >= 24 && t.x + t.width <= tree.x + tree.width, 'target stays visible');
          await shot(page, 'push-narrow-zh-light');
          await target.click();
          await page.locator('.push-editor input').waitFor();
          await shot(page, 'push-narrow-edit-zh-light');
          await page.keyboard.press('Escape');
          await page.keyboard.press('Escape');
          await call(page, 'openPull');
          await dialog(page).waitFor();
          await inside(page);
          await shot(page, 'pull-narrow-zh-light');
          await page.keyboard.press('Escape');
          await call(page, 'updateProject');
          await dialog(page).waitFor();
          await inside(page);
        },
        { lang: 'zh', theme: 'light', viewport: { width: 800, height: 560 } },
      );
    } finally {
      app('checkout', '-qf', 'main');
      app('branch', '-qD', name);
    }
  });

  it('Windows 平台：快捷键与按钮顺序正确，可完成推送', async () => {
    reset();
    upToRemote();
    write('shop-app', 'README.md', '# crlf\r\n');
    await withPage(
      async (page) => {
        await page.keyboard.press('Control+Shift+K');
        await loaded(page);
        const order = await dialog(page).locator('.dlg-footer button').allInnerTexts();
        assert.ok(order.indexOf('Push') < order.indexOf('Cancel'), order.join());
        await row(page, 'Add date helper').click();
        await shot(page, 'push-windows-dark');
        await pushTree(page).press('Control+Enter');
        await toast(page, /Pushed 2 commits/);
        assert.equal(bare('rev-parse', 'main'), app('rev-parse', 'main'));
        await page.keyboard.press('Control+t');
        await dialog(page).waitFor();
        await page.keyboard.press('Escape');
        await call(page, 'openPull');
        await dialog(page).getByText('Ctrl+F5').first().waitFor();
      },
      { platform: 'windows' },
    );
  });
});
