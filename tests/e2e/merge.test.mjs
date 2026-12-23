// 三方合并窗口与冲突对话框：逐项核对 git 结果。
// 运行：GITLOOM_VITE=http://127.0.0.1:1430 node --test tests/e2e/merge.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { BASE, HOST, L, MOD, OURS, THEIRS, button, call, close, conflicted, dialog, icon, merge, open, result, shot, simple, status, text } from './merge-lib.mjs';

test('冲突列表 → 合并 → 应用：标题、状态机、撤销与索引', async () => {
  const r = simple('merge');
  const page = await open(r);
  await call(page, 'resolveConflicts');
  const list = dialog(page, 'Conflicts');
  await list.getByText('Merging branch feature into branch main').waitFor();
  await list.getByText('Yours (main)').waitFor();
  await list.getByText('Theirs (feature)').waitFor();
  await shot(page, 'conflicts-dark');
  await button(list, 'Merge…').click();
  const win = dialog(page, 'Merge Revisions for a.txt');
  await status(page, '2 changes. 1 conflict.');
  await win.getByText('Changes from main').waitFor();
  await win.getByText('Changes from feature').waitFor();
  assert.equal(await text(page), BASE);
  await shot(page, 'merge-dark');

  await button(win, 'All').click();
  await status(page, 'No changes. 1 conflict.');
  assert.equal(await text(page), L('one', 'two LEFT', 'three', 'x', 'five', 'six', 'seven', 'eight RIGHT', 'nine'));
  // 先右后左：替换，再追加。
  await icon(page, 'right', 'accept').click();
  assert.match(await text(page), /three\ny\nfive/);
  await shot(page, 'merge-append-dark');
  await icon(page, 'left', 'accept').click();
  assert.match(await text(page), /three\ny\nz\nfive/);
  await page.getByText('All changes have been processed').waitFor();
  await shot(page, 'merge-done-dark');

  // 撤销恢复文本与标记。
  await page.getByTestId('merge-base').locator('.cm-content').click();
  await page.keyboard.press(`${MOD}+z`);
  await status(page, 'No changes. 1 conflict.');
  assert.match(await text(page), /three\ny\nfive/);
  await page.keyboard.press(`${MOD}+z`);
  await page.keyboard.press(`${MOD}+z`);
  await status(page, '2 changes. 1 conflict.');
  assert.equal(await text(page), BASE);
  for (let i = 0; i < 3; i++) await page.keyboard.press(`${MOD}+Shift+z`);
  await page.getByText('All changes have been processed').waitFor();

  await page.getByText('Save changes and finish merging').click();
  assert.equal(await result(page), true);
  assert.equal(r.unmerged(), '');
  assert.equal(r.read('a.txt'), L('one', 'two LEFT', 'three', 'y', 'z', 'five', 'six', 'seven', 'eight RIGHT', 'nine'));
  assert.equal(r.git('show', ':a.txt') + '\n', r.read('a.txt'));
  assert.equal(await page.getByRole('dialog').count(), 0);
  await close(page);
});

test('Ctrl+单击一次解决；忽略；右键与快捷键作用于光标处', async () => {
  const r = simple('ctrl');
  const page = await merge(r);
  await icon(page, 'right', 'accept', 0).click({ modifiers: ['Control'] });
  await status(page, '2 changes. No conflicts.');
  assert.match(await text(page), /three\ny\nfive/);
  await icon(page, 'left', 'ignore', 0).click();
  await status(page, '1 change. No conflicts.');
  // F7 跳到剩下的一处，快捷键接受右侧。
  await page.getByTestId('merge-base').locator('.cm-line').first().click();
  await page.keyboard.press('F7');
  await page.keyboard.press(HOST === 'macos' ? 'Control+Meta+ArrowLeft' : 'Control+Alt+a');
  await status(page, 'No changes. No conflicts.');
  assert.match(await text(page), /eight RIGHT/);
  await page.keyboard.press(`${MOD}+z`);
  await status(page, '1 change. No conflicts.');
  await page.getByTestId('merge-base').getByText('eight').click({ button: 'right' });
  await shot(page, 'merge-menu-dark');
  await page.getByRole('menuitem', { name: 'Ignore' }).click();
  await status(page, 'No changes. No conflicts.');
  await page.keyboard.press(`${MOD}+Enter`);
  assert.equal(await result(page), true);
  assert.equal(r.read('a.txt'), BASE.replace('x', 'y'));
  await close(page);
});

