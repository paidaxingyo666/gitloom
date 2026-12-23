// 提交窗口的端到端用例：真实后端 + 真实仓库，逐项核对 git 结果。其余用例见 commit-*.test.mjs。
// 运行：GITLOOM_VITE=http://127.0.0.1:1430 node --test tests/e2e/commit.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { button, check, commitButton, dialog, drag, env, menuItem, message, open, page, repo, req, row, state, toast, type, until } from './commit-lib.mjs';

test('C08 提交只含勾选文件，终端已暂存的无关文件不受影响', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  r.write('b.txt', 'b2\n');
  r.write('new.txt', 'n\n');
  r.git('add', 'b.txt');
  await open(r.cwd);
  assert.equal(await state('a.txt'), 'false');
  await check('a.txt');
  await check('Unversioned Files');
  await type('First\n\nbody');
  await page.keyboard.press('Control+Enter');
  await until(() => r.git('log', '-1', '--format=%B').startsWith('First\n\nbody'), '提交完成');
  // HEAD 先移动，随后才写回索引；以通知为准。
  await toast('2 files committed');
  assert.deepEqual(r.names(), ['a.txt', 'new.txt']);
  assert.equal(r.git('diff', '--cached', '--name-only'), 'b.txt');
  assert.equal(await message(), 'First\n\nbody');
});

test('C17 空消息与未勾选时显示红字，按钮不置灰', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  await open(r.cwd);
  await commitButton().click();
  await page.getByText('Select files to commit and specify commit message').waitFor();
  await check('a.txt');
  await page.getByText('Select files to commit and specify commit message').waitFor({ state: 'detached' });
  await commitButton().click();
  await page.getByText('Specify commit message').waitFor();
  assert.equal(r.git('rev-list', '--count', 'HEAD'), '1');
});

test('C04 打开提交时自动勾选，用户取消过的不再勾回', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  r.write('b.txt', 'b2\n');
  await open(r.cwd);
  await page.keyboard.press('Control+k');
  await until(async () => (await state('a.txt')) === 'true' && (await state('b.txt')) === 'true');
  await check('b.txt');
  assert.equal(await state('Changes'), 'mixed');
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(200);
  assert.equal(await state('b.txt'), 'false');
  await check('Changes');
  assert.equal(await state('b.txt'), 'true');
});

test('C09 新建列表、重名校验、拖放移动、切换消息、删除活动列表', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  r.write('b.txt', 'b2\n');
  await open(r.cwd);
  await row('a.txt').click();
  await type('for default');
  await row('a.txt').click({ button: 'right' });
  await menuItem('New Changelist…').click();
  const d = dialog('New Changelist');
  const name = d.getByRole('textbox').first();
  await name.fill('Changes');
  assert.equal(await button('OK', d).isDisabled(), true);
  await name.fill('Second');
  await d.getByRole('textbox').nth(1).fill('second message');
  await d.getByText('Set active').click();
  await button('OK', d).click();
  await row('Second').waitFor();
  await drag(row('b.txt'), row('Second'));
  await until(async () => (await env.rpc('changes.get', await req())).changelists.find((l) => l.name === 'Second')?.changes.length === 1, 'b.txt 移入 Second');
  await until(async () => (await row('Second').innerText()).includes('1 file'));
  await check('b.txt');
  await until(async () => (await message()) === 'second message', '换成第二个列表的消息');
  await check('b.txt');
  await check('a.txt');
  await until(async () => (await message()) === 'for default', '换回默认列表的消息');
  await row('Changes').click();
  await page.keyboard.press('Control+Space');
  await until(async () => !(await env.rpc('changes.get', await req())).changelists.find((l) => l.name === 'Second').active, '默认列表成为活动列表');
  await until(async () => (await page.locator('.cmt-tree').getByRole('treeitem').first().innerText()).startsWith('Changes'), '活动列表排到最前');
  await row('Second').click();
  await page.keyboard.press('Delete');
  await dialog('Delete Changelist').waitFor();
  await page.keyboard.press('Enter');
  await until(async () => (await env.rpc('changes.get', await req())).changelists.length === 1, '列表已删除');
  assert.equal((await env.rpc('changes.get', await req())).changelists[0].changes.length, 2);
});

test('C10 提交空非默认列表后询问移除并可记住', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  await open(r.cwd);
  const { id } = await env.rpc('changes.createList', { ...(await req()), name: 'Temp', comment: '', active: false });
  await env.rpc('changes.move', { ...(await req()), items: [{ root: r.cwd, path: 'a.txt' }], to: id });
  await row('Temp').waitFor();
  await check('a.txt');
  await type('temp');
  await commitButton().click();
  const d = dialog('Remove Empty Changelist');
  await d.waitFor();
  await d.getByText('Remember my choice').click();
  await button('Remove', d).click();
  await row('Temp').waitFor({ state: 'detached' });
  assert.equal((await env.rpc('app.settings')).changes.deleteEmptyInactiveList, 'yes');
});

