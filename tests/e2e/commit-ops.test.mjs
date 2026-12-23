// 提交前检查、冲突与合并、回滚、多仓库与暂存区。运行方式见 commit.test.mjs。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { SHOTS, button, check, commitButton, conflicted, dialog, drag, editor, freshDir, menuItem, message, open, page, repo, row, settings, state, toast, type, until } from './commit-lib.mjs';

test('C29 游离 HEAD 检查失败后可仍然提交', async () => {
  const r = repo();
  r.git('checkout', '-q', '--detach');
  r.write('a.txt', 'a2\n');
  r.write('b.txt', 'b2\n');
  r.write('new.txt', 'n\n');
  await open(r.cwd);
  await check('a.txt');
  await check('Unversioned Files');
  await type('detached');
  await commitButton().click();
  await page.getByText('The repository is in the detached HEAD state').waitFor();
  // 加入未跟踪文件、保存草稿引起的刷新不能清掉检查结果。
  await page.waitForTimeout(1900);
  await commitButton('Commit Anyway').waitFor();
  await check('b.txt');
  await commitButton('Commit').waitFor();
  await commitButton('Commit').click();
  await commitButton('Commit Anyway').click();
  await until(() => r.git('log', '-1', '--format=%s') === 'detached');
  assert.deepEqual(r.names(), ['a.txt', 'b.txt', 'new.txt']);
});

test('C31 缺少身份时弹框写入配置后继续提交', async () => {
  const r = repo();
  r.git('config', 'user.name', '');
  r.git('config', 'user.email', '');
  r.write('a.txt', 'a2\n');
  await open(r.cwd);
  await check('a.txt');
  await type('identity');
  await commitButton().click();
  const d = dialog('Git User Name Is Not Defined');
  await d.getByRole('textbox').first().fill('Zed');
  await d.getByRole('textbox').nth(1).fill('zed@example.com');
  assert.equal(await d.getByRole('checkbox').isChecked(), false);
  await button('Set and Commit', d).click();
  await until(() => r.git('log', '-1', '--format=%an %s') === 'Zed identity');
  assert.equal(r.git('config', '--local', 'user.email'), 'zed@example.com');
});

test('C33 冲突阻止提交；接受一侧后合并提交有两个父提交', async () => {
  const r = conflicted();
  await open(r.cwd);
  await row('Merge Conflicts').waitFor();
  assert.equal(await row('x.txt').locator('.tr-check').count(), 0);
  await until(async () => (await message()).startsWith("Merge branch 'feature'"), '填入 MERGE_MSG');
  await check('Changes');
  await commitButton().click();
  await dialog('Unresolved Conflicts').waitFor();
  await page.keyboard.press('Enter');
  await row('x.txt').click({ button: 'right' });
  await menuItem('Accept Theirs').click();
  await row('Merge Conflicts').waitFor({ state: 'detached' });
  await page.locator('.cmt-tree').getByText('Resolved Conflicts').waitFor();
  await until(async () => (await state('Changes')) !== 'false');
  await page.waitForTimeout(200);
  if ((await state('Changes')) === 'mixed') await check('Changes');
  await commitButton().click();
  await until(() => r.git('log', '-1', '--format=%P').split(' ').length === 2, '合并提交');
  assert.equal(r.git('show', 'HEAD:x.txt'), 'theirs');
  assert.equal(r.git('show', 'HEAD:y.txt'), 'y theirs');
});

test('C20 中止合并后恢复之前的消息', async () => {
  const r = conflicted();
  r.git('merge', '--abort');
  await open(r.cwd);
  await type('my draft');
  await page.waitForTimeout(1700);
  assert.throws(() => r.git('merge', 'feature'));
  await until(async () => (await message()).startsWith("Merge branch 'feature'"));
  r.git('merge', '--abort');
  await until(async () => (await message()) === 'my draft');
});

test('C06 未跟踪文件过多时只显示计数与 browse', async () => {
  const r = repo();
  for (let i = 0; i < 1001; i++) r.write(`many/f${i}.txt`, '');
  await open(r.cwd);
  await row('Unversioned Files').getByText('browse').click();
  await dialog('Unversioned Files').getByText('f0.txt').first().waitFor();
});