test('仅应用左侧或右侧；手改过的块不再参与', async () => {
  const r = simple('sides');
  const page = await merge(r, { platform: 'windows' });
  await page.getByTestId('merge-base').getByText('eight').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' mine');
  await page.waitForFunction(() => document.querySelector('[data-testid=merge-status]'));
  await page.waitForTimeout(250);
  assert.equal(await button(page, 'Right').getAttribute('aria-disabled'), 'true');
  await button(page, 'All').click();
  await status(page, '1 change. 1 conflict.');
  const t = await text(page);
  assert.match(t, /two LEFT/);
  assert.match(t, /eight mine/);
  // Windows 键位：光标移到第一处，接受左侧。
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Shift+F7');
  await page.keyboard.press('Shift+F7');
  await page.keyboard.press('Control+Alt+r');
  await status(page, '1 change. 1 conflict.');
  assert.match(await text(page), /two LEFT/);
  await close(page);
});

test('魔棒解决同一行上互不重叠的改动', async () => {
  const r = conflicted('magic', { 'a.txt': L('q', 'aaa bbb ccc', 'q') }, { 'a.txt': L('q', 'LLL bbb ccc', 'q') }, { 'a.txt': L('q', 'aaa bbb RRR', 'q') });
  const page = await merge(r);
  await status(page, 'No changes. 1 conflict.');
  await icon(page, 'base', 'magic').waitFor();
  await shot(page, 'merge-magic-dark');
  await button(page, 'Resolve Simple Conflicts').click();
  await status(page, 'No changes. No conflicts.');
  assert.equal(await text(page), L('q', 'LLL bbb RRR', 'q'));
  await page.keyboard.press(`${MOD}+z`);
  await status(page, 'No changes. 1 conflict.');
  await icon(page, 'base', 'magic').click();
  await status(page, 'No changes. No conflicts.');
  await close(page);
});

test('确认框：未处理完应用、放弃改动、取消不动索引', async () => {
  const r = simple('confirm');
  const before = r.git('ls-files', '-u');
  const file = r.read('a.txt');
  const page = await merge(r);
  await button(page, 'Apply').click();
  await page.getByText('There are 2 changes and one conflict left unprocessed.').waitFor();
  await shot(page, 'confirm-dark');
  await button(page, 'Continue Merge').click();
  await button(page, 'All').click();
  await status(page, 'No changes. 1 conflict.');
  await button(page, 'Accept Left').click();
  await page.getByText('Discard changes and accept left anyway?').waitFor();
  await button(page, 'Continue Merge').click();
  // 改忽略策略需要重新开始。
  await page.getByLabel('Ignore policy').click();
  await page.getByRole('option', { name: 'Trim whitespaces' }).click();
  await button(page, 'Continue Merge').click();
  await status(page, 'No changes. 1 conflict.');
  assert.match(await page.getByLabel('Ignore policy').textContent(), /Do not ignore/);
  await page.keyboard.press('Escape');
  await button(page, 'Discard Changes and Cancel Merge').click();
  assert.equal(await result(page), false);
  assert.equal(r.git('ls-files', '-u'), before);
  assert.equal(r.read('a.txt'), file);
  await close(page);
});

