// 保存策略、外部造成的状态、变基选项与各类善后通知。node --test tests/e2e/rewrite-states.test.mjs，环境变量见 rewrite-lib.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startEnv } from './env.mjs';
import { act, action, button, call, commitOf, conflicting, dialog, dirty, env, five, idle, mod, newRepo, note, open, resolve, shared, shot, state, until } from './rewrite-lib.mjs';

const banner = (page) => page.locator('.cmt-banner');
const option = async (page, d, name) => {
  await d.getByText('Modify options').click();
  await page.locator('.lpopup-body').getByText(name, { exact: true }).last().click();
};
const rebaseDialog = async (page, base) => {
  await action(page, 'git.rebase');
  const d = dialog(page, 'Rebase');
  await d.getByRole('combobox').first().fill(base);
  return d;
};

describe('状态与选项', { concurrency: 3 }, () => {
  describe('保存与外部操作', () => {
    it('贮藏策略：冲突时改动在贮藏里；命令行结束变基后提示恢复', async () => {
      const r = conflicting();
      r.git('checkout', '-q', 'topic');
      r.write('base.txt', 'local\n');
      const own = await startEnv({ dir: path.join(env.dir, 'stash'), noBuild: true });
      try {
        await own.rpc('app.patchSettings', { patch: { git: { saveChangesPolicy: 'stash' } } });
        await open(r, async (page) => {
          await call(page, 'rebaseOnto', r.cwd, 'main');
          await dialog(page, 'Conflicts').waitFor();
          await page.keyboard.press('Escape');
          await note(page, 'Rebase stopped due to conflicts').getByText('Local changes were stashed before rebase.').waitFor();
          assert.match(r.git('stash', 'list'), /Uncommitted changes before rebase/);
          r.git('rebase', '--abort');
          const n = 'Restore local changes';
          await note(page, n).waitFor();
          assert.equal(await note(page, 'Rebase stopped due to conflicts').count(), 0);
          await shot(page, 'restore-local');
          await act(page, n, 'Unstash');
          await until(() => r.read('base.txt') === 'local\n');
          await until(() => r.git('stash', 'list') === '');
        }, { server: own });
      } finally {
        own.stop();
      }
    });

    it('贮藏策略：改动整个没能放回时不说成冲突已解决，也不建议删除贮藏', async () => {
      const r = newRepo();
      r.git('checkout', '-q', '-b', 'topic');
      r.commit('Topic change', { 'shared.txt': shared('topic') });
      r.git('checkout', '-q', 'main');
      r.write('shared.txt', shared('local'));
      r.write('gen.txt', 'mine\n');
      r.git('add', 'gen.txt');
      const hook = path.join(r.cwd, '.git/hooks/post-merge');
      fs.mkdirSync(path.dirname(hook), { recursive: true });
      fs.writeFileSync(hook, '#!/bin/sh\necho hook > gen.txt\n', { mode: 0o755 });
      const own = await startEnv({ dir: path.join(env.dir, 'blocked'), noBuild: true });
      try {
        await own.rpc('app.patchSettings', { patch: { git: { saveChangesPolicy: 'stash' } } });
        await open(r, async (page) => {
          await call(page, 'mergeBranch', [r.cwd], 'topic');
          await button(dialog(page, 'Git Merge Problem'), 'Smart Merge').click();
          await note(page, 'Local changes were not restored').waitFor();
          assert.equal(await page.getByText('Resolve conflicts and drop the stash').count(), 0);
          assert.equal(r.read('gen.txt'), 'hook\n');
          assert.match(r.git('stash', 'list'), /Uncommitted changes before merge/);
        }, { server: own });
      } finally {
        own.stop();
      }
    });

    it('搁置策略：与合并结果冲突的改动留在搁置里时给出提示', async () => {
      const r = newRepo();
      r.git('checkout', '-q', '-b', 'topic');
      r.commit('Topic change', { 'shared.txt': shared('topic') });
      r.git('checkout', '-q', 'main');
      r.write('shared.txt', shared('local'));
      await open(r, async (page) => {
        await call(page, 'mergeBranch', [r.cwd], 'topic');
        await button(dialog(page, 'Git Merge Problem'), 'Smart Merge').click();
        await note(page, 'Local changes were not restored').getByText('Before merge your uncommitted changes were saved to shelf.').waitFor();
        assert.equal(r.read('shared.txt'), shared('topic'));
      });
    });

    it('仍有未解决冲突时合并：说明原因并能去解决，不报已是最新', async () => {
      const r = conflicting();
      r.write('shared.txt', shared('stashed'));
      r.git('stash');
      r.commit('Another change', { 'shared.txt': shared('again') });
      assert.throws(() => r.git('stash', 'pop'));
      await open(r, async (page) => {
        await call(page, 'mergeBranch', [r.cwd], 'topic');
        await act(page, 'Cannot merge because of unmerged files', 'Resolve conflicts…');
        await dialog(page, 'Conflicts').waitFor();
        assert.equal(await page.getByText('Already up to date').count(), 0);
      });
    });

    it('--no-commit 与 --squash 的合并：解决冲突后由用户提交，不影响之后命令行开始的合并', async () => {
      for (const flag of ['--no-commit', '--squash']) {
        const r = conflicting();
        const head = r.git('rev-parse', 'HEAD');
        const merging = () => fs.existsSync(path.join(r.cwd, '.git/MERGE_HEAD'));
        await open(r, async (page) => {
          await action(page, 'git.merge');
          const d = dialog(page, 'Merge into main');
          await d.getByLabel('Branch to merge').fill('topic');
          await option(page, d, flag);
          await button(d, 'Merge').click();
          await dialog(page, 'Conflicts').waitFor();
          if (flag === '--no-commit') {
            await page.keyboard.press('Escape');
            await act(page, 'Pending Unresolved conflicts', 'Resolve…');
          }
          await resolve(page, 'Theirs');
          await until(() => r.git('ls-files', '-u') === '');
          await page.waitForTimeout(500);
          assert.deepEqual([r.git('rev-parse', 'HEAD'), merging()], [head, flag === '--no-commit']);
          assert.equal(await page.getByText('is already up to date').count(), 0);

          r.git('commit', '-qm', 'Mine');
          r.git('checkout', '-q', '-b', 'other', 'HEAD~1');
          r.commit('Other', { 'shared.txt': shared('other') });
          assert.throws(() => r.git('merge', 'topic'));
          await state(page, 'merging');
          await call(page, 'continueRebase', r.cwd);
          await resolve(page, 'Theirs');
          await until(() => !merging());
          assert.equal(r.git('rev-list', '--count', '--merges', '-1', 'HEAD'), '1');
        });
      }
    });

    it('标签与远程分支同名：签出的是远程分支并跟踪它', async () => {
      const r = newRepo();
      r.git('checkout', '-q', '-b', 'feature');
      const tip = r.commit('Feature', { 'feature.txt': 'f\n' });
      r.git('clone', '-q', '--bare', r.cwd, `${r.cwd}.git`);
      r.git('checkout', '-q', 'main');
      r.git('branch', '-q', '-D', 'feature');
      r.git('remote', 'add', 'origin', `${r.cwd}.git`);
      r.git('fetch', '-q', 'origin');
      r.git('tag', 'origin/feature', 'main');
      await open(r, async (page) => {
        await call(page, 'checkout', [r.cwd], 'origin/feature');
        await until(() => r.git('branch', '--show-current') === 'feature');
      });
      assert.equal(r.git('rev-parse', 'HEAD'), tip);
      assert.deepEqual(['remote', 'merge'].map((k) => r.git('config', `branch.feature.${k}`)), ['origin', 'refs/heads/feature']);
    });

    it('标签与分支同名：两分支的文件差异取分支的内容', async () => {
      const r = newRepo();
      r.git('tag', 'dup');
      r.git('checkout', '-q', '-b', 'dup');
      r.commit('On dup', { 'd.txt': 'd\n' });
      r.git('checkout', '-q', 'main');
      await open(r, async (page) => {
        await page.evaluate(async (root) => (await import('/src/features/branches/compare.ts')).showFilesDiff([root], 'main', 'dup'), r.cwd);
        await page.locator('[data-tool-window="git"]').getByText('d.txt', { exact: true }).waitFor();
      });
    });

    it('标签与分支同名：变基到分支', async () => {
      const r = newRepo();
      r.git('tag', 'dup');
      r.git('checkout', '-q', '-b', 'dup');
      r.commit('On dup', { 'd.txt': 'd\n' });
      r.git('checkout', '-q', 'main');
      r.commit('Main work', { 'm.txt': 'm\n' });
      await open(r, async (page) => {
        await call(page, 'rebaseOnto', [r.cwd], 'dup');
        await note(page, 'Rebased main on dup').waitFor();
      });
      assert.deepEqual(r.log(2), ['Main work', 'On dup']);
    });

    it('从修订获取：覆盖未跟踪、忽略的文件前先确认，取消后内容不变', async () => {
      const r = newRepo();
      const old = r.commit('Add', { 'cfg.txt': 'old\n', 'ign.txt': 'old\n' });
      r.git('rm', '-q', 'cfg.txt', 'ign.txt');
      r.commit('Remove', { '.gitignore': 'ign.txt\n' });
      r.write('cfg.txt', 'PRECIOUS\n');
      r.write('ign.txt', 'PRECIOUS\n');
      const files = ['cfg.txt', 'ign.txt'].map((p) => ({ path: p, status: 'added' }));
      await open(r, async (page) => {
        const ask = dialog(page, 'Get from Revision');
        await until(() => page.evaluate(async () => (await import('/src/state/changes.ts')).useChanges.getState().snapshot?.unversioned.length === 1));
        for (const agreed of [false, true]) {
          await call(page, 'commitChangesAction', 'getFromRevision', r.cwd, old, files);
          await ask.getByText('cfg.txt').waitFor();
          await button(ask, 'Overwrite').click();
          // 默认不列出的忽略文件由后端发现。
          await ask.getByText('ign.txt').waitFor();
          assert.equal(r.read('cfg.txt') + r.read('ign.txt'), 'PRECIOUS\nPRECIOUS\n');
          await button(ask, agreed ? 'Overwrite' : 'Cancel').click();
          await idle(page, r.cwd);
        }
        await note(page, '2 files updated to').waitFor();
        assert.equal(r.read('cfg.txt') + r.read('ign.txt'), 'old\nold\n');
      });
    });

    it('贮藏策略：只存在于暂存区的内容放不回去时说明原因并保留贮藏', async () => {
      const r = newRepo();
      r.git('checkout', '-q', '-b', 'topic');
      r.commit('Topic work', { 'topic.txt': 't\n' });
      r.git('checkout', '-q', 'main');
      r.commit('Main change', { 'shared.txt': shared('main') });
      r.git('checkout', '-q', 'topic');
      r.write('shared.txt', shared('staged'));
      r.git('add', 'shared.txt');
      r.write('shared.txt', shared('two'));
      const own = await startEnv({ dir: path.join(env.dir, 'index-only'), noBuild: true });
      try {
        await own.rpc('app.patchSettings', { patch: { git: { saveChangesPolicy: 'stash' } } });
        await open(r, async (page) => {
          await call(page, 'rebaseOnto', r.cwd, 'main');
          await note(page, 'Staged changes were not fully restored').getByText('shared.txt').waitFor();
          await shot(page, 'index-only');
          assert.equal(await dialog(page, 'Conflicts').count(), 0);
        }, { server: own });
      } finally {
        own.stop();
      }
      assert.deepEqual([r.read('shared.txt'), r.git('show', 'stash@{0}^2:shared.txt')], [shared('main'), shared('staged').trim()]);
    });

    it('命令行造成的拣选、还原、合并：按钮随状态出现，解决后才能继续', async () => {
      const r = conflicting();
      assert.throws(() => r.git('cherry-pick', 'topic'));
      await open(r, async (page) => {
        await state(page, 'cherryPicking');
        const visible = (id) => page.evaluate(async (i) => { const a = (await import('/src/actions/registry.ts')).getAction(i); return a.isVisible?.() ?? true; }, id);
        await banner(page).getByText('Abort').waitFor();
        assert.deepEqual([await visible('git.continueCherryPick'), await visible('git.abortCherryPick'), await banner(page).getByText('Continue').count()], [false, true, 0]);
        r.write('shared.txt', shared('mine'));
        r.git('add', 'shared.txt');
        await banner(page).getByText('Continue').waitFor();
        assert.equal(await visible('git.continueCherryPick'), true);
        await banner(page).getByText('Continue').click();
        await note(page, 'Cherry-pick continue successful').waitFor();
        assert.equal(r.log(1)[0], 'Topic change');

        assert.throws(() => r.git('revert', '--no-edit', 'HEAD~1'));
        await state(page, 'reverting');
        assert.equal(await visible('git.abortRevert'), true);
        await banner(page).getByText('Abort').click();
        await button(dialog(page, 'Abort Revert'), 'Abort').click();
        await note(page, 'Revert abort succeeded').waitFor();

        r.git('checkout', '-q', '-b', 'other', 'HEAD~2');
        r.commit('Other', { 'shared.txt': shared('other') });
        assert.throws(() => r.git('merge', 'topic'));
        await state(page, 'merging');
        assert.deepEqual([await visible('git.merge'), await visible('git.abortMerge')], [false, true]);
        await banner(page).getByText('Abort').click();
        await button(dialog(page, 'Abort Merge'), 'Abort').click();
        await note(page, 'Merge abort succeeded').waitFor();
      });
      assert.equal(dirty(r), '');
    });

    it('应用重启后仍可中止，放回本地改动', async () => {
      const r = conflicting();
      r.git('checkout', '-q', 'topic');
      r.write('base.txt', 'local\n');
      const dir = path.join(env.dir, 'restart');
      let own = await startEnv({ dir, noBuild: true });
      try {
        await open(r, async (page) => {
          await call(page, 'rebaseOnto', r.cwd, 'main');
          await dialog(page, 'Conflicts').waitFor();
        }, { server: own });
        own.stop();
        own = await startEnv({ dir, noBuild: true });
        await open(r, async (page) => {
          await state(page, 'rebasing');
          await banner(page).getByText('Abort').click();
          await button(dialog(page, 'Abort Rebase'), 'Abort').click();
          await note(page, 'Abort rebase succeeded').waitFor();
          await until(() => r.read('base.txt') === 'local\n');
        }, { server: own });
      } finally {
        own.stop();
      }
      assert.deepEqual([r.log(1)[0], r.git('branch', '--show-current')], ['Topic change', 'topic']);
    });
  });

  describe('变基选项', () => {
    it('--update-refs、--root 与切换分支', async () => {
      const r = five();
      r.git('checkout', '-q', '-b', 'top', 'main');
      r.git('branch', 'mid', 'HEAD~2');
      r.git('checkout', '-q', '-b', 'side', 'HEAD~4');
      r.commit('Side', { 'side.txt': 's\n' });
      r.git('checkout', '-q', 'top');
      await open(r, async (page) => {
        let d = await rebaseDialog(page, 'side');
        await option(page, d, '--update-refs');
        await button(d, 'Rebase').click();
        await note(page, 'Rebased top on side').waitFor();
        assert.deepEqual(r.log(3, 'mid'), ['c3', 'c2', 'Side']);
        // 记住的选项以标签显示，移除后换成切换分支。
        await action(page, 'git.rebase');
        d = dialog(page, 'Rebase');
        await d.locator('.rewrite-chips').getByRole('button').first().click();
        await option(page, d, 'Select another branch to rebase');
        await shot(page, 'rebase-branch');
        await d.getByRole('combobox').first().fill('side');
        await d.getByRole('combobox').last().fill('main');
        await button(d, 'Rebase').click();
        await note(page, 'Checked out main and rebased it on side').waitFor();
        assert.equal(r.git('branch', '--show-current'), 'main');
        // --root 时基底可以留空：历史重放后内容不变。
        await action(page, 'git.rebase');
        d = dialog(page, 'Rebase');
        await option(page, d, '--root');
        await shot(page, 'rebase-root');
        await button(d, 'Rebase').click();
        await note(page, 'Rebased main').waitFor();
        assert.deepEqual(r.log(3), ['c5', 'c4', 'c3']);
      });
    });

    it('签出远程分支并变基：建立本地分支', async () => {
      const r = newRepo();
      r.git('checkout', '-q', '-b', 'feature');
      r.commit('Feature', { 'feature.txt': 'f\n' });
      r.git('clone', '-q', '--bare', r.cwd, `${r.cwd}.git`);
      r.git('checkout', '-q', 'main');
      r.git('branch', '-q', '-D', 'feature');
      r.git('remote', 'add', 'origin', `${r.cwd}.git`);
      r.git('fetch', '-q', 'origin');
      r.commit('Main work', { 'main.txt': 'm\n' });
      await open(r, async (page) => {
        await call(page, 'rebaseOnto', r.cwd, 'main', 'origin/feature');
        await note(page, 'Checked out feature and rebased it on main').waitFor();
      });
      assert.deepEqual([r.log(), r.git('branch', '--show-current')], [['Feature', 'Main work', 'Initial commit'], 'feature']);
      assert.equal(r.git('rev-parse', '--abbrev-ref', 'feature@{u}'), 'origin/feature');
    });

    it('未跟踪文件挡住变基时可重试；空仓库不能变基', async () => {
      const r = newRepo();
      r.git('checkout', '-q', '-b', 'topic');
      r.commit('Topic', { 't.txt': 't\n' });
      r.git('checkout', '-q', 'main');
      r.commit('Adds file', { '新 文件.txt': 'n\n' });
      r.git('checkout', '-q', 'topic');
      r.write('新 文件.txt', 'mine\n');
      await open(r, async (page) => {
        await call(page, 'rebaseOnto', r.cwd, 'main');
        const n = 'Untracked Files Prevent Rebase';
        await note(page, n).waitFor();
        await shot(page, 'untracked');
        await act(page, n, 'View Files');
        await dialog(page, /Untracked Files/).getByText('新 文件.txt').waitFor();
        await page.keyboard.press('Escape');
        fs.unlinkSync(path.join(r.cwd, '新 文件.txt'));
        await act(page, n, 'Retry');
        await note(page, 'Rebase successful').waitFor();
      });
      const empty = newRepo();
      fs.rmSync(path.join(empty.cwd, '.git'), { recursive: true });
      empty.git('init', '-q');
      await open(empty, async (page) => {
        const enabled = await page.evaluate(async () => { const { getAction } = await import('/src/actions/registry.ts'); return ['git.merge', 'git.rebase', 'git.resetHead'].map((i) => getAction(i).isEnabled?.() ?? true); });
        assert.deepEqual(enabled, [false, false, false]);
        await call(page, 'rebaseOnto', empty.cwd, 'main');
        await note(page, 'Rebase not allowed').getByText('is empty').waitFor();
      });
    });
  });

  describe('改写的善后', () => {
    it('改写保留作者与时间；仓库变化后撤销入口消失', async () => {
      const r = newRepo();
      fs.writeFileSync(path.join(r.cwd, 'a "b" \n中.txt'), 'x\r\ny\r\n');
      r.git('add', '-A');
      r.git('commit', '-q', '-m', 'Odd name', '--author', '张三 <zs@example.com>', '--date', '1700000000 +0300');
      r.commit('Last', { 'l.txt': 'l\n' });
      const meta = () => r.git('log', '-1', '--format=%an|%ae|%ad|%T', '--date=raw', 'HEAD~1');
      const was = meta();
      await open(r, async (page) => {
        await call(page, 'reword', await commitOf(r, 'HEAD~1'));
        const d = dialog(page, 'Edit Commit Message');
        await d.locator('.cm-content').click();
        await page.keyboard.press(`${mod}+A`);
        await page.keyboard.type('Better');
        await page.keyboard.press(`${mod}+Enter`);
        await note(page, 'Commit Message Changed').getByText('Undo', { exact: true }).waitFor();
        assert.deepEqual([r.log(2), meta(), dirty(r)], [['Last', 'Better'], was, '']);
        r.commit('Outside', { 'o.txt': 'o\n' });
        await note(page, 'Commit Message Changed').waitFor({ state: 'detached' });
      });
    });

    it('丢弃所选改动后撤销；部分提交已存在时列出跳过的', async () => {
      const r = newRepo();
      r.commit('Two', { 'x.txt': 'x\n', 'y.txt': 'y\n' });
      const head = r.commit('Later', { 'later.txt': 'l\n' });
      r.git('checkout', '-q', '-b', 'topic');
      const fresh = r.commit('Fresh', { 'fresh.txt': 'f\n' });
      r.git('checkout', '-q', 'main');
      const changes = (await env.rpc('log.files', { commits: [{ root: r.cwd, hash: r.git('rev-parse', 'HEAD~1') }] }))[0].groups[0].changes.filter((c) => c.path === 'y.txt');
      await open(r, async (page) => {
        await call(page, 'commitChangesAction', 'drop', r.cwd, r.git('rev-parse', 'HEAD~1'), changes);
        await act(page, 'Changes dropped', 'Undo');
        await until(() => r.git('rev-parse', 'HEAD') === head);
        await idle(page, r.cwd);
        await call(page, 'cherryPick', [{ root: r.cwd, hash: fresh }, { root: r.cwd, hash: head }]);
        const n = note(page, 'Applied 1 commit from 2');
        await n.getByText(`${head.slice(0, 8)} was skipped`).waitFor();
        await shot(page, 'pick-skipped');
        // 其他功能交来的结果也有统一的提示。
        await page.evaluate(async (root) => {
          const { services } = await import('/src/services.ts');
          await services.handleHistoryResult('Extract', root, { kind: 'localChanges', files: ['a.txt'] });
        }, r.cwd);
        await note(page, 'Extract failed').getByText('a.txt').waitFor();
      });
      assert.deepEqual(r.log(2), ['Fresh', 'Later']);
    });

    it('多选整体移动；Windows 助记键与窄窗口', async () => {
      const r = five();
      await open(r, async (page) => {
        await call(page, 'interactiveRebaseFrom', r.cwd, r.git('rev-parse', 'HEAD~4'));
        const d = dialog(page, 'Rebasing Commits');
        const row = (t) => d.locator('.rewrite-row', { hasText: t });
        await row('c1').click();
        await row('c2').click({ modifiers: ['Shift'] });
        await page.keyboard.press('Alt+ArrowDown');
        const drop = await button(d, 'Drop').boundingBox();
        const side = await d.locator('.rewrite-todo').boundingBox();
        assert.ok(drop.x + drop.width <= side.x + side.width, '按钮不应被裁掉');
        await shot(page, 'interactive-windows');
        await button(d, 'Start Rebasing').click();
        await note(page, 'Rebase successful').getByText(/^Rebased main on [0-9a-f]{8}$/).waitFor();
        assert.deepEqual(r.log(), ['c5', 'c4', 'c2', 'c1', 'c3', 'Initial commit']);
        await call(page, 'resetTo', r.cwd, r.git('rev-parse', 'HEAD~1'));
        const reset = dialog(page, 'Git Reset');
        await reset.waitFor();
        await page.keyboard.press('Alt+H');
        assert.equal(await reset.getByRole('radio', { name: /Hard/ }).isChecked(), true);
        assert.equal(await reset.getByRole('radio', { name: /Hard/ }).evaluate((e) => e === document.activeElement), true);
        await shot(page, 'reset-windows');
        await page.keyboard.press('Enter');
        await until(() => r.log(1)[0] === 'c4');
      }, { query: { platform: 'windows' }, size: [760, 560] });
    });

    it('中文界面：选项菜单不截断，完成一次合并', async () => {
      const r = five();
      r.git('branch', 'topic', 'HEAD~1');
      r.git('checkout', '-q', 'topic');
      const own = await startEnv({ dir: path.join(env.dir, 'zh'), noBuild: true });
      try {
        await own.rpc('app.patchSettings', { patch: { appearance: { language: 'zh' } } });
        await open(r, async (page) => {
          await action(page, 'git.merge');
          await page.getByText('修改选项').click();
          const texts = page.locator('.rewrite-options .plist-list .plist-text, .rewrite-options [role=option] .plist-text');
          await texts.first().waitFor();
          assert.deepEqual(await texts.evaluateAll((all) => all.filter((e) => e.scrollWidth > e.clientWidth).map((e) => e.textContent)), []);
          await shot(page, 'merge-options-zh');
          await page.keyboard.press('Escape');
          const d = dialog(page, '合并到 topic');
          await d.getByRole('combobox').first().fill('main');
          await button(d, '合并').click();
          await until(() => r.log(1)[0] === 'c5');
        }, { server: own });
      } finally {
        own.stop();
      }
    });
  });
});
