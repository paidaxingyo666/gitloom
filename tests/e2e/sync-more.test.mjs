// 同步功能中较少走到的路径：force-with-lease 过期、合并请求链接、浅克隆、后台检查、标签模式、特殊仓库状态等。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { api, app, bare, base, branches, button, call, dialog, env, file, link, loaded, other, pushTree, read, reset, row, setup, shot, teardown, toast, until, upstreamCommit, upToRemote, withPage, write } from './sync-lib.mjs';

before(setup);
after(teardown);

const git = (cwd, ...a) => env.git(path.relative(env.demo, cwd), ...a);
const run = (page, id) => page.evaluate(async (i) => (await import('/src/actions/registry.ts')).runAction(i), id);
const visible = (page, id) => page.evaluate(async (i) => { const a = (await import('/src/actions/registry.ts')).getAction(i); return !a.isVisible || a.isVisible(); }, id);
const consoleText = async () => (await env.rpc('app.console')).map((l) => l.text).join('\n');
const menuPush = async (page) => {
  await page.locator('.dlg-footer [aria-haspopup=menu]').first().click();
  await page.getByRole('menuitem', { name: 'Force Push' }).click();
  await button(page, 'Force Push').click();
};

describe('push', () => {
  it('lease 过期后仍然强制推送', async () => {
    reset();
    await withPage(async (page) => {
      await call(page, 'openPush');
      await loaded(page);
      await menuPush(page);
      await page.getByText('What Is Force-with-Lease?').first().click();
      await dialog(page).getByText("haven't been fetched").waitFor();
      await shot(page, 'push-stale-dark');
      await button(page, 'OK').click();
      await page.getByText('Force push anyway').first().click();
      await toast(page, 'Force pushed main to origin/main');
      assert.equal(bare('rev-parse', 'main'), base.local);
    });
  });

  it('远程给出的创建合并请求链接可点击', async () => {
    reset();
    upToRemote();
    const hook = file('shop-app.git', 'hooks/pre-receive');
    fs.writeFileSync(hook, "#!/bin/sh\necho\necho \"Create a pull request for 'main' on GitHub by visiting:\"\necho '     https://github.com/a/b/pull/new/main'\necho\n", { mode: 0o755 });
    await withPage(async (page) => {
      await page.context().route('https://github.com/**', (r) => r.fulfill({ body: 'ok' }));
      await call(page, 'openPush');
      await loaded(page);
      await button(page, 'Push').click();
      await toast(page, /Pushed 2 commits/);
      const popup = page.context().waitForEvent('page');
      await page.getByText('Create Pull Request').first().click();
      assert.equal((await popup).url(), 'https://github.com/a/b/pull/new/main');
    });
  });

  it('改目标并设为上游；推送当前分支的附注标签', async () => {
    reset();
    app('tag', '-a', 'e2e-on', '-m', 'x', 'main');
    app('tag', 'e2e-light', 'main');
    app('push', '-q', 'origin', 'main:refs/heads/e2e-old');
    await withPage(async (page) => {
      await call(page, 'openPush');
      await loaded(page);
      const target = async (name) => {
        await page.locator('.push-repo button').last().click();
        const input = page.locator('.push-editor input').first();
        await input.fill(name);
        if (!(await page.getByRole('checkbox', { name: 'Set upstream' }).isChecked())) await page.getByText('Set upstream').click();
        await input.press('Enter');
        await loaded(page);
      };
      await target('e2e-old');
      await row(page, 'Upstream').waitFor();
      assert.equal(await row(page, 'New & Upstream').count(), 0);
      await target('e2e/深/新');
      await row(page, 'New & Upstream').waitFor();
      await dialog(page).getByText('Push tags:').click();
      await dialog(page).getByRole('combobox', { name: 'Push tags' }).click();
      await page.getByRole('option', { name: 'Current Branch' }).click();
      await shot(page, 'push-upstream-dark');
      await button(page, 'Push').click();
      await toast(page, /Pushed main to new branch origin\/e2e\/深\/新, and tag e2e-on to origin/);
      assert.equal(app('rev-parse', '--abbrev-ref', 'main@{upstream}'), 'origin/e2e/深/新');
      assert.equal(bare('tag', '-l', 'e2e-*'), 'e2e-on');
      app('branch', '-q', '--set-upstream-to', 'origin/main', 'main');
    });
  });

  it('自动更新时出现冲突：解决后不重推，提示核对', async () => {
    reset();
    write('shop-app', 'README.md', '# mine\n');
    app('commit', '-qam', 'mine');
    upstreamCommit('README.md', '# theirs\n');
    const theirs = bare('rev-parse', 'main');
    await withPage(
      async (page) => {
        await call(page, 'openPush');
        await loaded(page);
        await button(page, 'Push').click();
        await dialog(page).getByText('README.md').first().click();
        await button(page, 'Accept Yours').click();
        await toast(page, /there were conflicts during the update/);
        await shot(page, 'push-conflicts-dark');
        assert.equal(bare('rev-parse', 'main'), theirs);
        assert.equal(app('rev-list', '--count', '--merges', `${base.local}..main`), '1');
      },
      { git: { autoUpdateIfPushRejected: true } },
    );
  });

  it('空仓库、游离状态与没有远程时说明不能推送的原因', async () => {
    reset();
    const dir = path.join(env.demo, 'e2e empty');
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q', dir]);
    await withPage(
      async (page) => {
        for (const cmd of ['openPull', 'updateProject', 'openPush']) {
          await call(page, cmd);
          await dialog(page).waitFor();
          await shot(page, `empty-${cmd}-dark`);
          if (cmd !== 'openPush') await page.keyboard.press('Escape');
        }
        await page.getByText('Empty repository').waitFor();
        assert.equal(await button(page, 'Push').isDisabled(), true);
        await page.keyboard.press('Escape');
      },
      { project: 'e2e empty' },
    );
    app('checkout', '-q', '--detach');
    await withPage(async (page) => {
      await call(page, 'openPush');
      await loaded(page);
      await page.getByText('Cannot push').waitFor();
      assert.equal(await button(page, 'Push').isDisabled(), true);
      await shot(page, 'push-detached-dark');
      await page.keyboard.press('Escape');
      await call(page, 'updateProject');
      await button(page, 'OK').click();
      await toast(page, 'Cannot Update: No Current Branch');
    });
  });
});

