// 合并与变基（含交互式）。node --test tests/e2e/rewrite.test.mjs，环境变量见 rewrite-lib.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { act, action, button, call, commitOf, conflicting, dialog, dirty, env, five, mod, newRepo, note, open, registers, resolve, shared, shot, until } from './rewrite-lib.mjs';

// 各组使用不同的仓库与浏览器上下文，可以同时进行；组内共用记住的选项，依次执行。
describe('历史改写', { concurrency: 3 }, () => {
  describe('合并', () => {
    it('对话框：选项互斥、禁止快进并使用自定义消息', async () => {
      const r = newRepo();
      r.git('checkout', '-q', '-b', 'topic');
      r.commit('Topic work', { 'topic.txt': 't\n' });
      r.git('checkout', '-q', 'main');
      await open(r, async (page) => {
        await action(page, 'git.merge');
        const d = dialog(page, 'Merge into main');
        await d.waitFor();
        await shot(page, 'merge-dialog');
        await until(() => button(d, 'Merge').isDisabled());
        await d.getByLabel('Branch to merge').fill('topic');
        await d.getByText('Modify options').click();
        await shot(page, 'merge-options');
        const item = (t) => page.locator('.lpopup-body').getByText(t, { exact: true }).last();
        await item('--squash').click();
        await d.getByText('Modify options').click();
        // --squash 与 --no-ff 互斥：前者选中后后者不可选。
        await item('--no-ff').click({ force: true });
        await page.keyboard.press('Escape');
        assert.equal(await d.locator('.rewrite-chips').getByText('--no-ff').count(), 0);
        await d.locator('.rewrite-chips').getByRole('button').first().click();
        await d.getByText('Modify options').click();
        await item('--no-ff').click();
        await d.getByText('Modify options').click();
        await item('-m').click();
        await d.getByLabel('Commit message:').fill('Bring topic in');
        await shot(page, 'merge-filled');
        await button(d, 'Merge').click();
        await until(() => r.log(1)[0] === 'Bring topic in');
      });
      assert.equal(r.git('log', '-1', '--format=%P').split(' ').length, 2);
    });

    it('冲突解决后自动提交合并，并可删除已合并的分支', async () => {
      const r = conflicting();
      await open(r, async (page) => {
        await call(page, 'mergeBranch', [r.cwd], 'topic');
        await dialog(page, 'Conflicts').waitFor();
        // 先关闭冲突对话框：通知里留有继续处理的入口。
        await page.keyboard.press('Escape');
        await note(page, 'topic Merged with Conflicts').waitFor();
        await shot(page, 'merge-conflict-notification');
        await act(page, 'topic Merged with Conflicts', 'Resolve…');
        await resolve(page, 'Theirs');
        await until(() => r.log(1)[0].startsWith("Merge branch 'topic'"));
        assert.equal(r.read('shared.txt'), shared('topic'));
        assert.equal(dirty(r), '');
      });
    });

    it('本地改动会被覆盖时智能合并并放回改动', async () => {
      const r = newRepo();
      r.git('checkout', '-q', '-b', 'topic');
      r.commit('Topic change', { 'shared.txt': 'TOP\ntwo\nthree\n' });
      r.git('checkout', '-q', 'main');
      r.write('shared.txt', 'one\ntwo\nLOCAL\n');
      await open(r, async (page) => {
        await call(page, 'mergeBranch', [r.cwd], 'topic');
        const d = dialog(page, /Problem|Merge|Local/);
        await d.waitFor();
        await shot(page, 'smart-merge');
        await d.getByRole('button', { name: /Smart Merge/ }).click();
        await note(page, 'Merged topic to main').waitFor();
        await until(() => r.read('shared.txt') === 'TOP\ntwo\nLOCAL\n');
        assert.equal(r.log(1)[0], 'Topic change');
        await act(page, 'Merged topic to main', 'Delete topic');
        await until(() => !r.git('branch').includes('topic'));
      });
    });

    it('多仓库：后面的仓库失败时回滚已合并的仓库', async () => {
      const group = `group-${process.pid}`;
      fs.mkdirSync(path.join(env.demo, group));
      const make = (n) => {
        const r = newRepo();
        r.git('checkout', '-q', '-b', 'topic');
        r.commit('Topic change', { 'shared.txt': 'TOP\n' });
        r.git('checkout', '-q', 'main');
        const cwd = path.join(env.demo, group, n);
        fs.renameSync(r.cwd, cwd);
        return { cwd: fs.realpathSync(cwd), git: (...a) => env.git(`${group}/${n}`, ...a) };
      };
      const a = make('a'), b = make('b');
      fs.writeFileSync(path.join(b.cwd, 'shared.txt'), 'LOCAL\n');
      await open({ name: group, cwd: path.join(fs.realpathSync(env.demo), group) }, async (page) => {
        await until(() => page.evaluate(async () => (await import('/src/state/project.ts')).useProject.getState().repos.length === 2));
        await call(page, 'mergeBranch', [a.cwd, b.cwd], 'topic');
        const d = dialog(page, /Problem|Merge|Local/);
        await d.getByRole('button', { name: /Don.t Merge|Cancel/ }).click();
        const back = dialog(page, 'Merge Was Not Completed');
        await back.waitFor();
        await shot(page, 'merge-rollback');
        await button(back, 'Rollback').click();
        await note(page, 'Rollback successful').waitFor();
      });
      assert.equal(a.git('log', '-1', '--format=%s'), 'Initial commit');
      assert.equal(fs.readFileSync(path.join(b.cwd, 'shared.txt'), 'utf8'), 'LOCAL\n');
    });
  });

  describe('变基', () => {
    it('对话框变基到 main，本地改动保留', async () => {
      const r = newRepo();
      r.git('checkout', '-q', '-b', 'topic');
      r.commit('Topic work', { 'topic.txt': 't\n' });
      r.git('checkout', '-q', 'main');
      r.commit('Main work', { 'main.txt': 'm\n' });
      r.git('checkout', '-q', 'topic');
      r.write('base.txt', 'local\n');
      await open(r, async (page) => {
        await action(page, 'git.rebase');
        const d = dialog(page, 'Rebase');
        await d.waitFor();
        await shot(page, 'rebase-dialog');
        await d.getByRole('combobox').first().fill('main');
        await d.getByText('Modify options').click();
        await shot(page, 'rebase-options');
        await page.keyboard.press('Escape');
        await button(d, 'Rebase').click();
        await note(page, 'Rebase successful').waitFor();
        await note(page, 'Rebased topic on main').waitFor();
      });
      assert.deepEqual(r.log(), ['Topic work', 'Main work', 'Initial commit']);
      assert.equal(r.read('base.txt'), 'local\n');
    });

    it('冲突：先暂缓，再从通知中止；重来后解决并完成', async () => {
      const r = conflicting();
      r.git('checkout', '-q', 'topic');
      const head = r.git('rev-parse', 'HEAD');
      await open(r, async (page) => {
        await call(page, 'rebaseOnto', r.cwd, 'main');
        await dialog(page, 'Conflicts').waitFor();
        await page.keyboard.press('Escape');
        const n = 'Rebase stopped due to conflicts';
        await note(page, n).waitFor();
        await shot(page, 'rebase-conflict-notification');
        await act(page, n, 'Abort');
        await button(dialog(page, 'Abort Rebase'), 'Abort').click();
        await note(page, 'Abort rebase succeeded').waitFor();
        assert.equal(r.git('rev-parse', 'HEAD'), head);
        assert.equal(r.git('branch', '--show-current'), 'topic');
        await call(page, 'rebaseOnto', r.cwd, 'main');
        // 变基时 Yours 是被重放的提交。
        await resolve(page, 'Yours');
        await button(dialog(page, 'Git Commit Message'), 'OK').click();
        await note(page, 'Rebase successful').waitFor();
      });
      assert.deepEqual(r.log(), ['Topic change', 'Main change', 'Initial commit']);
    });

    it('已推送到受保护分支时先确认，默认焦点在取消', async () => {
      const r = newRepo();
      const bare = `${r.cwd}.git`;
      r.git('checkout', '-q', '-b', 'next');
      r.commit('Next work', { 'next.txt': 'n\n' });
      r.git('checkout', '-q', 'main');
      r.commit('Published', { 'p.txt': 'p\n' });
      r.git('clone', '-q', '--bare', r.cwd, bare);
      r.git('remote', 'add', 'origin', bare);
      r.git('fetch', '-q', 'origin');
      const head = r.git('rev-parse', 'HEAD');
      await open(r, async (page) => {
        await call(page, 'rebaseOnto', r.cwd, 'next');
        const d = dialog(page, 'Rebasing Published Commit');
        await d.waitFor();
        await shot(page, 'published');
        await page.keyboard.press('Enter');
        await d.waitFor({ state: 'detached' });
        assert.equal(r.git('rev-parse', 'HEAD'), head);
        await call(page, 'rebaseOnto', r.cwd, 'next');
        await button(d, 'Rebase Anyway').click();
        await note(page, 'Rebase successful').waitFor();
      });
      assert.deepEqual(r.log(3), ['Published', 'Next work', 'Initial commit']);
    });
  });

  describe('交互式变基', () => {
    it('键盘：移动、fixup、内联改写、丢弃、重置；执行后可撤销', async () => {
      const r = five();
      const before = r.git('rev-parse', 'HEAD');
      await open(r, async (page) => {
        await call(page, 'interactiveRebaseFrom', r.cwd, r.git('rev-parse', 'HEAD~4'));
        const d = dialog(page, 'Rebasing Commits');
        await d.waitFor();
        const row = (t) => d.locator('.rewrite-row', { hasText: t });
        const order = async () => (await d.locator('.rewrite-row').evaluateAll((l) => l.map((e) => [e.offsetTop, e.querySelector('.rewrite-subject')?.textContent ?? '*']))).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
        assert.deepEqual(await order(), ['c1', 'c2', 'c3', 'c4', 'c5']);
        await shot(page, 'interactive');
        // c1 下移一位。
        await row('c1').click();
        await page.keyboard.press('Alt+ArrowDown');
        assert.deepEqual(await order(), ['c2', 'c1', 'c3', 'c4', 'c5']);
        await button(d, 'Reset').click();
        assert.deepEqual(await order(), ['c1', 'c2', 'c3', 'c4', 'c5']);
        await row('c1').click();
        await page.keyboard.press('Alt+ArrowDown');
        // c3 并入上一条。
        await row('c3').click();
        await page.keyboard.press('Alt+F');
        // c4 丢弃。
        await row('c4').click();
        await page.keyboard.press('Delete');
        await d.locator('.rewrite-subject-drop').waitFor();
        // c5 内联改写。
        await row('c5').click();
        await page.keyboard.press('F2');
        await d.locator('.rewrite-reword .cm-content').waitFor();
        await shot(page, 'interactive-reword');
        await page.keyboard.press(`${mod}+A`);
        await page.keyboard.type('c5 renamed');
        await page.keyboard.press(`${mod}+Enter`);
        await d.locator('.rewrite-subject-reword', { hasText: 'c5 renamed' }).waitFor();
        await shot(page, 'interactive-edited');
        await button(d, 'Start Rebasing').click();
        await note(page, 'Rebase successful').waitFor();
        assert.deepEqual(r.log(), ['c5 renamed', 'c1', 'c2', 'Initial commit']);
        assert.equal(fs.existsSync(path.join(r.cwd, 'f4.txt')), false);
        assert.equal(r.read('f3.txt'), '3\n');
        await act(page, 'Rebase successful', 'Undo');
        await until(() => r.git('rev-parse', 'HEAD') === before);
      });
      assert.equal(dirty(r), '');
    });

    it('拖动排序；停下编辑后从通知继续', async () => {
      const r = five();
      await open(r, async (page) => {
        await call(page, 'interactiveRebaseFrom', r.cwd, r.git('rev-parse', 'HEAD~4'));
        const d = dialog(page, 'Rebasing Commits');
        const row = (t) => d.locator('.rewrite-row', { hasText: t });
        await row('c5').waitFor();
        const from = await row('c5').boundingBox(), to = await row('c1').boundingBox();
        await page.mouse.move(from.x + 80, from.y + 8);
        await page.mouse.down();
        await page.mouse.move(to.x + 80, to.y + 30, { steps: 6 });
        await shot(page, 'interactive-drag');
        await page.mouse.move(to.x + 80, to.y + 1, { steps: 3 });
        await page.mouse.up();
        await row('c2').click();
        await page.keyboard.press('Alt+E');
        await button(d, 'Start Rebasing').click();
        await note(page, 'Rebase stopped for editing').waitFor();
        assert.deepEqual(r.log(3), ['c2', 'c1', 'c5']);
        await act(page, 'Rebase stopped for editing', 'Continue');
        await note(page, 'Rebase successful').waitFor();
      });
      assert.deepEqual(r.log(), ['c4', 'c3', 'c2', 'c1', 'c5', 'Initial commit']);
    });
  });

  describe('更多变基情形', () => {
    it('外部造成的变基：从本应用跳过；再次停下后中止', async () => {
      const r = conflicting();
      r.git('checkout', '-q', 'topic');
      r.commit('Topic more', { 'more.txt': 'm\n' });
      assert.throws(() => r.git('rebase', 'main'));
      await open(r, async (page) => {
        await until(() => page.evaluate(async () => (await import('/src/state/project.ts')).useProject.getState().repos[0].state === 'rebasing'));
        await call(page, 'skipOperation', r.cwd);
        await note(page, 'Rebase successful').waitFor();
        assert.deepEqual(r.log(), ['Topic more', 'Main change', 'Initial commit']);
        await call(page, 'continueRebase', r.cwd);
        await note(page, 'Cannot continue rebase').waitFor();
      });
    });

    it('中止变基后放回变基前保存的本地改动', async () => {
      const r = conflicting();
      r.git('checkout', '-q', 'topic');
      r.write('base.txt', 'local\n');
      await open(r, async (page) => {
        await call(page, 'rebaseOnto', r.cwd, 'main');
        await dialog(page, 'Conflicts').waitFor();
        assert.equal(r.read('base.txt'), 'base\n');
        await page.keyboard.press('Escape');
        await note(page, 'Rebase stopped due to conflicts').getByText('Local changes were shelved before rebase.').waitFor();
        await page.reload();
        await page.evaluate((list) => Promise.all(list.map((f) => import(f).catch(() => {}))), registers);
        await until(() => page.evaluate(async () => (await import('/src/state/project.ts')).useProject.getState().repos[0]?.state === 'rebasing'));
        await call(page, 'abortOperation', r.cwd);
        await button(dialog(page, 'Abort Rebase'), 'Abort').click();
        await note(page, 'Abort rebase succeeded').waitFor();
        await until(() => r.read('base.txt') === 'local\n');
      });
      assert.equal(r.log(1)[0], 'Topic change');
    });

    it('--onto：已填的值随语义移动，按新旧基底变基', async () => {
      const r = five();
      r.git('branch', 'base', 'HEAD~4');
      await open(r, async (page) => {
        await action(page, 'git.rebase');
        const d = dialog(page, 'Rebase');
        const first = d.getByRole('combobox').first();
        await first.fill('base');
        await d.getByText('Modify options').click();
        await page.locator('.lpopup-body').getByText('--onto', { exact: true }).last().click();
        assert.equal(await first.inputValue(), 'base');
        await d.getByLabel('old base (branch or hash)').fill('nope');
        await shot(page, 'rebase-onto');
        await button(d, 'Rebase').click();
        await d.getByLabel('old base (branch or hash)').and(page.locator('[aria-invalid=true]')).waitFor();
        await d.getByLabel('old base (branch or hash)').fill('HEAD~2');
        await button(d, 'Rebase').click();
        await note(page, 'Rebase successful').waitFor();
      });
      assert.deepEqual(r.log(), ['c5', 'c4', 'c1', 'Initial commit']);
    });

    it('没有要变基的提交时询问；不允许在合并途中变基', async () => {
      const r = five();
      r.git('branch', 'ahead');
      r.git('reset', '-q', '--hard', 'HEAD~2');
      await open(r, async (page) => {
        await action(page, 'git.rebase');
        const d = dialog(page, 'Rebase');
        await d.getByRole('combobox').first().fill('ahead');
        await d.getByText('Modify options').click();
        await page.locator('.lpopup-body').getByText('--interactive', { exact: true }).last().click();
        await button(d, 'Rebase').click();
        const noop = dialog(page, 'Git Rebase');
        await noop.getByText('the current branch is directly below the base branch').waitFor();
        await page.keyboard.press('Enter');
        await until(() => r.log(1)[0] === 'c5');
      });
      const m = conflicting();
      assert.throws(() => m.git('merge', 'topic'));
      await open(m, async (page) => {
        await call(page, 'rebaseOnto', m.cwd, 'topic');
        await note(page, 'Rebase not allowed').getByText('There is an unfinished merge process').waitFor();
        await call(page, 'abortOperation', m.cwd);
        await button(dialog(page, 'Abort Merge'), 'Abort').click();
        await note(page, 'Merge abort succeeded').waitFor();
      });
      assert.equal(dirty(m), '');
    });

    it('交互式：查看 Git 命令、撤销重做、放弃改写、取消确认；压缩合并消息', async () => {
      const r = five();
      await open(r, async (page) => {
        await call(page, 'interactiveRebaseFrom', r.cwd, r.git('rev-parse', 'HEAD~4'));
        const d = dialog(page, 'Rebasing Commits');
        const row = (t) => d.locator('.rewrite-row', { hasText: t });
        await row('c5').click();
        await page.keyboard.press('Alt+D');
        const dropped = d.locator('.rewrite-subject-drop');
        await dropped.waitFor();
        await page.keyboard.press(`${mod}+Z`);
        await dropped.waitFor({ state: 'detached' });
        await page.keyboard.press(`${mod}+Shift+Z`);
        await dropped.waitFor();
        await row('c4').click();
        await page.keyboard.press('Alt+S');
        const editor = d.locator('.rewrite-reword .cm-content');
        await editor.filter({ hasText: 'c3' }).filter({ hasText: 'c4' }).waitFor();
        await page.keyboard.press(`${mod}+Enter`);
        await editor.waitFor({ state: 'detached' });
        await row('c1').dblclick();
        await editor.waitFor();
        await page.keyboard.type('x');
        await page.keyboard.press('Escape');
        const lose = dialog(page, 'Cancel Reword');
        await lose.waitFor();
        await button(lose, 'Cancel Reword').click();
        await editor.waitFor({ state: 'detached' });
        await row('c2').click({ button: 'right' });
        await shot(page, 'interactive-menu');
        await page.getByText('View Git Commands').click();
        const cmds = dialog(page, 'Git Commands');
        await cmds.waitFor();
        await shot(page, 'git-commands');
        const text = await cmds.innerText();
        assert.match(text, /pick[\s\S]*pick[\s\S]*reword[\s\S]*fixup[\s\S]*drop/);
        await button(cmds, 'OK').click();
        await button(d, 'Cancel').click();
        const quit = dialog(page, 'Cancel Rebase');
        await button(quit, 'Continue Rebasing').click();
        await button(d, 'Start Rebasing').click();
        await note(page, 'Rebase successful').waitFor();
      });
      assert.deepEqual(r.log(), ['c3', 'c2', 'c1', 'Initial commit']);
      assert.match(r.git('log', '-1', '--format=%B'), /c3\s+c4/);
    });

    it('Fixup：填好消息，提交后从通知以 autosquash 变基', async () => {
      const r = five();
      r.write('f2.txt', '2 fixed\n');
      await open(r, async (page) => {
        await until(() => page.evaluate(async () => (await import('/src/state/changes.ts')).useChanges.getState().snapshot?.changelists.some((l) => l.changes.length)));
        await call(page, 'fixup', await commitOf(r, 'HEAD~3'));
        const region = page.getByRole('region', { name: 'Commit' });
        await region.locator('.cm-content', { hasText: 'fixup! c2' }).waitFor();
        if (!(await page.evaluate(async () => (await import('/src/features/commit/inclusion.ts')).includedItems().length))) await region.locator('.vl-row .check, .vl-row [role=checkbox]').first().click();
        await button(region, 'Commit').click();
        await act(page, 'Rebase to apply the commit', 'Rebase…');
        const d = dialog(page, 'Rebasing Commits');
        await d.locator('.rewrite-row', { hasText: 'fixup! c2' }).waitFor();
        await shot(page, 'autosquash');
        await button(d, 'Start Rebasing').click();
        await note(page, 'Rebase successful').waitFor();
      });
      assert.deepEqual(r.log(), ['c5', 'c4', 'c3', 'c2', 'c1', 'Initial commit']);
      assert.equal(r.git('show', 'HEAD~3:f2.txt'), '2 fixed');
    });
  });
});
