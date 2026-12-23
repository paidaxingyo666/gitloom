// 暂存区模式：切换、行内与菜单操作、贮藏、冲突、空仓库。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { button, check, commitButton, conflicted, dialog, env, menuItem, message, open, page, repo, req, row, settings, shot, snapshot, state, toast, type, until } from './commit-lib.mjs';

const staged = (r) => r.git('--no-optional-locks', 'diff', '--cached', '--name-only');
const group = (name) => page.locator('.cmt-tree').getByRole('treeitem').filter({ hasText: new RegExp(`^\\s*${name}`) }).first();

test('C38 切到暂存区再切回，变更列表恢复', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  await open(r.cwd);
  const q = await req();
  const { id } = await env.rpc('changes.createList', { ...q, name: 'Keep me', comment: 'msg', active: false });
  await env.rpc('changes.move', { ...q, items: [{ root: r.cwd, path: 'a.txt' }], to: id });
  await row('Keep me').waitFor();
  const mode = async (name) => {
    await button('Show Options Menu').first().click();
    await menuItem('Configure Local Changes').hover();
    await page.getByRole('menuitemcheckbox', { name }).or(page.getByRole('menuitemradio', { name })).or(page.getByRole('menuitem', { name })).first().click();
  };
  await mode('Staging Area');
  await group('Unstaged').waitFor();
  assert.equal(await page.locator('.cmt-tree').getByText('Keep me').count(), 0);
  await mode('Changelists');
  await row('Keep me').waitFor();
  assert.equal((await snapshot()).changelists.find((l) => l.name === 'Keep me').changes.length, 1);
});

test('C39 行内按钮、回滚、仅暂存路径、贮藏；重命名成对处理', async () => {
  await settings({ git: { stagingAreaEnabled: true } });
  const r = repo({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'old.txt': 'one\ntwo\nthree\nfour\n' });
  r.write('a.txt', 'a2\n');
  r.write('b.txt', 'b2\n');
  r.write('new.txt', 'n\n');
  r.git('mv', 'old.txt', 'renamed.txt');
  await open(r.cwd);
  await row('a.txt').hover();
  await row('a.txt').getByRole('button', { name: 'Stage' }).click();
  await until(() => staged(r).includes('a.txt'));
  await until(async () => (await group('Staged').innerText()).includes('2 files'));
  await row('renamed.txt').hover();
  await row('renamed.txt').getByRole('button', { name: 'Unstage' }).click();
  await until(() => staged(r) === 'a.txt', '重命名两侧一起取消暂存');
  await row('b.txt').click();
  await page.keyboard.press('Control+Alt+z');
  const d = page.getByRole('dialog').or(page.getByRole('alertdialog')).first();
  await button('Rollback', d).click();
  await until(() => r.read('b.txt') === 'b\n', '回滚未暂存');
  await row('b.txt').waitFor({ state: 'detached' });
  await row('a.txt').click({ button: 'right' });
  await menuItem('Stash Files').click();
  await until(() => r.git('stash', 'list') !== '', '已贮藏');
  await until(() => r.read('a.txt') === 'a\n');
  await row('a.txt').waitFor({ state: 'detached' });
  await row('new.txt').click({ button: 'right' });
  await shot('stage-menu');
  await menuItem('Stage Without Content').click();
  await until(() => r.git('--no-optional-locks', 'status', '--porcelain', 'new.txt').trim() === 'A new.txt', 'add -N');
});

test('C40 在差异中暂存单个块', async () => {
  await settings({ git: { stagingAreaEnabled: true } });
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const r = repo({ 'm.txt': `${lines.join('\n')}\n` });
  const next = [...lines];
  next[1] = 'CHANGED 2';
  next[25] = 'CHANGED 26';
  r.write('m.txt', `${next.join('\n')}\n`);
  await open(r.cwd);
  await row('m.txt').dblclick();
  await page.locator('.diff-file .cm-content').first().waitFor();
  await shot('stage-diff');
  await page.locator('.diff-file').getByRole('button', { name: /Stage|Append|Accept|>>/ }).first().click({ timeout: 3000 });
  await until(() => /CHANGED 2\b/.test(r.git('--no-optional-locks', 'diff', '--cached')) && !/CHANGED 26/.test(r.git('--no-optional-locks', 'diff', '--cached')), '只暂存一个块');
});

test('暂存区模式的冲突：说明文字、阻止提交、接受一侧后提交', async () => {
  await settings({ git: { stagingAreaEnabled: true } });
  const r = conflicted();
  await open(r.cwd);
  await row('x.txt').getByText('both modified').waitFor();
  await type('merge it');
  await commitButton().click();
  await page.getByText('Resolve conflicts in order to commit').waitFor();
  await row('x.txt').click();
  await page.keyboard.press('Control+d');
  await until(async () => (await page.locator('.diff-file .cm-content').count()) === 3, '冲突差异三栏');
  await row('x.txt').click({ button: 'right' });
  await menuItem('Accept Yours').click();
  await row('Unmerged').waitFor({ state: 'detached' });
  await commitButton('Commit').click();
  await until(() => r.git('log', '-1', '--format=%P').split(' ').length === 2);
});

test('空仓库的暂存、取消暂存与首次提交', async () => {
  await settings({ git: { stagingAreaEnabled: true } });
  const r = repo({ 'x.txt': 'x\n' });
  r.git('update-ref', '-d', 'HEAD');
  await open(r.cwd);
  await until(async () => (await group('Staged').innerText()).includes('1 file'));
  await row('x.txt').click();
  await page.keyboard.press('Control+Alt+z');
  await until(() => r.git('ls-files') === '', '取消暂存');
  await until(async () => (await group('Unstaged').innerText()).includes('1 file'));
  await row('x.txt').click();
  await page.keyboard.press('Control+Alt+a');
  await until(() => r.git('ls-files') === 'x.txt');
  await type('initial');
  await commitButton('Commit').click();
  await until(() => r.git('log', '--format=%s') === 'initial');
  await page.getByText('Nothing to commit, working tree is clean').waitFor();
});

test('暂存区模式把已暂存内容并入较早的提交，未暂存的留在工作树', async () => {
  await settings({ git: { stagingAreaEnabled: true } });
  const r = repo();
  r.write('w.txt', 'w\n');
  r.commit('Add widget');
  r.write('z.txt', 'z\n');
  r.commit('Later');
  r.write('w.txt', 'w fixed\n');
  r.git('add', 'w.txt');
  r.write('b.txt', 'b2\n');
  await open(r.cwd);
  await page.getByText('Amend', { exact: true }).click();
  await page.locator('.cmt-amend-link button').click();
  await page.getByRole('option', { name: 'Add widget', exact: true }).click();
  await until(async () => (await message()) === 'Add widget');
  await commitButton('Amend Commit').click();
  await until(() => r.git('show', 'HEAD~1:w.txt') === 'w fixed', '已并入');
  assert.equal(r.git('log', '--format=%s'), 'Later\nAdd widget\nbase');
  assert.equal(r.read('b.txt'), 'b2\n');
  assert.equal(r.git('--no-optional-locks', 'status', '--porcelain'), ' M b.txt');
});