describe('fetch', () => {
  it('取消浅克隆后入口消失', async () => {
    reset();
    const dir = path.join(env.demo, 'e2e-shallow');
    fs.rmSync(dir, { recursive: true, force: true });
    execFileSync('git', ['clone', '-q', '--depth=2', `file://${file('shop-app.git', '')}`, dir]);
    await withPage(
      async (page) => {
        assert.equal(await visible(page, 'git.unshallow'), true);
        await run(page, 'git.unshallow');
        await toast(page, 'The repository was converted to a complete one');
        assert.equal(git(dir, 'rev-parse', '--is-shallow-repository'), 'false');
        await until(async () => !(await visible(page, 'git.unshallow')), 'action hidden');
      },
      { project: 'e2e-shallow' },
    );
  });

  it('列出被清理的引用；同步标签模式删除远程没有的标签', async () => {
    reset();
    app('update-ref', 'refs/remotes/origin/e2e-gone', base.tracked);
    app('tag', 'e2e-local');
    await withPage(async (page) => {
      await call(page, 'fetch');
      await toast(page, 'Pruned obsolete remote reference: origin/e2e-gone');
      assert.equal(app('tag', '-l', 'e2e-*'), 'e2e-local');
      for (const [mode, tag] of [['--no-tags', 'e2e-a'], ['--tags', 'e2e-b'], ['--prune-tags', 'e2e-c']]) {
        bare('tag', tag, 'main');
        await env.rpc('app.patchSettings', { patch: { git: { fetchTagsMode: mode } } });
        await env.rpc('app.clearConsole');
        await call(page, 'fetch');
        await until(async () => (await consoleText()).includes(`git fetch origin --recurse-submodules=no ${mode} --progress --prune`), mode);
        await until(async () => !(await page.evaluate(async () => (await import('/src/features/sync/fetch.ts')).isFetching())), 'fetch finished');
        assert.equal(app('tag', '-l', 'e2e-*').includes(tag), mode !== '--no-tags', mode);
      }
      assert.equal(app('tag', '-l', 'e2e-*').includes('e2e-local'), false);
    });
  });

  it('后台每 20 分钟检查一次传入提交，失败不打扰；可在设置中关闭', async () => {
    reset();
    let checks = 0;
    const clock = async (page) => {
      await page.clock.install();
      page.on('request', (r) => r.url().endsWith('/rpc') && r.postData()?.includes('"sync.checkIncoming"') && checks++);
    };
    await withPage(
      async (page) => {
        const unfetched = () => page.evaluate(async () => Object.keys((await import('/src/features/sync/incoming.ts')).useIncoming.getState().unfetched).length);
        await until(async () => (await unfetched()) === 1, 'checked at startup');
        assert.equal(checks, 1);
        assert.equal(app('rev-parse', 'origin/main'), base.tracked);
        await page.clock.runFor(19 * 60_000);
        assert.equal(checks, 1);
        app('remote', 'set-url', 'origin', path.join(env.dir, 'missing.git'));
        await page.clock.runFor(61_000);
        await until(() => checks === 2, 'checked after 20 minutes');
        await until(async () => (await unfetched()) === 0, 'unreachable remote ignored');
        app('remote', 'set-url', 'origin', file('shop-app.git', ''));
        assert.equal(await page.locator('[role=dialog], .toast').count(), 0);
        await env.rpc('app.patchSettings', { patch: { ui: { 'sync.checkIncoming': false } } });
        await page.waitForTimeout(200);
        await page.clock.runFor(21 * 60_000);
        assert.equal(checks, 2);
        await env.rpc('app.patchSettings', { patch: { ui: { 'sync.checkIncoming': null } } });
        await until(() => checks === 3, 'checked right after enabling');
      },
      { init: clock },
    );
  });
});

