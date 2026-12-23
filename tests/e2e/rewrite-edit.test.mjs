// 拣选、还原、重置、提交编辑。node --test tests/e2e/rewrite-edit.test.mjs，环境变量见 rewrite-lib.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { act, action, button, call, commitOf, conflicting, dialog, dirty, env, five, idle, mod, newRepo, note, open, resolve, shared, shot, state, until } from './rewrite-lib.mjs';

// 各组使用不同的仓库与浏览器上下文，可以同时进行；组内共用记住的选项，依次执行。
describe('拣选、重置与提交编辑', { concurrency: 3 }, () => {
  describe('拣选与还原', () => {
    it('按旧到新拣选；冲突解决后在提交窗口提交并继续剩余提交', async () => {
      const r = conflicting();
      r.git('checkout', '-q', 'topic');
      r.commit('Topic more', { 'more.txt': 'm\n' });
      r.git('checkout', '-q', 'main');
      await open(r, async (page) => {
        await call(page, 'cherryPick', ['topic', 'topic~1'].map((x) => ({ root: r.cwd, hash: r.git('rev-parse', x) })));
        await resolve(page, 'Theirs');
        const box = page.locator('.cm-content[contenteditable=true]').first();
        await box.filter({ hasText: 'Topic change' }).waitFor();
        await shot(page, 'pick-commit');
        await button(page.getByRole('region', { name: 'Commit' }), 'Commit').click();
        await note(page, 'Cherry-pick successful').waitFor();
        await shot(page, 'pick-done');
      });
      assert.deepEqual(r.log(), ['Topic more', 'Topic change', 'Main change', 'Initial commit']);
      assert.equal(fs.existsSync(path.join(r.cwd, '.git/CHERRY_PICK_HEAD')), false);
    });

    for (const by of ['continue', 'commit'])
      it(`签名失败停下后仍能做完剩余提交：${by === 'commit' ? '用户自行提交' : '从菜单继续'}`, async () => {
        const r = newRepo();
        r.git('checkout', '-q', '-b', 'topic');
        for (const n of ['p1', 'p2', 'p3']) r.commit(n, { [n]: n });
        r.git('checkout', '-q', 'main');
        await open(r, async (page) => {
          // 打开之后再改配置：仓库自带 gpg.program 时会先要求信任。
          r.git('config', 'commit.gpgsign', 'true');
          r.git('config', 'gpg.program', 'gitloom-no-such-gpg');
          await call(page, 'cherryPick', ['topic', 'topic~1', 'topic~2'].map((x) => ({ root: r.cwd, hash: r.git('rev-parse', x) })));
          await note(page, 'Cherry-pick failed').waitFor();
          await state(page, 'cherryPicking');
          await idle(page, r.cwd);
          r.git('config', 'commit.gpgsign', 'false');
          if (by === 'commit') r.git('commit', '-q', '--no-edit');
          else await action(page, 'git.continueCherryPick');
          await note(page, /Cherry-pick (continue )?successful/).waitFor();
        });
        assert.deepEqual(r.log(3), ['p3', 'p2', 'p1']);
        assert.equal(dirty(r), '');
      });

    it('改动已存在时提示没有可拣选的内容', async () => {
      const r = five();
      await open(r, async (page) => {
        await call(page, 'cherryPick', [{ root: r.cwd, hash: r.git('rev-parse', 'HEAD~2') }]);
        await note(page, 'Nothing to cherry-pick').waitFor();
      });
      assert.equal(r.log(1)[0], 'c5');
    });

    it('还原会覆盖本地改动时，搁置后重试并放回', async () => {
      const r = newRepo();
      r.commit('Change top', { 'shared.txt': 'TOP\ntwo\nthree\n' });
      r.write('shared.txt', 'TOP\ntwo\nLOCAL\n');
      await open(r, async (page) => {
        await call(page, 'revertCommits', [{ root: r.cwd, hash: r.git('rev-parse', 'HEAD') }]);
        await note(page, 'Revert failed').waitFor();
        await act(page, 'Revert failed', 'Shelve Changes and Retry');
        await note(page, 'Revert successful').waitFor();
        await until(() => r.read('shared.txt') === 'one\ntwo\nLOCAL\n');
      });
      assert.equal(r.log(1)[0], 'Revert "Change top"');
    });

    it('不允许还原合并提交；中止冲突的还原', async () => {
      const r = newRepo();
      r.commit('A', { 'shared.txt': 'A\n' });
      r.commit('B', { 'shared.txt': 'B\n' });
      r.git('checkout', '-q', '-b', 'side', 'HEAD~1');
      r.commit('Side', { 's.txt': 's\n' });
      r.git('checkout', '-q', 'main');
      r.git('merge', '-q', '--no-edit', 'side');
      const head = r.git('rev-parse', 'HEAD');
      await open(r, async (page) => {
        await call(page, 'revertCommits', [{ root: r.cwd, hash: head }]);
        await dialog(page, 'Revert failed').getByText('Reverting merge commits is not allowed').waitFor();
        await page.keyboard.press('Enter');
        await call(page, 'revertCommits', [{ root: r.cwd, hash: r.git('rev-parse', 'HEAD~2') }]);
        await dialog(page, 'Conflicts').waitFor();
        await page.keyboard.press('Escape');
        await act(page, 'Revert was performed with conflicts', 'Abort Revert');
        await button(dialog(page, 'Abort Revert'), 'Abort').click();
        await note(page, 'Revert abort succeeded').waitFor();
      });
      assert.equal(r.git('rev-parse', 'HEAD'), head);
      assert.equal(dirty(r), '');
    });
  });

  describe('多仓库与退回常规变基', () => {
    it('拣选按仓库分组依次执行', async () => {
      const [a, b] = [five(), five()];
      const group = `picks-${process.pid}`;
      fs.mkdirSync(path.join(env.demo, group));
      const moved = [a, b].map((r, i) => {
        r.git('checkout', '-q', '-b', 'side', 'HEAD~2');
        fs.renameSync(r.cwd, path.join(env.demo, group, `r${i}`));
        return { cwd: path.join(fs.realpathSync(env.demo), group, `r${i}`), git: (...x) => env.git(`${group}/r${i}`, ...x) };
      });
      await open({ name: group, cwd: path.join(fs.realpathSync(env.demo), group) }, async (page) => {
        await until(() => page.evaluate(async () => (await import('/src/state/project.ts')).useProject.getState().repos.length === 2));
        const list = moved.flatMap((r) => ['main', 'main~1'].map((x) => ({ root: r.cwd, hash: r.git('rev-parse', x) })));
        await call(page, 'cherryPick', list);
        for (const n of ['r0', 'r1']) await note(page, `Cherry-pick successful in ${n}`).waitFor();
      });
      for (const r of moved) assert.deepEqual(r.git('log', '--format=%s', '-3').split('\n'), ['c5', 'c4', 'c3']);
    });

    it('丢弃提交引起冲突时进入变基流程，中止后回到原状', async () => {
      const r = newRepo();
      r.commit('A', { 'shared.txt': shared('A') });
      r.commit('B', { 'shared.txt': shared('B') });
      const head = r.git('rev-parse', 'HEAD');
      await open(r, async (page) => {
        await call(page, 'dropCommits', [await commitOf(r, 'HEAD~1')]);
        await button(dialog(page, 'Drop Commit'), 'Drop').click();
        await dialog(page, 'Conflicts').waitFor();
        await page.keyboard.press('Escape');
        await act(page, 'Rebase stopped due to conflicts', 'Abort');
        await button(dialog(page, 'Abort Rebase'), 'Abort').click();
        await note(page, 'Abort rebase succeeded').waitFor();
      });
      assert.equal(r.git('rev-parse', 'HEAD'), head);
      assert.equal(r.git('branch', '--show-current'), 'main');
    });
  });

  describe('重置', () => {
    it('混合重置保留文件；硬重置丢弃改动', async () => {
      const r = five();
      const target = r.git('rev-parse', 'HEAD~2');
      await open(r, async (page) => {
        await call(page, 'resetTo', r.cwd, target);
        const d = dialog(page, 'Git Reset');
        await d.waitFor();
        await shot(page, 'reset');
        assert.equal(await d.getByRole('radio', { name: /Mixed/ }).isChecked(), true);
        await button(d, 'Reset').click();
        await note(page, 'Reset successful').waitFor();
        assert.equal(r.git('rev-parse', 'HEAD'), target);
        assert.equal(r.read('f5.txt'), '5\n');
        r.git('add', '-A');
        await call(page, 'resetTo', r.cwd, target);
        await d.getByRole('radio', { name: /Hard/ }).check({ force: true });
        await button(d, 'Reset').click();
        await until(() => dirty(r) === '');
      });
    });

    it('Keep 模式遇到冲突的本地改动时智能重置；Reset HEAD 校验目标', async () => {
      const r = newRepo();
      r.commit('Change top', { 'shared.txt': 'TOP\ntwo\nthree\n' });
      r.write('shared.txt', 'TOP\ntwo\nLOCAL\n');
      await open(r, async (page) => {
        await call(page, 'resetTo', r.cwd, r.git('rev-parse', 'HEAD~1'));
        const d = dialog(page, 'Git Reset');
        await d.getByRole('radio', { name: /Keep/ }).check({ force: true });
        await button(d, 'Reset').click();
        await page.getByRole('button', { name: /Smart Reset/ }).click();
        await until(() => r.read('shared.txt') === 'one\ntwo\nLOCAL\n');
        assert.deepEqual(r.log(), ['Initial commit']);
        await action(page, 'git.resetHead');
        const h = dialog(page, 'Reset Head');
        await h.getByLabel('To Commit:').fill('nope');
        await button(h, 'Validate').click();
        await h.getByLabel('To Commit:').and(page.locator('[aria-invalid=true]')).waitFor();
        await h.getByLabel('To Commit:').fill('ORIG_HEAD');
        await button(h, 'Validate').click();
        await h.getByText('Change top').waitFor();
        await shot(page, 'reset-head');
        await button(h, 'Reset').click();
        await until(() => r.log(1)[0] === 'Change top');
      });
    });
  });

  describe('提交编辑', () => {
    it('改写消息并撤销', async () => {
      const r = five();
      const head = r.git('rev-parse', 'HEAD');
      await open(r, async (page) => {
        await call(page, 'reword', await commitOf(r, 'HEAD~2'));
        const d = dialog(page, 'Edit Commit Message');
        await d.locator('.cm-content').click();
        await shot(page, 'reword');
        await page.keyboard.press(`${mod}+A`);
        await page.keyboard.type('c3 better');
        await page.keyboard.press(`${mod}+Enter`);
        await note(page, 'Commit Message Changed').waitFor();
        assert.deepEqual(r.log(3), ['c5', 'c4', 'c3 better']);
        await act(page, 'Commit Message Changed', 'Edit Again');
        await d.locator('.cm-content', { hasText: 'c3 better' }).waitFor();
        await page.keyboard.press('Escape');
        await d.waitFor({ state: 'detached' });
        await page.evaluate(async () => {
          const { useNotifications } = await import('/src/state/notifications.ts');
          const n = Object.values(useNotifications.getState()).flat().find((x) => x?.title === 'Commit Message Changed');
          n.actions[0].run();
        });
        await until(() => r.git('rev-parse', 'HEAD') === head);
      });
    });

    it('压缩不相邻的提交', async () => {
      const r = five();
      await open(r, async (page) => {
        await call(page, 'squashCommits', [await commitOf(r, 'HEAD'), await commitOf(r, 'HEAD~3')]);
        const d = dialog(page, 'Squashed Commit Message');
        await d.locator('.cm-content', { hasText: 'c2' }).waitFor();
        await button(d, 'OK').click();
        await note(page, 'Commits Squashed').waitFor();
      });
      assert.deepEqual(r.log(), ['c4', 'c3', 'c2', 'c1', 'Initial commit']);
      assert.match(r.git('log', '-1', '--format=%B', 'HEAD~2'), /c2[\s\S]*c5/);
    });

    it('丢弃提交前确认，可撤销', async () => {
      const r = five();
      const head = r.git('rev-parse', 'HEAD');
      await open(r, async (page) => {
        await call(page, 'dropCommits', [await commitOf(r, 'HEAD~1'), await commitOf(r, 'HEAD~2')]);
        const d = dialog(page, 'Drop Commits');
        await d.waitFor();
        await shot(page, 'drop');
        await button(d, 'Drop').click();
        await note(page, 'Dropped 2 commits').waitFor();
        assert.deepEqual(r.log(), ['c5', 'c2', 'c1', 'Initial commit']);
        await act(page, 'Dropped 2 commits', 'Undo');
        await until(() => r.git('rev-parse', 'HEAD') === head);
      });
    });

    it('撤销最后一个提交：改动进入变更列表，消息填入提交窗口', async () => {
      const r = five();
      await open(r, async (page) => {
        await call(page, 'undoCommit', await commitOf(r, 'HEAD~1'));
        await dialog(page, 'Cannot Undo Commit').waitFor();
        await page.keyboard.press('Enter');
        await call(page, 'undoCommit', await commitOf(r, 'HEAD'));
        const d = dialog(page, 'Select Target Changelist');
        await d.waitFor();
        await shot(page, 'undo-commit');
        await button(d, 'OK').click();
        await note(page, 'Undo commit successful').waitFor();
        await until(() => r.log(1)[0] === 'c4');
        await page.locator('.cm-content', { hasText: 'c5' }).waitFor();
        const lists = await page.evaluate(async () => (await import('/src/state/changes.ts')).useChanges.getState().snapshot.changelists.filter((l) => l.changes.length).map((l) => [l.name, l.changes.map((c) => c.path)]));
        assert.deepEqual(lists, [['c5', ['f5.txt']]]);
      });
    });

    it('拆分提交：提取与丢弃所选改动，还原所选改动到工作区', async () => {
      const r = newRepo();
      r.commit('Two files', { 'x.txt': 'x\n', 'y.txt': 'y\n', 'z.txt': 'z\n' });
      r.commit('Later', { 'later.txt': 'l\n' });
      const changes = async (rev, ...names) => (await env.rpc('log.files', { commits: [{ root: r.cwd, hash: r.git('rev-parse', rev) }] }))[0].groups[0].changes.filter((c) => names.includes(c.path));
      const files = (rev) => r.git('show', '--format=', '--name-only', rev).split('\n').join(' ');
      await open(r, async (page) => {
        await call(page, 'commitChangesAction', 'extract', r.cwd, r.git('rev-parse', 'HEAD~1'), await changes('HEAD~1', 'y.txt'));
        const d = dialog(page, 'New Commit Message');
        await d.locator('.cm-content').click();
        await page.keyboard.press(`${mod}+A`);
        await page.keyboard.type('Only y');
        await button(d, 'OK').click();
        await note(page, 'Changes extracted').waitFor();
        assert.deepEqual(r.log(), ['Later', 'Only y', 'Two files', 'Initial commit']);
        assert.equal(files('HEAD~1'), 'y.txt');
        assert.equal(files('HEAD~2'), 'x.txt z.txt');
        await call(page, 'commitChangesAction', 'drop', r.cwd, r.git('rev-parse', 'HEAD~2'), await changes('HEAD~2', 'z.txt'));
        await note(page, 'Changes dropped').waitFor();
        assert.equal(files('HEAD~2'), 'x.txt');
        // 不能拿走提交里的全部改动。
        await call(page, 'commitChangesAction', 'drop', r.cwd, r.git('rev-parse', 'HEAD~2'), await changes('HEAD~2', 'x.txt'));
        await dialog(page, 'Could Not Drop Selected Changes').getByText('Unable to drop all changes from the commit').waitFor();
        await page.keyboard.press('Enter');
        await call(page, 'commitChangesAction', 'revert', r.cwd, r.git('rev-parse', 'HEAD~2'), await changes('HEAD~2', 'x.txt'));
        await button(dialog(page, 'Select Target Changelist'), 'OK').click();
        await until(() => !fs.existsSync(path.join(r.cwd, 'x.txt')));
      });
    });
  });
});