test('C30 提交 CRLF 时警告，按原样提交', async () => {
  const r = repo();
  r.write('crlf.txt', 'a\r\nb\r\n');
  r.git('add', 'crlf.txt');
  await open(r.cwd);
  await check('crlf.txt');
  await type('crlf');
  await commitButton().click();
  const d = dialog('Line Separators Warning');
  await d.waitFor();
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'crlf.png') });
  await button('Commit As Is', d).click();
  await until(() => r.git('log', '-1', '--format=%s') === 'crlf');
});

test('C34 还原已解决的冲突', async () => {
  const r = conflicted();
  r.write('x.txt', 'mixed\n');
  r.git('add', 'x.txt');
  await open(r.cwd);
  const resolved = page.locator('.cmt-tree').getByRole('treeitem').filter({ hasText: 'x.txt' }).first();
  await resolved.click({ button: 'right' });
  await menuItem('Revert Resolved').click();
  await button('Yes', dialog('Revert Resolved Files')).click();
  await row('Merge Conflicts').waitFor();
  assert.match(r.read('x.txt'), /<<<<<<</);
});

test('C35 回滚所选文件，新增文件按选项删除', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  r.write('b.txt', 'b2\n');
  r.write('added.txt', 'x\n');
  r.git('add', 'added.txt');
  await open(r.cwd);
  await row('a.txt').click();
  await row('added.txt').click({ modifiers: ['Shift'] });
  await page.keyboard.press('Control+Alt+z');
  const d = dialog('Rollback Changes');
  await d.getByText('Delete local copies of added files').click();
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'rollback.png') });
  await button('Rollback', d).click();
  await until(() => r.read('a.txt') === 'a\n' && !r.exists('added.txt'));
  assert.equal(r.read('b.txt'), 'b2\n');
  await toast('Rolled back 2 files');
  await button('Undo').click();
  await until(() => r.read('a.txt') === 'a2\n' && r.exists('added.txt'), '撤销回滚');
});

test('回滚重命名时不覆盖旧路径上的新文件，并说明原因', async () => {
  const r = repo({ 'a.txt': '1\n2\n3\n', 'b.txt': 'b\n' });
  r.git('mv', 'a.txt', 'core.txt');
  r.write('a.txt', 'mine\n');
  await open(r.cwd);
  await row('core.txt').click();
  await page.keyboard.press('Control+Alt+z');
  await button('Rollback', dialog('Rollback Changes')).click();
  await toast('Would overwrite a.txt');
  assert.equal(r.read('a.txt'), 'mine\n');
  assert.ok(r.exists('core.txt'));
});

test('变更列表数据读不出来时给出提示，可重试', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  await open(r.cwd);
  await row('a.txt').waitFor();
  let broken = true;
  await page.route('**/rpc', async (route) => {
    const { cmd } = route.request().postDataJSON() ?? {};
    if (broken && /^changes\.(get|refresh)$/.test(cmd)) await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, json: { err: { code: 'changelistsUnreadable', message: 'x', details: { path: '/data/changelists.json' } } } });
    else await route.continue();
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await toast('/data/changelists.json');
  broken = false;
  r.write('b.txt', 'b2\n');
  await button('Retry').first().click();
  await row('b.txt').waitFor();
});

test('C42 未跟踪文件加入 .gitignore 后移到忽略节点', async () => {
  await settings({ changes: { showIgnored: true, groupByDirectory: false } });
  const r = repo({ 'a.txt': 'a\n', '.gitignore': '*.log' });
  r.write('tmp/out.bin', 'x');
  await open(r.cwd);
  await row('Unversioned Files').click();
  await page.keyboard.press('ArrowRight');
  await row('out.bin').click({ button: 'right' });
  await menuItem('Add to .gitignore').hover();
  await page.getByRole('menuitem', { name: '.gitignore', exact: true }).click();
  await until(() => r.read('.gitignore').trimEnd() === '*.log\n/tmp/out.bin');
  await row('Ignored Files').waitFor();
});