test('整体接受：多选、删改冲突、二进制与分组，全部解决后自动关闭', async () => {
  const bin = (n) => Buffer.from([0, 1, 2, n]);
  const r = conflicted(
    'accept',
    { 'src/a.txt': 'a\n', 'src/deep/b.txt': 'b\n', 'del.txt': 'd\n', 'pic.bin': bin(0) },
    { 'src/a.txt': 'a1\n', 'src/deep/b.txt': 'b1\n', 'del.txt': null, 'pic.bin': bin(1) },
    { 'src/a.txt': 'a2\n', 'src/deep/b.txt': 'b2\n', 'del.txt': 'd2\n', 'pic.bin': bin(2) },
  );
  const page = await open(r);
  await call(page, 'resolveConflicts');
  const list = dialog(page, 'Conflicts');
  const row = (n) => list.locator('.vl-row').filter({ hasText: n });
  await row('del.txt').getByText('Deleted').waitFor();
  await list.getByText('Group files by directory').click();
  await row('deep').waitFor();
  await shot(page, 'conflicts-grouped-dark');
  await row('del.txt').click();
  await button(list, 'Accept Yours').click();
  await row('del.txt').waitFor({ state: 'detached' });
  assert.equal(fs.existsSync(path.join(r.cwd, 'del.txt')), false);
  // 二进制只能整体取舍。
  await row('pic.bin').dblclick();
  const win = dialog(page, 'Merge Revisions for pic.bin');
  await win.waitFor();
  assert.equal(await button(win, 'Apply').count(), 0);
  await shot(page, 'binary-dark');
  await button(win, 'Accept Right').click();
  await row('pic.bin').waitFor({ state: 'detached' });
  assert.deepEqual([...fs.readFileSync(path.join(r.cwd, 'pic.bin'))], [0, 1, 2, 2]);
  // 选中目录即选中其下全部文件。
  await list.locator('.vl-row').filter({ hasText: /^src/ }).first().click();
  await button(list, 'Accept Theirs').click();
  assert.equal(await result(page), true);
  assert.equal(r.unmerged(), '');
  assert.equal(r.read('src/a.txt') + r.read('src/deep/b.txt'), 'a2\nb2\n');
  await close(page);
});

test('变基：左栏为被变基的提交，接受左侧得到它', async () => {
  const r = simple('rebase', (x) => {
    x.git('checkout', '-q', 'feature');
    x.tryGit('rebase', 'main');
  });
  const page = await open(r);
  await call(page, 'resolveConflicts');
  const list = dialog(page, 'Conflicts');
  await list.getByText(/Rebasing branch feature onto branch main, revision [0-9a-f]{8}\. Current commit [0-9a-f]{8} made by 李雷:/).waitFor();
  await list.getByText('line three…').or(list.getByText('line two…')).first().waitFor();
  await list.getByText('Yours (feature)').waitFor();
  await list.getByText('Theirs (main)').waitFor();
  await shot(page, 'conflicts-rebase-dark');
  await button(list, 'Merge…').click();
  await page.getByText(/Rebasing [0-9a-f]{8} from feature/).waitFor();
  await page.getByText('Already rebased commits and commits from main').waitFor();
  await status(page, '2 changes. 1 conflict.');
  assert.equal(await text(page, 'left'), THEIRS);
  assert.equal(await text(page, 'right'), OURS);
  await button(page, 'Accept Left').click();
  assert.equal(await result(page), true);
  assert.equal(r.read('a.txt'), THEIRS);
  await close(page);
});

test('挑选提交的标题；显示详情', async () => {
  const r = simple('pick', (x) => x.tryGit('cherry-pick', 'feature'));
  const page = await open(r);
  await call(page, 'resolveConflicts');
  await page.getByText(/Conflicts during cherry-picking commit [0-9a-f]{8} made by 李雷/).waitFor();
  await button(page, 'Merge…').click();
  await page.getByText('Local Changes').waitFor();
  await page.getByText(/Changes from cherry-pick [0-9a-f]{8}/).waitFor();
  await page.getByText('Show Details').last().click();
  const details = dialog(page, /Commits in/);
  await details.getByText('Feature change').first().waitFor();
  await details.getByText('a.txt').waitFor();
  await close(page);
});

test('显示详情：范围内的提交，按冲突文件筛选', async () => {
  const r = simple('details', (x) => {
    x.write('other.txt', 'o\n');
    x.commit('Unrelated commit');
    x.tryGit('merge', 'feature');
  });
  const page = await merge(r);
  await page.getByText('Show Details').first().click();
  const details = dialog(page, 'Commits in main');
  await details.getByText('Main change').first().waitFor();
  assert.equal(await details.getByText('Unrelated commit').count(), 0);
  await shot(page, 'details-dark');
  await details.getByText('Filter by conflicted file').click();
  await details.getByText('Unrelated commit').first().waitFor();
  await page.keyboard.press('Escape');
  await details.waitFor({ state: 'detached' });
  await close(page);
});
