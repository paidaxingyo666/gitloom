// 提交流程：消息来源、修正、日期、签名、检查、通知、进行中的操作。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { button, check, commitButton, conflicted, dialog, editor, env, menuItem, message, open, page, repo, req, row, settings, shot, state, toast, type, until } from './commit-lib.mjs';

test('C18 首行过长、缺空行有提示且不阻止提交；C22 提交后清空', async () => {
  await settings({ commit: { clearInitialMessage: true } });
  const r = repo();
  r.write('a.txt', 'a2\n');
  await open(r.cwd);
  await check('a.txt');
  await type(`${'long subject '.repeat(8)}\nsecond line`);
  await until(async () => (await page.locator('.cmt-message .gcm-problem').count()) >= 2, '波浪线');
  await shot('rules');
  await commitButton().click();
  await until(() => r.git('rev-list', '--count', 'HEAD') === '2');
  await editor().getByText('Commit Message').waitFor();
});

test('C20 commit.template 填入；C21 squash 与 amend 补全', async () => {
  const r = repo();
  r.write('.git/tpl.txt', 'Ticket: \n');
  r.git('config', 'commit.template', '.git/tpl.txt');
  await open(r.cwd);
  await until(async () => (await message()).startsWith('Ticket:'), '模板');
  for (const [k, full] of [['squ', 'squash! base'], ['amen', 'amend! base']]) {
    await type('');
    await editor().click();
    await page.keyboard.type(k);
    await page.locator('.cmt-complete').getByText(full).waitFor();
    await page.keyboard.press('Escape');
  }
});

test('C25 修正历史提交发生冲突时一切如旧，并可改为 amend! 提交', async () => {
  const r = repo();
  r.write('a.txt', 'one\n');
  r.commit('one');
  r.write('a.txt', 'two\n');
  r.commit('two');
  const head = r.git('rev-parse', 'HEAD');
  r.write('a.txt', 'three\n');
  await open(r.cwd);
  await page.getByText('Amend', { exact: true }).click();
  await page.locator('.cmt-amend-link button').click();
  await page.getByRole('option', { name: 'one', exact: true }).click();
  await until(async () => (await message()) === 'one');
  await check('a.txt');
  await commitButton('Amend Commit').click();
  await toast('Cannot amend commit due to conflicts');
  assert.equal(r.git('rev-parse', 'HEAD'), head);
  assert.equal(r.read('a.txt'), 'three\n');
  assert.equal(r.git('diff', '--name-only'), 'a.txt');
  await button('Create an “amend!” commit').click();
  await until(() => r.git('log', '-1', '--format=%s') === 'amend! one');
});

test('C26 作者日期可编辑、提交后清除', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  await open(r.cwd);
  await check('a.txt');
  await type('dated');
  await button('Show Commit Options').click();
  const p = page.locator('.cmt-options');
  const date = p.getByRole('textbox', { name: 'Author date' });
  await date.fill('2020-13-01');
  await page.getByText('Date should be in the format').waitFor();
  await date.fill('2020-02-03 04:05');
  await p.getByRole('combobox').fill('Bob <bob@example.com>');
  await shot('options');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.locator('.cmt-author').getByText('By Bob').waitFor();
  await commitButton().click();
  await until(() => r.git('log', '-1', '--format=%an %ad', '--date=format-local:%Y-%m-%d %H:%M:%S') === 'Bob 2020-02-03 04:05:00');
  await page.locator('.cmt-author').waitFor({ state: 'detached' });
});

test('C27 签名失败的提示；C28 失败时不推送', async () => {
  const r = repo();
  r.write('.git/nogpg.sh', '#!/bin/sh\necho "gpg: signing failed: No secret key" >&2\nexit 2\n');
  fs.chmodSync(path.join(r.cwd, '.git/nogpg.sh'), 0o755);
  r.git('config', 'commit.gpgsign', 'true');
  r.git('config', 'gpg.program', path.join(r.cwd, '.git/nogpg.sh'));
  await env.trust(r.cwd);
  r.write('a.txt', 'a2\n');
  await open(r.cwd);
  await page.evaluate(async () => (await import('/src/services.ts')).provide({ openPush: (o) => void (window.pushed = o) }));
  await check('a.txt');
  await type('signed');
  await page.keyboard.press('Control+Alt+k');
  await toast('Commit signing failed');
  await page.getByText('See GPG setup guide').first().waitFor();
  assert.equal(r.git('rev-list', '--count', 'HEAD'), '1');
  assert.equal(await page.evaluate(() => window.pushed), undefined);
  assert.equal(await message(), 'signed');
});

