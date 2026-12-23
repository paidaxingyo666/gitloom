// 提交窗口：就地提交、修正节点、macOS 键位、作者持久化、变基中的提示条、窄窗口与浅色中文界面。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { button, check, commitButton, conflicted, dialog, editor, env, menuItem, message, open, page, repo, req, row, settings, shot, state, toast, type, until } from './commit-lib.mjs';

const lines = (n, change = {}) => `${Array.from({ length: n }, (_, i) => change[i + 1] ?? `line ${i + 1}`).join('\n')}\n`;

test('C44 差异中就地提交单个块，主消息框与勾选不变', async () => {
  const r = repo({ 'm.txt': lines(30), 'b.txt': 'b\n' });
  r.write('m.txt', lines(30, { 3: 'ONE', 25: 'TWO' }));
  r.write('b.txt', 'b2\n');
  await open(r.cwd);
  await check('b.txt');
  await type('main draft');
  await row('m.txt').dblclick();
  const right = page.locator('.diff-file .cm-content').last();
  await right.getByText('TWO').click();
  await right.getByText('TWO').click({ button: 'right' });
  await menuItem('Commit This Change…').click();
  const d = page.getByRole('dialog', { name: 'Commit This Change' });
  await d.getByRole('textbox').fill('only two');
  await shot('inplace');
  await page.keyboard.press('Control+Enter');
  await until(() => r.git('log', '-1', '--format=%s') === 'only two');
  assert.equal(r.git('show', 'HEAD:m.txt'), lines(30, { 25: 'TWO' }).trimEnd());
  assert.deepEqual(r.names(), ['m.txt']);
  await d.waitFor({ state: 'detached' });
  assert.equal(await message(), 'main draft');
  await until(async () => (await state('b.txt')) === 'true');
});

test('C24 修正时树中显示原提交，只读', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  r.commit('Second subject');
  r.write('b.txt', 'b2\n');
  await open(r.cwd);
  await page.getByText('Amend', { exact: true }).click();
  await row('Second subject').waitFor();
  await until(async () => (await row('Second subject').innerText()).includes('1 file'));
  if (!(await row('a.txt').count())) {
    await row('Second subject').click();
    await page.keyboard.press('ArrowRight');
  }
  await row('a.txt').waitFor();
  assert.equal(await row('Second subject').locator('.tr-check').count(), 0);
  assert.equal(await row('a.txt').locator('.tr-check').count(), 0);
  await row('a.txt').click({ button: 'right' });
  await menuItem('Refresh').waitFor();
  assert.equal(await page.getByRole('menuitem', { name: /Rollback…|Delete…|Commit File/ }).count(), 0);
  await shot('amend');
  await page.keyboard.press('Escape');
});

test('C30 多变更列表检查；“修复并提交”写入 core.autocrlf', async (t) => {
  const r = repo();
  t.after(() => r.git('config', '--global', 'core.autocrlf', 'false'));
  r.write('a.txt', 'a2\n');
  r.write('b.txt', 'one\r\ntwo\r\n');
  r.write('dir/c.txt', 'c2\n');
  await open(r.cwd);
  const q = await req();
  const { id } = await env.rpc('changes.createList', { ...q, name: 'Second', comment: '', active: false });
  await env.rpc('changes.move', { ...q, items: [{ root: r.cwd, path: 'a.txt' }], to: id });
  await row('Second').waitFor();
  await check('Second');
  await check('b.txt');
  await type('two lists');
  await commitButton().click();
  const crlf = dialog('Line Separators Warning');
  await crlf.waitFor();
  assert.equal(await crlf.getByRole('button', { name: 'Cancel' }).evaluate((e) => e === document.activeElement), true, '默认焦点在取消');
  await button('Fix and Commit', crlf).click();
  await crlf.waitFor({ state: 'detached' });
  await page.getByText('Multiple changelists are selected for commit').waitFor();
  await commitButton('Commit Anyway').click();
  await until(() => r.git('log', '-1', '--format=%s') === 'two lists');
  assert.match(r.git('config', '--global', 'core.autocrlf'), /true|input/);
  assert.equal(r.git('cat-file', '-p', 'HEAD:b.txt'), 'one\ntwo', '仓库中为 LF');
  assert.equal(r.read('b.txt'), 'one\r\ntwo\r\n');
});

test('C35 不勾选删除时新增文件变为未跟踪；没有选中时不预勾选', async () => {
  const r = repo();
  r.write('added.txt', 'x\n');
  r.write('a.txt', 'a2\n');
  r.git('add', 'added.txt');
  await open(r.cwd);
  await row('added.txt').click();
  await page.keyboard.press('Control+Alt+z');
  const d = dialog('Rollback Changes');
  await button('Rollback', d).click();
  await until(() => r.git('--no-optional-locks', 'status', '--porcelain', 'added.txt') === '?? added.txt');
  await d.waitFor({ state: 'detached' });
  assert.equal(r.read('a.txt'), 'a2\n');
  // 只选中未跟踪文件时没有可回滚的选择。
  await row('Unversioned Files').click();
  await button('Rollback…').first().click();
  await d.getByRole('treeitem').filter({ hasText: 'a.txt' }).waitFor();
  assert.equal(await d.getByRole('treeitem').filter({ hasText: 'a.txt' }).getAttribute('aria-checked'), 'false');
  assert.equal(await button('Rollback', d).isDisabled(), true);
  await page.keyboard.press('Escape');
});

