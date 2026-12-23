// 推送、更新项目、拉取与获取。运行方法与环境变量见 sync-lib.mjs。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { api, app, bare, base, branches, button, call, dialog, env, file, link, loaded, mac, mod, other, pushTree, read, reset, row, setup, shot, SHOTS, teardown, toast, until, upstreamCommit, upToRemote, withPage, write } from './sync-lib.mjs';

before(setup);
after(teardown);

describe('push', () => {
  it('快捷键打开，显示提交与文件，推送成功', async () => {
    reset();
    upToRemote();
    await withPage(async (page) => {
      await page.locator('[data-tool-window="commit"]').click({ position: { x: 5, y: 5 } });
      await page.keyboard.press(`${mod}+Shift+K`);
      await page.getByText('Push Commits to shop-app').waitFor();
      await loaded(page);
      await row(page, 'Add date helper').waitFor();
      await page.locator('.push-files').getByText('format.ts').waitFor();
      await page.locator('.push-files').getByText('date.ts').waitFor();
      await shot(page, 'push-single-dark');
      await row(page, 'Add date helper').click();
      await until(async () => !(await page.locator('.push-files').getByText('format.ts').count()), 'only files of the commit');
      await page.locator('.push-dialog').getByText('lilei@example.com').first().waitFor();
      await shot(page, 'push-details-dark');
      await page.keyboard.press(`${mod}+D`);
      await dialog(page).getByText('toISOString').first().waitFor();
      await shot(page, 'push-diff-dark');
      await page.keyboard.press('Escape');
      await until(async () => (await page.locator('[role=dialog]').count()) === 1, 'diff closed, push dialog stays');
      await pushTree(page).focus();
      await page.keyboard.press('Enter');
      await toast(page, /Pushed 2 commits to origin\/main/);
      assert.equal(bare('rev-parse', 'main'), app('rev-parse', 'main'));
    });
  });

  it('编辑目标：非法字符被替换，新分支带标签推送，受保护分支禁止强推', async () => {
    reset();
    app('tag', 'e2e-tag');
    await withPage(
      async (page) => {
        await call(page, 'openPush');
        await loaded(page);
        await button(page, 'More').or(page.locator('.dlg-footer [aria-haspopup=menu]')).first().click();
        await page.getByRole('menuitem', { name: 'Force Push' }).waitFor();
        assert.equal(await page.getByRole('menuitem', { name: 'Force Push' }).getAttribute('aria-disabled'), 'true');
        await page.keyboard.press('Escape');
        await link(page, 'main').click();
        const input = page.locator('.push-editor input').first();
        await input.fill('e2e new~branch');
        assert.equal(await input.inputValue(), 'e2e_new_branch');
        assert.equal(await button(page, 'Push').isDisabled(), true);
        await page.getByText('Set upstream').waitFor();
        await shot(page, 'push-edit-dark');
        await input.press('Enter');
        await loaded(page);
        await row(page, 'New').waitFor();
        await dialog(page).getByText('Push tags:').click();
        await button(page, 'Push').click();
        await toast(page, /Pushed/);
        assert.equal(bare('rev-parse', 'e2e_new_branch'), base.local);
        assert.equal(bare('rev-parse', 'e2e-tag'), base.local);
        assert.equal(app('rev-parse', '--abbrev-ref', 'main@{upstream}'), 'origin/main');
        assert.equal((await env.rpc('app.settings')).git.pushTags, 'all');
      },
      { git: { protectedBranches: ['main'] } },
    );
  });

  it('Esc 放弃目标编辑而不关闭对话框；F2 编辑', async () => {
    reset();
    await withPage(async (page) => {
      await call(page, 'openPush');
      await loaded(page);
      await pushTree(page).focus();
      await page.keyboard.press('F2');
      const input = page.locator('.push-editor input').first();
      await input.fill('zzz');
      await page.keyboard.press('Escape');
      if (await input.count()) await page.keyboard.press('Escape');
      await input.waitFor({ state: 'detached' });
      await link(page, 'main').waitFor();
      await page.keyboard.press('Escape');
      await pushTree(page).waitFor({ state: 'detached' });
      assert.equal(bare('rev-parse', 'main'), base.remote);
    });
  });

  it('推送被拒后合并并重新推送', async () => {
    reset();
    await withPage(async (page) => {
      await call(page, 'openPush');
      await loaded(page);
      await button(page, 'Push').click();
      await page.getByText('Push Rejected').waitFor();
      await shot(page, 'push-rejected-dark');
      await button(page, 'Merge').click();
      await toast(page, /Pushed \d+ commits? to origin\/main/);
      assert.equal(bare('rev-parse', 'main'), app('rev-parse', 'main'));
      assert.equal(app('rev-list', '--count', '--merges', `${base.local}..main`), '1');
      await shot(page, 'push-result-dark');
    });
  });

  it('强制推送需要确认；远程有未获取的提交时拒绝覆盖', async () => {
    reset();
    await withPage(async (page) => {
      const force = async () => {
        await page.locator('.dlg-footer [aria-haspopup=menu]').first().click();
        await page.getByRole('menuitem', { name: 'Force Push' }).click();
        await page.getByText(/You're going to force push to 'origin\/main'/).waitFor();
        await button(page, 'Force Push').click();
      };
      await call(page, 'openPush');
      await loaded(page);
      await force();
      await toast(page, 'Force push anyway');
      assert.equal(bare('rev-parse', 'main'), base.remote);
      app('fetch', '-q', 'origin');
      await call(page, 'openPush');
      await loaded(page);
      await force();
      await toast(page, /Force pushed/i);
      assert.equal(bare('rev-parse', 'main'), base.local);
    });
  });

  it('推送到此处只推送所选提交', async () => {
    reset();
    upToRemote();
    const hash = app('rev-parse', 'main~1');
    await withPage(async (page) => {
      const root = await page.evaluate(async () => (await import('/src/state/project.ts')).useProject.getState().repos[0].root);
      await call(page, 'openPush', { upTo: { root, hash } });
      await loaded(page);
      await row(page, 'Add currency formatter').waitFor();
      assert.equal(await row(page, 'Add date helper').count(), 0);
      await button(page, 'Push').click();
      await toast(page, /Pushed 1 commit to origin\/main/);
      assert.equal(bare('rev-parse', 'main'), hash);
    });
  });

  it('存在 pre-push 钩子时可选择跳过', async () => {
    reset();
    upToRemote();
    const hook = file('shop-app', '.git/hooks/pre-push');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, '#!/bin/sh\necho blocked by hook >&2\nexit 1\n', { mode: 0o755 });
    try {
      await withPage(async (page) => {
        await call(page, 'openPush');
        await loaded(page);
        await button(page, 'Push').click();
        await toast(page, /blocked by hook/);
        assert.notEqual(bare('rev-parse', 'main'), app('rev-parse', 'main'));
        await call(page, 'openPush');
        await loaded(page);
        await dialog(page).getByText('Run Git hooks').click();
        await button(page, 'Push').click();
        await until(() => bare('rev-parse', 'main') === app('rev-parse', 'main'), 'pushed without hooks');
      });
    } finally {
      fs.rmSync(hook);
    }
  });

  it('提交并推送：可改为只在受保护分支预览，之后直接推送', async () => {
    reset();
    upToRemote();
    await withPage(async (page) => {
      const root = await page.evaluate(async () => (await import('/src/state/project.ts')).useProject.getState().repos[0].root);
      await call(page, 'openPush', { roots: [root], afterCommit: true });
      await loaded(page);
      await shot(page, 'push-after-commit-dark');
      await page.getByText('For Commit and Push to non-protected branches').click();
      await button(page, 'Push').click();
      await until(() => bare('rev-parse', 'main') === app('rev-parse', 'main'), 'pushed from dialog');
      await until(async () => (await env.rpc('app.settings')).git.previewPushProtectedOnly, 'remembered');
      app('commit', '-q', '--allow-empty', '-m', 'direct');
      await toast(page, /Pushed 2 commits/);
      await call(page, 'openPush', { roots: [root], afterCommit: true });
      await until(() => bare('rev-parse', 'main') === app('rev-parse', 'main'), 'pushed directly');
      assert.equal(await pushTree(page).count(), 0);
    });
  });

  it('多仓库：定义远程后可推送，钩子拒绝时显示原因', async () => {
    reset();
    upToRemote();
    const target = path.join(env.dir, 'e2e-api.git');
    fs.rmSync(target, { recursive: true, force: true });
    execFileSync('git', ['init', '-q', '--bare', target]);
    fs.writeFileSync(file('shop-app.git', 'hooks/pre-receive'), '#!/bin/sh\necho "closed for maintenance"\nexit 1\n', { mode: 0o755 });
    await withPage(
      async (page) => {
        await call(page, 'openPush');
        await loaded(page);
        await link(page, 'Define remote').click();
        await page.getByLabel('URL:').fill(target);
        await button(page, 'OK').click();
        await page.locator('#push-remote-url').waitFor({ state: 'detached' });
        await loaded(page);
        await row(page, 'Use fmt').waitFor();
        await page.waitForTimeout(SHOTS ? 300 : 0);
        await shot(page, 'push-multi-dark');
        await dialog(page).getByText('Edit all targets').click();
        await until(async () => (await page.locator('.push-editor').count()) >= 2, 'editors for all targets');
        await page.locator('.push-editor input').nth(1).fill('main2');
        await shot(page, 'push-edit-all-dark');
        await page.keyboard.press('Escape');
        if (await page.locator('.push-editor').count()) await page.keyboard.press('Escape');
        await page.locator('.push-editor').first().waitFor({ state: 'detached' });
        await button(page, 'Push').click();
        await toast(page, /Push (partially )?failed|partially/i);
        await shot(page, 'push-partial-dark');
        assert.equal(execFileSync('git', ['rev-parse', 'main'], { cwd: target }).toString().trim(), base.api);
        assert.equal(bare('rev-parse', 'main'), base.remote);
      },
      { project: '.' },
    );
  });
});