test('C28 提交并推送：成功后打开推送', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  await open(r.cwd);
  // 这里只核对交接参数，推送流程有自己的用例。
  await page.evaluate(async () => {
    const { provide } = await import('/src/services.ts');
    provide({ openPush: (o) => void (window.pushed = o) });
  });
  await check('a.txt');
  await type('push me');
  await page.keyboard.press('Control+Alt+k');
  await page.waitForFunction(() => window.pushed);
  assert.equal(r.git('log', '-1', '--format=%s'), 'push me');
  assert.deepEqual(await page.evaluate(() => window.pushed), { roots: [r.cwd], afterCommit: true });
});

test('C46 多仓库一次提交，失败的仓库不影响其他', async () => {
  const base = freshDir('-multi');
  const one = repo({ 'one.txt': '1\n' }, path.join(base, 'one'));
  const two = repo({ 'two.txt': '2\n' }, path.join(base, 'two'));
  one.write('one.txt', '1!\n');
  two.write('two.txt', '2!\n');
  two.write('.git/hooks/pre-commit', '#!/bin/sh\necho no >&2\nexit 1\n');
  fs.chmodSync(path.join(two.cwd, '.git/hooks/pre-commit'), 0o755);
  await open(base);
  await page.locator('.cmt-tree').getByText('main').first().waitFor();
  await page.keyboard.press('Control+k');
  await until(async () => (await state('Changes')) === 'true');
  await type('both');
  await commitButton().click();
  await toast('Commit failed with 1 error');
  await toast(/two: no/);
  assert.equal(one.git('log', '-1', '--format=%s'), 'both');
  assert.equal(two.git('log', '-1', '--format=%s'), 'base');
  await until(async () => (await row('two.txt').count()) === 1 && (await row('one.txt').count()) === 0);
  assert.equal(await state('two.txt'), 'true');
});

test('C41 暂存区模式：暂存、取消暂存、提交、全部提交', async () => {
  await settings({ git: { stagingAreaEnabled: true } });
  const r = repo();
  r.write('a.txt', 'a2\n');
  r.git('add', 'a.txt');
  r.write('a.txt', 'a3\n');
  r.write('b.txt', 'b2\n');
  r.write('new.txt', 'n\n');
  await open(r.cwd);
  await until(async () => (await page.locator('.cmt-tree').getByRole('treeitem').filter({ hasText: 'a.txt' }).count()) === 2, 'MM 文件出现两次');
  await row('b.txt').click();
  await page.keyboard.press('Control+Alt+a');
  await until(() => r.git('diff', '--cached', '--name-only') === 'a.txt\nb.txt', '快捷键暂存');
  await until(async () => (await row('Unstaged').innerText()).includes('2 files'));
  await drag(row('b.txt'), row('Unstaged'));
  await until(() => r.git('diff', '--cached', '--name-only') === 'a.txt', '拖放取消暂存');
  await commitButton('Commit').waitFor();
  await type('staged only');
  await commitButton('Commit').click();
  await until(() => r.git('log', '-1', '--format=%s') === 'staged only');
  assert.equal(r.git('show', 'HEAD:a.txt'), 'a2');
  await commitButton('Commit All').waitFor();
  await type('all tracked');
  await commitButton('Commit All').click();
  await until(() => r.git('log', '-1', '--format=%s') === 'all tracked');
  assert.deepEqual(r.names(), ['a.txt', 'b.txt']);
  // HEAD 前进后暂存区稍晚才同步。
  await until(() => r.git('--no-optional-locks', 'status', '--porcelain') === '?? new.txt', '暂存区同步');
});

test('C21 键入 fixu 出现最近提交', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  r.commit('Add widget');
  await open(r.cwd);
  await editor().click();
  await page.keyboard.type('fixu');
  await page.locator('.cmt-complete').getByText('fixup! Add widget').waitFor();
  await page.keyboard.press('Enter');
  assert.equal(await message(), 'fixup! Add widget');
});
