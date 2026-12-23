/** 在差异中点选块或行后提交、就地提交单个块、只暂存一个块，均以 git 的实际结果核对。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { abs, clickGutter, commitAs, editor, git, lines, mod, openLocal, repo, settled, shot, show, until, withPage, write, writeMessage } from './diff-lib.mjs';

const base = `${lines(5)}\nold\n${lines(30, (i) => `mid ${i}`)}\ngone 1\ngone 2\n${lines(30, (i) => `tail ${i}`)}\nlast\n`;
const work = `${lines(5)}\nnew\nextra 1\nextra 2\n${lines(30, (i) => `mid ${i}`)}\n${lines(30, (i) => `tail ${i}`)}\nLAST\n`;
const setup = () => {
  write('a.txt', base);
  write('other.txt', 'x\n');
  git('add', '-A');
  git('commit', '-qm', 'files');
  write('a.txt', work);
  write('other.txt', 'y\n');
};
const committed = () => `${show('HEAD:a.txt')}\n`;
const subject = () => git('log', '-1', '--format=%s').trim();
const chunkMenu = async (page, text, name) => {
  await editor(page, 'right').locator('.cm-line', { hasText: text }).first().click({ button: 'right' });
  await page.getByRole('menuitem', { name }).click();
};

test('修改块只勾新增行：提交内容为旧行加新行', () =>
  withPage(setup, async (page) => {
    await openLocal(page, 'a.txt');
    await settled(page, '3 differences');
    await chunkMenu(page, 'extra 1', 'Split Chunk and Include Current Line into Commit');
    await until(async () => (await editor(page, 'right').locator('.diff-g-check [aria-checked=true]').count()) === 1, 'line checked');
    await shot(page, 'commit-line');
    await commitAs(page, 'only extra');
    await until(() => subject() === 'only extra', 'committed');
    assert.equal(committed(), base.replace('old\n', 'old\nextra 1\n'));
    assert.equal(show('HEAD:other.txt'), 'x');
  }));

test('就地提交单个块：只含该块，提交窗口的消息与勾选不变', () =>
  withPage(setup, async (page) => {
    await openLocal(page, 'a.txt');
    await settled(page, '3 differences');
    const main = page.locator('[data-tool-window="commit"] .cmt-panel .cm-content');
    await writeMessage(page, 'draft message');
    // 勾选最后一块；提交第一块后它的旧侧行号会平移。
    await clickGutter(page, 'right', 'LAST', 'diff-g-check');
    await until(async () => /1 included/.test(await page.locator('.diff-panel').innerText()), 'included');

    await chunkMenu(page, 'extra 1', 'Commit This Change…');
    const popup = page.getByRole('dialog', { name: 'Commit This Change' });
    const input = popup.getByRole('textbox');
    await until(() => input.evaluate((e) => e === document.activeElement), 'message focused');
    assert.ok(await popup.getByRole('button', { name: 'Commit', exact: true }).isDisabled());
    await shot(page, 'commit-hunk');
    await input.fill('first hunk');
    await page.keyboard.press(`${mod}+Enter`);
    await until(() => subject() === 'first hunk', 'committed');
    assert.equal(committed(), base.replace('old\n', 'new\nextra 1\nextra 2\n'));
    await popup.waitFor({ state: 'detached' });
    await settled(page, '2 differences, 1 included');
    await page.locator('.diff-title[data-side=left]', { hasText: git('rev-parse', 'HEAD').slice(0, 8) }).waitFor();
    assert.equal((await main.innerText()).trim(), 'draft message');

    await page.locator('[data-tool-window="commit"]').getByRole('button', { name: 'Commit', exact: true }).click();
    await until(() => subject() === 'draft message', 'main commit');
    assert.equal(committed(), base.replace('old\n', 'new\nextra 1\nextra 2\n').replace('last\n', 'LAST\n'));
  }));

test('就地提交可以修正上一次提交，沿用原消息；取消修正恢复已写的内容', () =>
  withPage(setup, async (page) => {
    const before = git('rev-list', '--count', 'HEAD');
    await openLocal(page, 'a.txt');
    await settled(page, '3 differences');
    await chunkMenu(page, 'LAST', 'Commit This Change…');
    const popup = page.getByRole('dialog', { name: 'Commit This Change' });
    await popup.getByRole('checkbox').click();
    await until(async () => (await popup.getByRole('textbox').inputValue()) === 'files', 'original message');
    await popup.getByRole('checkbox').click();
    assert.equal(await popup.getByRole('textbox').inputValue(), '');
    await popup.getByRole('checkbox').click();
    await popup.getByRole('button', { name: 'Amend Commit' }).click();
    await until(() => committed() === base.replace('last\n', 'LAST\n'), 'amended');
    assert.equal(subject(), 'files');
    assert.equal(git('rev-list', '--count', 'HEAD'), before);
  }));

test('就地提交遇到 hook 拒绝：提示原因，不影响之后重试', () =>
  withPage(
    () => {
      setup();
      fs.writeFileSync(abs('.git/hooks/pre-commit'), '#!/bin/sh\necho "blocked by hook" >&2\nexit 1\n', { mode: 0o755 });
    },
    async (page) => {
      const comment = () => page.evaluate(async () => (await import('/src/state/changes.ts')).useChanges.getState().snapshot.changelists.find((l) => l.active).comment);
      try {
        await writeMessage(page, 'draft kept');
        await until(async () => (await comment()) === 'draft kept', 'draft saved');
        await openLocal(page, 'a.txt');
        await settled(page, '3 differences');
        await chunkMenu(page, 'LAST', 'Commit This Change…');
        const popup = page.getByRole('dialog', { name: 'Commit This Change' });
        await popup.getByRole('textbox').fill('tail only');
        await popup.getByRole('button', { name: 'Commit', exact: true }).click();
        await page.getByText('blocked by hook').first().waitFor();
        await shot(page, 'commit-hunk-hook');
        await popup.getByText('See the notification').waitFor();
        assert.equal(subject(), 'files');
        assert.equal(await comment(), 'draft kept');
        fs.rmSync(abs('.git/hooks/pre-commit'));
        await popup.getByRole('button', { name: 'Commit', exact: true }).click();
        await until(() => subject() === 'tail only', 'committed');
        assert.equal(committed(), base.replace('last\n', 'LAST\n'));
        await popup.waitFor({ state: 'detached' });
        assert.equal(await comment(), 'draft kept');
      } finally {
        fs.rmSync(abs('.git/hooks/pre-commit'), { force: true });
      }
    },
  ));

test('只暂存一个块：git diff --cached 只含该块', () =>
  withPage(
    setup,
    async (page) => {
      await page.evaluate(async (root) => {
        const { unstagedDiffFile } = await import('/src/features/diff/request.ts');
        (await import('/src/services.ts')).services.openDiff({ key: 'stage', title: 'a.txt', files: [unstagedDiffFile(root, { path: 'a.txt', status: 'modified' })], index: 0 });
      }, repo);
      await settled(page, '3 differences');
      await shot(page, 'stage-hunk');
      await clickGutter(page, 'right', 'new', 'diff-g-arrow');
      const cached = () => git('diff', '--cached', '-U0');
      await until(() => cached().includes('+extra 1'), 'staged');
      assert.equal(cached().split('\n').filter((l) => l.startsWith('@@')).length, 1);
      await commitAs(page, 'staged only');
      await until(() => subject() === 'staged only', 'committed');
      assert.equal(committed(), base.replace('old\n', 'new\nextra 1\nextra 2\n'));
    },
    { settings: { git: { stagingAreaEnabled: true } } },
  ));