test('C26 作者按列表保存，重新打开后仍在；修正时的临时作者不留下', async () => {
  const r = repo();
  r.git('commit', '-q', '--amend', '--author', 'Eve <eve@example.com>', '--no-edit');
  r.write('a.txt', 'a2\n');
  await open(r.cwd);
  await button('Show Commit Options').click();
  await page.locator('.cmt-options').getByRole('combobox').fill('Bob <bob@example.com>');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.locator('.cmt-author').getByText('By Bob').waitFor();
  await page.getByText('Amend', { exact: true }).click();
  await page.locator('.cmt-author').getByText('By Eve').waitFor();
  await page.waitForTimeout(700);
  await page.reload();
  await page.locator('.cmt-author').getByText('By Bob').waitFor({ timeout: 15000 });
  await check('a.txt');
  await type('by bob');
  await commitButton().click();
  await until(() => r.git('log', '-1', '--format=%an') === 'Bob');
  await toast('1 file committed');
  await page.waitForTimeout(700);
  await page.reload();
  await page.locator('.cmt-buttons').waitFor({ timeout: 15000 });
  await editor().waitFor();
  assert.equal(await page.locator('.cmt-author').count(), 0);
});

test('C33 变基停在编辑处：提示条可继续', async () => {
  const r = repo();
  r.write('a.txt', 'one\n');
  r.commit('one');
  r.write('b.txt', 'two\n');
  r.commit('two');
  const todo = path.join(env.dir, 'todo.sh');
  fs.writeFileSync(todo, '#!/bin/sh\nsed -e "1s/pick/edit/" "$1" > "$1.x" && mv "$1.x" "$1"\n');
  fs.chmodSync(todo, 0o755);
  r.git('-c', `sequence.editor="${todo}"`, 'rebase', '-i', 'HEAD~2');
  r.write('a.txt', 'one edited\n');
  await open(r.cwd);
  const banner = page.locator('.cmt-banner');
  await banner.waitFor();
  await shot('rebase-banner');
  for (const t of ['Continue', 'Skip', 'Abort']) await banner.getByText(t, { exact: true }).waitFor();
  await check('a.txt');
  await type('inserted');
  await commitButton().click();
  await until(() => r.git('log', '--format=%s').startsWith('inserted'));
  await until(async () => (await page.locator('.cmt-tree').getByRole('treeitem').filter({ hasText: 'a.txt' }).count()) === 0);
  await banner.getByText('Continue', { exact: true }).click();
  await until(() => r.git('log', '--format=%s') === 'two\ninserted\none\nbase');
  await banner.waitFor({ state: 'detached' });
});

test('C37 macOS 键位：Cmd+K、Cmd+Enter、Cmd+Opt+Z、Ctrl+Opt+M', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  r.write('b.txt', 'b2\n');
  await open(r.cwd, { platform: 'macos' });
  await row('a.txt').click();
  await page.keyboard.press('Meta+Alt+z');
  await dialog('Rollback Changes').waitFor();
  await button('Rollback', dialog('Rollback Changes')).click();
  await until(() => r.read('a.txt') === 'a\n');
  await page.keyboard.press('Meta+k');
  await until(async () => (await state('b.txt')) === 'true');
  await page.keyboard.press('Control+Alt+m');
  await until(async () => (await message()) === 'base', '修正开关');
  await page.keyboard.press('Control+Alt+m');
  await until(() => page.getByRole('checkbox', { name: 'Amend' }).isChecked().then((v) => !v));
  await type('mac commit');
  await page.keyboard.press('Meta+Enter');
  await until(() => r.git('log', '-1', '--format=%s') === 'mac commit');
  await shot('mac');
});

test('窄窗口、浅色、中文：文字不溢出，按钮可用', async () => {
  await settings({ appearance: { language: 'zh', theme: 'light' }, ui: { 'layout.leftWidth': 220 } });
  const r = conflicted();
  r.write('a very long file name that needs truncation 很长的文件名.txt', 'x\n');
  await open(r.cwd, { context: { viewport: { width: 900, height: 560 } } });
  await row('合并冲突').waitFor();
  await shot('narrow-light-zh');
  await page.setViewportSize({ width: 640, height: 420 });
  await page.waitForTimeout(200);
  await shot('narrow-min');
  const box = await commitButton('提交').boundingBox();
  assert.ok(box.y + box.height <= 420, '提交按钮在窗口内');
  await page.setViewportSize({ width: 1280, height: 860 });
  await button('显示提交选项').click();
  await page.locator('.cmt-options').waitFor();
  await shot('options-zh');
});

test('窄面板的操作提示条：长分支名按词句换行，按钮换到下一行且不溢出', async () => {
  await settings({ ui: { 'layout.leftWidth': 220 } });
  const r = repo();
  await open(r.cwd, { context: { viewport: { width: 900, height: 700 } } });
  await page.evaluate(async () => {
    const { useProject } = await import('/src/state/project.ts');
    const branch = 'feature/a-very-long-branch-name-that-does-not-fit-into-a-narrow-panel';
    useProject.setState((s) => ({ repos: s.repos.map((x) => ({ ...x, state: 'rebasing', branch: null, rebase: { branch, current: 1, total: 2, stoppedForEdit: false } })) }));
  });
  await page.locator('.cmt-banner').waitFor();
  await shot('banner-narrow');
  const m = await page.locator('.cmt-banner').evaluate((b) => {
    const box = b.getBoundingClientRect();
    const body = b.querySelector('.banner-body').getBoundingClientRect();
    const actions = [...b.querySelectorAll('.banner-actions > *')].map((e) => e.getBoundingClientRect());
    return { width: box.width, body: body.width, lines: body.height / parseFloat(getComputedStyle(b).lineHeight), over: actions.some((a) => a.right > box.right + 0.5 || a.left < box.left) };
  });
  assert.ok(m.width < 420, `面板足够窄：${m.width}`);
  assert.ok(m.body >= 120, `文字宽度 ${m.body}`);
  assert.equal(m.over, false);
});