describe('update and pull', () => {
  it('更新项目：选项框记住选择，结果含提交数与日志', async () => {
    reset();
    write('shop-app', 'README.md', '# local edit\n');
    await withPage(async (page) => {
      await page.locator('[data-tool-window="commit"]').click({ position: { x: 5, y: 5 } });
      await page.keyboard.press(`${mod}+T`);
      await page.getByText('Rebase the current branch on top of incoming changes').click();
      await page.getByText("Don't show again").click();
      await shot(page, 'update-dark');
      await button(page, 'OK').click();
      await toast(page, /1 file updated in 2 commits/);
      assert.equal(app('rev-parse', 'main~2'), base.remote);
      assert.equal(read('shop-app', 'README.md'), '# local edit\n');
      await shot(page, 'update-result-dark');
      const s = await env.rpc('app.settings');
      assert.deepEqual([s.git.updateMethod, s.ui['sync.updateDontAsk']], ['rebase', true]);
      await page.keyboard.press(`${mod}+T`);
      await toast(page, 'All files are up to date');
      // 不再显示之后，按住 Shift 点击仍弹出选项框。
      await page.getByRole('button', { name: /^Update Project/ }).first().click({ modifiers: ['Shift'] });
      await page.getByText("Don't show again").waitFor();
      await page.keyboard.press('Escape');
    });
  });

  it('按路径过滤更新信息：通知给出符合条件的提交数，日志标签带同样的过滤', async () => {
    reset();
    upstreamCommit('docs/guide.md', 'guide\n', 'docs only');
    const paths = [{ root: file('shop-app', '').replace(/\/$/, ''), path: 'docs', isDirectory: true }];
    await withPage(async (page) => {
      await call(page, 'updateProject');
      await button(page, 'OK').click();
      await toast(page, /2 files updated in 3 commits/);
      await toast(page, '1 commit matching filters');
      const tabs = page.getByRole('tab', { name: /^Update Info/ });
      const before = await tabs.count();
      await page.getByRole('tab', { name: 'Log', exact: true }).click();
      await page.getByText('View commits').first().click();
      // 更新时已打开该标签，点击后切回它而不是再开一个。
      await page.getByRole('tab', { name: /^Update Info/, selected: true }).waitFor();
      assert.equal(await tabs.count(), before);
      const subjects = page.locator('.log-table:visible .log-subject-text');
      await until(async () => (await subjects.allTextContents()).join() === 'docs only', '标签只含符合路径的提交');
    }, { ui: { 'sync.updatePaths': paths } });
    // 没有符合的提交时也要说明。
    reset();
    await withPage(async (page) => {
      await call(page, 'updateProject');
      await button(page, 'OK').click();
      await toast(page, 'No commits matching filters');
    }, { ui: { 'sync.updatePaths': paths } });
    await env.rpc('app.patchSettings', { patch: { ui: { 'sync.updatePaths': null } } });
  });

  it('没有上游时选择远程分支后更新', async () => {
    reset();
    app('branch', '--unset-upstream', 'main');
    await withPage(async (page) => {
      await call(page, 'updateProject');
      await button(page, 'OK').click();
      await toast(page, 'main has no tracked branch');
      await page.getByText('Choose upstream branch').click();
      await dialog(page).getByText('Set as tracked branch').waitFor();
      await shot(page, 'fix-tracked-dark');
      await button(page, 'Update').click();
      await toast(page, /1 file updated in 2 commits/);
      assert.equal(app('rev-parse', '--abbrev-ref', 'main@{upstream}'), 'origin/main');
      assert.equal(app('merge-base', '--is-ancestor', base.remote, 'main'), '');
    });
  });

  it('重置到远程分支', async () => {
    reset();
    await withPage(async (page) => {
      await call(page, 'updateProject');
      await button(page, 'Reset to the Remote Branch').click();
      await page.getByText('Do you want to reset local branch main to origin/main?').waitFor();
      await button(page, 'Reset').click();
      await until(() => app('rev-parse', 'main') === base.remote, 'reset to remote');
    });
  });

  it('拉取：参数互斥、快捷键刷新分支、记住选项', async () => {
    reset();
    await withPage(async (page) => {
      await call(page, 'openPull');
      const branch = dialog(page).getByLabel('Branch to pull from');
      assert.equal(await branch.inputValue(), 'main');
      other('push', '-q', 'origin', 'HEAD:refs/heads/e2e-later');
      await branch.press(mac ? 'Meta+r' : 'Control+F5');
      await until(() => branches(app, 'refs/remotes').some(([r]) => r.endsWith('e2e-later')), 'fetched');
      await dialog(page).getByText('Modify options').click();
      await page.getByRole('option', { name: /--no-ff/ }).click();
      await dialog(page).getByText('Modify options').click();
      assert.equal(await page.getByRole('option', { name: /--squash/ }).getAttribute('aria-disabled'), 'true');
      await shot(page, 'pull-options-dark');
      await page.keyboard.press('Escape');
      await shot(page, 'pull-dark');
      await button(page, 'Pull').click();
      await toast(page, /1 file updated in 2 commits/);
      assert.equal(app('rev-list', '--count', '--merges', `${base.local}..main`), '1');
      await until(async () => (await env.rpc('app.settings')).ui['sync.pullOptions']?.join() === '--no-ff', 'options remembered');
    });
  });

  it('拉取会覆盖本地改动时说明原因，不改动工作区', async () => {
    reset();
    upstreamCommit('README.md', '# theirs\n');
    write('shop-app', 'README.md', '# mine\n');
    await withPage(async (page) => {
      await call(page, 'openPull');
      await button(page, 'Pull').click();
      await toast(page, 'Git Pull Failed');
      await shot(page, 'pull-local-changes-dark');
      await page.getByText('View them').click();
      await dialog(page).getByText('README.md').waitFor();
      assert.equal(read('shop-app', 'README.md'), '# mine\n');
      assert.equal(app('rev-parse', 'main'), base.local);
    });
  });

  it('更新遇到冲突：未解决时保留通知，本地改动不丢', async () => {
    reset();
    app('checkout', '-q', 'main');
    write('shop-app', 'README.md', '# mine\n');
    app('commit', '-qam', 'mine');
    write('shop-app', 'src/main.ts', '// wip\n');
    upstreamCommit('README.md', '# theirs\n');
    await withPage(
      async (page) => {
        await call(page, 'updateProject');
        await button(page, 'OK').click();
        await until(() => fs.existsSync(file('shop-app', '.git/MERGE_HEAD')), 'merge stopped');
        // 冲突对话框由合并功能提供，直接关闭等同没有解决。
        await until(async () => {
          if (await page.getByText('Pending Unresolved conflicts').count()) return true;
          await page.keyboard.press('Escape');
          await page.waitForTimeout(300);
          return false;
        }, 'pending conflicts notification');
        await shot(page, 'update-conflicts-dark');
        write('shop-app', 'README.md', '# both\n');
        app('add', 'README.md');
        await page.getByText('Resolve…').last().click();
        await until(() => !fs.existsSync(file('shop-app', '.git/MERGE_HEAD')), 'merge committed');
        await until(() => read('shop-app', 'src/main.ts') === '// wip\n', 'local changes restored');
        assert.equal(app('show', 'main:README.md'), '# both');
      },
    );
  });

  it('变基式更新遇到冲突：全部解决后自动继续并取回本地改动', async () => {
    reset();
    write('shop-app', 'README.md', '# mine\n');
    app('commit', '-qam', 'mine');
    write('shop-app', 'src/main.ts', '// wip\n');
    upstreamCommit('README.md', '# theirs\n');
    await withPage(async (page) => {
      await call(page, 'updateProject');
      await page.getByText('Rebase the current branch on top of incoming changes').click();
      await button(page, 'OK').click();
      await dialog(page).getByRole('button', { name: /Accept Yours/ }).waitFor();
      await shot(page, 'update-rebase-conflicts-dark');
      await dialog(page).getByText('README.md').first().click();
      await button(page, 'Accept Yours').click();
      // 继续变基时会询问提交消息。
      await until(async () => {
        if (app('log', '-1', '--format=%s') === 'mine' && !fs.existsSync(file('shop-app', '.git/rebase-merge'))) return true;
        if (await dialog(page).locator('textarea, .cm-content').count()) {
          await shot(page, 'update-rebase-message-dark');
          await page.keyboard.press(`${mod}+Enter`);
        }
        return false;
      }, 'rebase finished');
      await until(() => read('shop-app', 'src/main.ts') === '// wip\n', 'local changes restored');
      assert.equal(app('show', 'main:README.md'), '# mine');
      await toast(page, /files? updated in 3 commits/);
      await shot(page, 'update-rebase-done-dark');
    });
  });

  it('变基式更新遇到冲突后中止：取回本地改动，并收起已失效的通知', async () => {
    reset();
    write('shop-app', 'README.md', '# mine\n');
    app('commit', '-qam', 'mine');
    write('shop-app', 'src/main.ts', '// wip\n');
    upstreamCommit('README.md', '# theirs\n');
    await withPage(async (page) => {
      const titles = () => page.evaluate(async () => JSON.stringify((await import('/src/state/notifications.ts')).useNotifications.getState()));
      await call(page, 'updateProject');
      await page.getByText('Rebase the current branch on top of incoming changes').click();
      await button(page, 'OK').click();
      await dialog(page).getByRole('button', { name: /Accept Yours/ }).waitFor();
      await page.keyboard.press('Escape');
      await toast(page, 'Cannot continue rebase');
      await until(async () => /Local changes were not restored/.test(await titles()), 'saved changes notification');
      await page.getByText('Abort', { exact: true }).last().click();
      await button(page, 'Abort').click();
      await until(() => read('shop-app', 'src/main.ts') === '// wip\n', 'local changes restored');
      await until(async () => !/Cannot continue rebase|Local changes were not restored/.test(await titles()), 'stale notifications removed');
    });
  });

  it('获取：更新跟踪分支，失败时给出原因', async () => {
    reset();
    await withPage(async (page) => {
      await call(page, 'fetch');
      await until(() => app('rev-parse', 'origin/main') === base.remote, 'fetched');
      await toast(page, 'Fetch successful');
      app('remote', 'set-url', 'origin', path.join(env.dir, 'missing.git'));
      try {
        await call(page, 'fetch');
        await toast(page, 'Fetch failed');
      } finally {
        app('remote', 'set-url', 'origin', file('shop-app.git', ''));
      }
    });
  });
});

describe('appearance', () => {
  it('中文浅色主题', async () => {
    reset();
    await withPage(
      async (page) => {
        await call(page, 'openPush');
        await loaded(page);
        await row(page, 'Add date helper').click();
        await page.locator('.push-dialog').getByText('lilei@example.com').first().waitFor();
        await shot(page, 'push-zh-light');
        await page.keyboard.press('Escape');
        await call(page, 'openPull');
        await button(page, '拉取').waitFor();
        await shot(page, 'pull-zh-light');
        await page.keyboard.press('Escape');
        await call(page, 'updateProject');
        await page.getByText('不再显示').waitFor();
        await shot(page, 'update-zh-light');
      },
      { project: '.', lang: 'zh', theme: 'light' },
    );
  });
});