describe('update and pull', () => {
  it('Pull 选 --rebase：自动保存本地改动并变基，stash 策略', async () => {
    reset();
    write('shop-app', 'README.md', '# 本地 "wip"\n');
    app('add', 'README.md');
    await withPage(
      async (page) => {
        await call(page, 'openPull');
        await page.getByText('--rebase', { exact: true }).waitFor();
        await button(page, 'Pull').click();
        await toast(page, /1 file updated in 2 commits/);
        assert.equal(app('rev-parse', 'main~2'), base.remote);
        assert.equal(read('shop-app', 'README.md'), '# 本地 "wip"\n');
        assert.equal(app('stash', 'list'), '');
      },
      { git: { saveChangesPolicy: 'stash' }, ui: { 'sync.pullOptions': ['--rebase'] } },
    );
  });

  it('变基会涉及解决过冲突的合并提交时先询问，选择合并', async () => {
    reset();
    app('checkout', '-q', '-b', 'e2e-side');
    write('shop-app', 'README.md', '# side\n');
    app('commit', '-qam', 'side');
    app('checkout', '-q', 'main');
    write('shop-app', 'README.md', '# main\n');
    app('commit', '-qam', 'on main');
    try {
      app('merge', '-q', 'e2e-side');
    } catch {}
    write('shop-app', 'README.md', '# merged\n');
    app('commit', '-qam', 'evil merge');
    app('branch', '-qD', 'e2e-side');
    await withPage(
      async (page) => {
        await call(page, 'updateProject');
        await button(page, 'OK').click();
        await dialog(page).getByText('You are about to rebase a merge commit with conflicts.').waitFor();
        await shot(page, 'rebase-merges-dark');
        await button(page, 'Merge').click();
        await toast(page, /1 file updated in 2 commits/);
        assert.equal(app('log', '-1', '--format=%P').split(' ').length, 2);
        // 推送被拒时，同样强烈建议合并。
        upstreamCommit('NEWS.md', 'x\n');
        await call(page, 'openPush');
        await loaded(page);
        await button(page, 'Push').click();
        await dialog(page).getByText(/merge is highly recommended/).waitFor();
        await button(page, 'Rebase Anyway').waitFor();
        await shot(page, 'push-rejected-risky-dark');
        await button(page, 'Cancel').click();
        await toast(page, 'Push rejected');
      },
      { git: { updateMethod: 'rebase' } },
    );
  });

  it('多仓库：汇总数量并说明跳过的仓库', async () => {
    reset();
    await withPage(
      async (page) => {
        await call(page, 'updateProject');
        assert.equal(await dialog(page).getByText('Reset to the Remote Branch').count(), 0);
        await button(page, 'OK').click();
        await toast(page, /1 file updated in 2 commits/);
        await toast(page, /was skipped \(no tracked branch\)|Skipped \d+ repositories/);
        await shot(page, 'update-multi-dark');
        assert.equal(api('rev-parse', 'main'), base.api);
      },
      { project: '.' },
    );
  });

  it('新增、删除未跟踪文件冲突时说明原因', async () => {
    reset();
    write('shop-app', 'CHANGELOG.md', 'mine\n');
    await withPage(async (page) => {
      await call(page, 'openPull');
      await button(page, 'Pull').click();
      await toast(page, 'Untracked Files Prevent Pull');
      await call(page, 'updateProject');
      await button(page, 'OK').click();
      await toast(page, 'Update failed');
      await shot(page, 'update-untracked-dark');
      assert.equal(read('shop-app', 'CHANGELOG.md'), 'mine\n');
      assert.equal(app('rev-parse', 'main'), base.local);
    });
  });
});