test('C12 部分提交只含勾选块，未勾选块留在工作树', async () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const r = repo({ 'm.txt': `${lines.join('\n')}\n` });
  const next = [...lines];
  next[1] = 'CHANGED 2';
  next[25] = 'CHANGED 26';
  r.write('m.txt', `${next.join('\n')}\n`);
  await open(r.cwd);
  await row('m.txt').waitFor();
  await page.evaluate(async (root) => {
    const { rpc } = await import('/src/api/client.ts');
    const { useProject } = await import('/src/state/project.ts');
    const inc = await import('/src/features/commit/inclusion.ts');
    const { useChanges } = await import('/src/state/changes.ts');
    const project = useProject.getState().project.id;
    const file = { root, path: 'm.txt' };
    const { hunks, workHash } = await rpc('changes.hunks', { project, file });
    const list = useChanges.getState().snapshot.changelists[0].id;
    inc.setFileSelection(list, file, { base: [hunks[0].base], work: [hunks[0].work] }, { hunks, workHash, workText: '' });
  }, r.cwd);
  await page.getByText('1 of 2 changes').waitFor();
  assert.equal(await state('m.txt'), 'mixed');
  await type('partial');
  await commitButton().click();
  await until(() => r.git('log', '-1', '--format=%s') === 'partial');
  assert.match(r.git('show', 'HEAD:m.txt'), /CHANGED 2\n/);
  assert.doesNotMatch(r.git('show', 'HEAD:m.txt'), /CHANGED 26/);
  assert.match(r.read('m.txt'), /CHANGED 26/);
});

test('C19 历史弹窗预览、恢复与应用', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  await open(r.cwd);
  const q = await req();
  for (const m of ['older', 'newer\n\ndetails']) await env.rpc('commit.saveMessage', { ...q, message: m });
  await page.reload();
  await button('Commit Message History').and(page.locator(':not([aria-disabled=true])')).waitFor();
  await type('draft');
  await page.keyboard.press('Control+m');
  await until(async () => (await message()) === 'newer\n\ndetails', '预览最新一条');
  await page.keyboard.press('ArrowDown');
  await until(async () => (await message()) === 'older');
  await page.keyboard.press('Escape');
  await until(async () => (await message()) === 'draft', 'Esc 恢复');
  await page.keyboard.press('Control+m');
  await until(async () => (await message()) === 'newer\n\ndetails');
  await page.keyboard.press('Enter');
  await page.locator('.cmt-history').waitFor({ state: 'detached' });
  assert.equal(await message(), 'newer\n\ndetails');
});

test('C23 修正上次提交：载入与恢复消息，零文件只改消息', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  await open(r.cwd);
  await type('mine');
  await page.getByText('Amend', { exact: true }).click();
  await until(async () => (await message()) === 'base');
  await page.getByText('Amend', { exact: true }).click();
  await until(async () => (await message()) === 'mine');
  await page.keyboard.press('Alt+m');
  await until(async () => (await message()) === 'base');
  await row('base').waitFor();
  await type('base renamed');
  await commitButton('Amend Commit').click();
  await until(() => r.git('log', '--format=%s') === 'base renamed');
  assert.equal(r.git('diff', '--name-only'), 'a.txt');
  await commitButton('Commit').waitFor();
});

test('C25 改动并入选定的历史提交，后续提交保留', async () => {
  const r = repo();
  for (const n of ['one', 'two', 'three']) {
    r.write(`${n}.txt`, `${n}\n`);
    r.commit(n);
  }
  r.write('one.txt', 'one fixed\n');
  await open(r.cwd);
  await page.getByText('Amend', { exact: true }).click();
  await page.locator('.cmt-amend-link button').click();
  await page.getByRole('option', { name: 'one', exact: true }).click();
  await until(async () => (await message()) === 'one');
  await check('one.txt');
  await commitButton('Amend Commit').click();
  await until(() => r.git('show', 'HEAD~2:one.txt') === 'one fixed');
  assert.equal(r.git('log', '--format=%s'), 'three\ntwo\none\nbase');
  // 分支先指向新提交，暂存区随后写入。
  await until(() => r.git('status', '--porcelain') === '');
});

test('C26 作者、签署与跳过钩子', async () => {
  const r = repo();
  r.write('.git/hooks/pre-commit', '#!/bin/sh\necho blocked by hook >&2\nexit 1\n');
  fs.chmodSync(path.join(r.cwd, '.git/hooks/pre-commit'), 0o755);
  r.write('a.txt', 'a2\n');
  await open(r.cwd);
  await check('a.txt');
  await type('hooked');
  await commitButton().click();
  await toast('Commit failed with 1 error');
  await toast('blocked by hook');
  await button('Show Commit Options').click();
  const p = page.locator('.cmt-options');
  await p.getByRole('combobox').fill('Bob <bob@example.com>');
  await p.getByText('Sign-off commit').click();
  await p.getByText('Run Git hooks').click();
  await page.keyboard.press('Escape');
  await page.locator('.cmt-author').getByText('By Bob').waitFor();
  await commitButton().click();
  await until(() => r.git('log', '-1', '--format=%an <%ae>') === 'Bob <bob@example.com>');
  assert.match(r.git('log', '-1', '--format=%B'), /Signed-off by: |Signed-off-by: /);
  await page.locator('.cmt-author').waitFor({ state: 'detached' });
  await button('Show Commit Options').click();
  assert.equal(await p.getByRole('checkbox', { name: 'Run Git hooks' }).isChecked(), true);
});