test('C32 合并时漏选文件须确认，取消则不提交；C33 横幅中止', async () => {
  const r = conflicted();
  r.write('x.txt', 'merged\n');
  r.git('add', 'x.txt');
  await open(r.cwd);
  await row('y.txt').waitFor();
  await until(async () => (await message()).startsWith("Merge branch 'feature'"));
  if ((await state('y.txt')) === 'true') await check('y.txt');
  await commitButton().click();
  const d = page.getByRole('dialog').or(page.getByRole('alertdialog'));
  await d.first().waitFor();
  assert.match(await d.first().innerText(), /y\.txt/);
  await shot('merge-excluded');
  await page.keyboard.press('Escape');
  await d.first().waitFor({ state: 'detached' });
  assert.equal(r.git('log', '-1', '--format=%s'), 'Main');
  await page.locator('.cmt-banner').getByText('Abort').click();
  const c = page.getByRole('dialog').or(page.getByRole('alertdialog')).first();
  await c.waitFor();
  await c.getByRole('button', { name: /Abort/ }).click();
  await until(() => !r.exists('.git/MERGE_HEAD'));
  await page.locator('.cmt-banner').waitFor({ state: 'detached' });
});

test('C30 大文件与多列表检查；C43 编辑提交消息在 HEAD 变化后失效', async () => {
  await settings({ git: { largeFileLimitMb: 1 } });
  const r = repo();
  r.write('a.txt', 'a2\n');
  r.write('b.txt', 'b2\n');
  r.write('big.bin', Buffer.alloc(3 << 20, 1));
  await open(r.cwd);
  await row('Unversioned Files').click();
  await page.keyboard.press('ArrowRight');
  await check('big.bin');
  await type('big');
  await commitButton().click();
  await page.locator('.cmt-failures').getByText(/big\.bin/).first().waitFor();
  await shot('large');
  await commitButton('Commit Anyway').click();
  await until(() => r.git('log', '-1', '--format=%s') === 'big');
  await button('Edit Commit Message…').waitFor();
  r.git('commit', '-q', '--allow-empty', '-m', 'elsewhere');
  await button('Edit Commit Message…').waitFor({ state: 'detached' });
  await settings({});
});

test('提交并变基：fixup! 提交后自动整理进目标', async () => {
  const r = repo();
  r.write('w.txt', 'w\n');
  r.commit('Add widget');
  r.write('z.txt', 'z\n');
  r.commit('Later');
  r.write('w.txt', 'w fixed\n');
  await open(r.cwd);
  await check('w.txt');
  const more = page.locator('.cmt-buttons-main').getByRole('button').nth(1);
  await type('plain');
  await more.click();
  await menuItem('Run Commit Checks').waitFor();
  assert.equal(await page.getByRole('menuitem', { name: 'Commit and Rebase…' }).count(), 0);
  await page.keyboard.press('Escape');
  await type('fixup! Add widget');
  await more.click();
  await menuItem('Commit and Rebase…').click();
  await until(() => r.git('log', '--format=%s').startsWith('fixup! Add widget'));
  const d = dialog('Rebasing Commits');
  await d.waitFor();
  await shot('autosquash');
  await d.getByRole('button', { name: /Start Rebasing|Rebase/ }).last().click();
  await until(() => r.git('log', '--format=%s') === 'Later\nAdd widget\nbase', '已整理');
  assert.equal(r.git('show', 'HEAD~1:w.txt'), 'w fixed');
});

test('空仓库：首次提交、修正不可用；换行与引号文件名', async () => {
  const cwd = path.join(env.dir, 'repos', `${process.pid}-empty`);
  fs.mkdirSync(cwd, { recursive: true });
  const r = repo({ 'x.txt': 'x\n' }, cwd);
  r.git('update-ref', '-d', 'HEAD');
  r.git('rm', '-q', '--cached', '-f', 'x.txt');
  r.write('引号"和\t制表.txt', '1\n');
  r.write('two\nlines.txt', '2\n');
  await open(cwd);
  assert.equal(await page.getByRole('checkbox', { name: 'Amend' }).isDisabled(), true);
  await check('Unversioned Files');
  await type('initial');
  await commitButton().click();
  await page.getByText('Some of the file names contain characters').waitFor();
  await commitButton('Commit Anyway').click();
  await until(() => r.git('rev-list', '--count', 'HEAD') === '1', '首次提交');
  assert.equal(r.git('ls-files', '-z').split('\0').filter(Boolean).length, 3);
  await toast('3 files committed');
});
