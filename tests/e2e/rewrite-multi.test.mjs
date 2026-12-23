// 多仓库的变基与重置，以及容易漏掉的竞态。node --test tests/e2e/rewrite-multi.test.mjs，环境变量见 rewrite-lib.mjs
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { act, action, button, call, conflicting, dialog, dirty, five, groupOf, idle, intercept, newRepo, note, open, resolve, shared, shot, state, until } from './rewrite-lib.mjs';

/** topic 与 main 分叉但不冲突，停在 topic。 */
function diverged() {
  const r = newRepo();
  r.git('checkout', '-q', '-b', 'topic');
  r.commit('Topic work', { 'topic.txt': 't\n' });
  r.git('checkout', '-q', 'main');
  r.commit('Main work', { 'main.txt': 'm\n' });
  r.git('checkout', '-q', 'topic');
  return r;
}
function stuck() {
  const r = conflicting();
  r.git('checkout', '-q', 'topic');
  return r;
}
const loaded = (page, n) => until(() => page.evaluate(async (k) => (await import('/src/state/project.ts')).useProject.getState().repos.length === k, n));

describe('多仓库与竞态', { concurrency: 3 }, () => {
  describe('变基', () => {
    it('第二个仓库冲突后中止并回滚；重来后全部完成只提示一次', async () => {
      const g = groupOf(diverged(), stuck(), diverged());
      const [a, b, c] = g.members;
      const heads = g.members.map((r) => r.git('rev-parse', 'HEAD'));
      await open(g, async (page) => {
        await loaded(page, 3);
        await call(page, 'rebaseOnto', [a.cwd, b.cwd, c.cwd], 'main');
        await dialog(page, 'Conflicts').waitFor();
        assert.equal(a.log(2)[1], 'Main work');
        assert.equal(c.git('rev-parse', 'HEAD'), heads[2]);
        await page.keyboard.press('Escape');
        const n = 'Rebase stopped due to conflicts in r1';
        await act(page, n, 'Abort');
        const d = dialog(page, 'Abort Rebase');
        await d.getByText('Abort rebase in r1 only or also rollback rebase in r0?').waitFor();
        await shot(page, 'abort-rollback');
        await button(d, 'Abort and Rollback').click();
        await until(() => a.git('rev-parse', 'HEAD') === heads[0]);
        assert.deepEqual(g.members.map((r) => r.git('rev-parse', 'topic')), heads);
        for (const r of [a, b]) await idle(page, r.cwd);

        await call(page, 'rebaseOnto', [a.cwd, b.cwd, c.cwd], 'main');
        await dialog(page, 'Conflicts').waitFor();
        await page.keyboard.press('Escape');
        await note(page, n).waitFor();
        // 从提示条等其他入口继续，也要接着执行后面的仓库。
        b.write('shared.txt', shared('merged'));
        b.git('add', 'shared.txt');
        await call(page, 'continueRebase', b.cwd);
        await button(dialog(page, 'Git Commit Message'), 'OK').click();
        await note(page, 'Rebased topic on main').waitFor();
        assert.equal(await page.evaluate(async () => (await import('/src/state/notifications.ts')).useNotifications.getState().items.filter((i) => i.title.startsWith('Rebase successful')).length), 1);
      });
      assert.deepEqual(g.members.map((r) => r.log(2)[1]), ['Main work', 'Main change', 'Main work']);
    });

    it('等待期间已完成的仓库切换过分支时不回滚，避免动到别的分支', async () => {
      const g = groupOf(diverged(), stuck());
      const [a, b] = g.members;
      await open(g, async (page) => {
        await loaded(page, 2);
        await call(page, 'rebaseOnto', [a.cwd, b.cwd], 'main');
        await dialog(page, 'Conflicts').waitFor();
        await page.keyboard.press('Escape');
        const n = 'Rebase stopped due to conflicts in r1';
        await note(page, n).waitFor();
        a.git('checkout', '-q', '-b', 'elsewhere');
        const rebased = a.git('rev-parse', 'HEAD');
        await act(page, n, 'Abort');
        await button(dialog(page, 'Abort Rebase'), 'Abort and Rollback').click();
        await note(page, 'Rebase rollback failed').getByText('Repository has already been changed').waitFor();
        assert.deepEqual(['elsewhere', 'topic'].map((x) => a.git('rev-parse', x)), [rebased, rebased]);
        await idle(page, b.cwd);
      });
    });
  });

  describe('合并回滚', () => {
    /** 第一个仓库能合并，第二个被未跟踪文件挡住。 */
    const half = () => {
      const make = (blocked) => {
        const r = newRepo();
        r.git('checkout', '-q', '-b', 'topic');
        r.commit('Topic work', { 'topic.txt': 't\n' });
        r.git('checkout', '-q', 'main');
        r.commit('Main work', { 'main.txt': 'm\n' });
        if (blocked) r.write('topic.txt', 'mine\n');
        return r;
      };
      return groupOf(make(false), make(true));
    };
    it('没有变化时照常回滚；询问期间切换过分支则不动它，并说明原因', async () => {
      for (const moved of [false, true]) {
        const g = half();
        const [a, b] = g.members;
        const before = a.git('rev-parse', 'main');
        await open(g, async (page) => {
          await loaded(page, 2);
          await call(page, 'mergeBranch', [a.cwd, b.cwd], 'topic');
          const d = dialog(page, 'Merge Was Not Completed');
          await d.waitFor();
          const merged = a.git('rev-parse', 'main');
          assert.notEqual(merged, before);
          if (moved) a.git('checkout', '-q', '-b', 'elsewhere');
          await button(d, 'Rollback').click();
          await note(page, moved ? 'Error during rollback' : 'Rollback successful').waitFor();
          if (moved) {
            await note(page, 'Error during rollback').getByText('Repository has already been changed').waitFor();
            assert.deepEqual(['main', 'elsewhere'].map((x) => a.git('rev-parse', x)), [merged, merged]);
          } else assert.equal(a.git('rev-parse', 'main'), before);
          await idle(page, a.cwd);
        });
      }
    });
  });

  describe('重置', () => {
    it('每个仓库一个提交；被挡住的仓库单独询问，可强制', async () => {
      const make = () => {
        const r = newRepo();
        r.commit('Change top', { 'shared.txt': 'TOP\ntwo\nthree\n' });
        return r;
      };
      const g = groupOf(make(), make());
      const [a, b] = g.members;
      b.write('shared.txt', 'LOCAL\n');
      await open(g, async (page) => {
        await loaded(page, 2);
        const target = (r) => r.git('rev-parse', 'HEAD~1');
        await call(page, 'resetTo', a.cwd, target(a), [{ root: b.cwd, hash: target(b) }]);
        const d = dialog(page, 'Git Reset');
        await d.getByText('main in r0').waitFor();
        await d.getByText('main in r1').waitFor();
        await shot(page, 'reset-multi');
        await d.getByRole('radio', { name: /Keep/ }).check({ force: true });
        await button(d, 'Reset').click();
        await page.getByRole('button', { name: 'Hard Reset' }).click();
        await note(page, 'Reset successful').waitFor();
      });
      for (const r of g.members) assert.deepEqual([r.log(), r.read('shared.txt'), dirty(r)], [['Initial commit'], 'one\ntwo\nthree\n', '']);
    });

    it('软重置把差异留在暂存区', async () => {
      const r = five();
      await open(r, async (page) => {
        await call(page, 'resetTo', r.cwd, r.git('rev-parse', 'HEAD~1'));
        const d = dialog(page, 'Git Reset');
        await d.getByRole('radio', { name: /Soft/ }).check({ force: true });
        await button(d, 'Reset').click();
        await note(page, 'Reset successful').waitFor();
      });
      assert.deepEqual([r.log(1), dirty(r)], [['c4'], 'A  f5.txt']);
    });
  });

  describe('竞态与重试', () => {
    it('合并对话框：检查完成前点合并，已合并的分支仍被拦下', async () => {
      const r = newRepo();
      r.git('branch', 'old');
      r.commit('More', { 'm.txt': 'm\n' });
      await open(r, async (page) => {
        let release;
        const gate = new Promise((res) => (release = res));
        await intercept(page, 'branch.compare', () => gate);
        await action(page, 'git.merge');
        const d = dialog(page, 'Merge into main');
        await d.getByLabel('Branch to merge').fill('old');
        await button(d, 'Merge').click();
        release(undefined);
        await d.locator('[aria-invalid=true]').waitFor();
        await until(() => button(d, 'Merge').isDisabled());
        await page.waitForTimeout(200);
        assert.equal(await d.isVisible(), true);
      });
    });

    it('todo 与 git 计算的不一致时可重新获取再试', async () => {
      const r = five();
      await open(r, async (page) => {
        let first = true;
        await intercept(page, 'rebase.runInteractive', () => {
          if (!first) return undefined;
          first = false;
          return { err: { code: 'todoMismatch', message: 'mismatch' } };
        });
        await call(page, 'interactiveRebaseFrom', r.cwd, r.git('rev-parse', 'HEAD~1'));
        const d = dialog(page, 'Rebasing Commits');
        const drop = async () => {
          await d.locator('.rewrite-row', { hasText: 'c4' }).click();
          await page.keyboard.press('Delete');
          await button(d, 'Start Rebasing').click();
        };
        await drop();
        await button(dialog(page, 'Cannot Start Rebase'), 'Retry').click();
        await drop();
        await note(page, 'Rebase successful').waitFor();
      });
      assert.deepEqual(r.log(2), ['c5', 'c3']);
    });

    it('连续两个提交都冲突：每次提交后只继续一次', async () => {
      const r = newRepo();
      r.git('checkout', '-q', '-b', 'topic');
      r.commit('T1', { 'shared.txt': shared('t1') });
      r.commit('T2', { 'shared.txt': shared('t2') });
      r.commit('T3', { 't3.txt': '3\n' });
      r.git('checkout', '-q', 'main');
      r.commit('Main change', { 'shared.txt': shared('main') });
      await open(r, async (page) => {
        await call(page, 'cherryPick', ['topic', 'topic~1', 'topic~2'].map((x) => ({ root: r.cwd, hash: r.git('rev-parse', x) })));
        const commit = async () => {
          await until(() => page.evaluate(async () => (await import('/src/features/commit/inclusion.ts')).includedItems().length > 0));
          await button(page.getByRole('region', { name: 'Commit' }), 'Commit').click();
        };
        const box = page.locator('.cm-content[contenteditable=true]').first();
        await resolve(page, 'Yours');
        // 保留自己的版本后没有可提交的内容，改成别的结果再提交。
        r.write('shared.txt', shared('t1 merged'));
        r.git('add', 'shared.txt');
        await box.filter({ hasText: 'T1' }).waitFor();
        await commit();
        await resolve(page, 'Theirs');
        await box.filter({ hasText: 'T2' }).waitFor();
        assert.equal(await dialog(page, 'Conflicts').count(), 0);
        await commit();
        const done = note(page, 'Cherry-pick successful');
        await done.getByText('T1').waitFor();
        await done.getByText('T3').waitFor();
      });
      assert.deepEqual(r.log(), ['T3', 'T2', 'T1', 'Main change', 'Initial commit']);
      await until(() => dirty(r) === '');
    });
  });
});
