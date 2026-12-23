// 切换项目、关闭标签与窗口时不丢内容，也不把一个项目的操作做到另一个项目上。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { button, check, commitButton, conflicted, dialog, message, open, page, repo, settings, type, until } from './commit-lib.mjs';

/** 拦住某个命令的第一次请求；release 放行。 */
async function hold(cmd) {
  let release;
  const gate = new Promise((r) => (release = r));
  let hit = false;
  await page.route('**/rpc', async (route) => {
    if (!hit && route.request().postDataJSON()?.cmd === cmd) {
      hit = true;
      await gate;
    }
    await route.continue().catch(() => {});
  });
  return { release, reached: () => until(() => hit, `${cmd} 已发出`) };
}
const calls = () => {
  const list = [];
  page.on('request', (r) => r.url().endsWith('/rpc') && list.push(r.postDataJSON()));
  return list;
};
const go = (cwd) =>
  page.evaluate(async (p) => {
    window.opened = undefined;
    void (await import('/src/app/projects.ts')).openProjectPath(p, 'this').then((r) => (window.opened = r));
  }, cwd);
const entered = () => page.waitForFunction(() => window.opened !== undefined, undefined, { timeout: 15000 }).then((h) => h.evaluate(() => window.opened));
const switchTo = async (cwd) => {
  await go(cwd);
  assert.equal(await entered(), true);
  await until(() => page.evaluate(async () => (await import('/src/features/commit/message.ts')).useMessage.getState().ready), '消息就绪');
};
const current = () => page.evaluate(async () => (await import('/src/state/project.ts')).useProject.getState().project?.path);
const closing = () =>
  page.evaluate(async () => {
    window.closing = undefined;
    void (await import('/src/app/projects.ts')).confirmLeave('window').then((r) => (window.closing = r));
  });
const closed = () => page.waitForFunction(() => window.closing !== undefined).then((h) => h.evaluate(() => window.closing));
const openDiff = async (r, name = 'a.txt') => {
  await page.evaluate(
    async ([root, path]) => {
      const { services } = await import('/src/services.ts');
      const { localDiffFile } = await import('/src/features/diff/request.ts');
      const files = ['a.txt', 'b.txt'].map((p) => localDiffFile({ root, path: p, status: 'modified' }, 'x'));
      services.openDiff({ key: 'leave', title: 'Changes', files, index: files.findIndex((f) => f.path === path) });
    },
    [r.cwd, name],
  );
  await right().filter({ hasText: r.read(name).trim() }).waitFor();
};
const right = () => page.locator('[data-editor-active] .diff-side-body .cm-content').nth(1);
const tab = (name) => page.locator('[data-editor-area]').getByRole('tab', { name });
/** 在差异右侧编辑，同时外部改写同一文件，等到冲突横幅出现。 */
const editConflict = async (r) => {
  await right().click();
  await page.keyboard.press('ControlOrMeta+End');
  // 在同一刻写入：编辑的自动保存总会发现磁盘内容已变。
  const h = await hold('content.save');
  await page.keyboard.type('MINE');
  await h.reached();
  r.write('a.txt', 'outside\n');
  h.release();
  await page.getByText('The file was changed on disk while it has unsaved edits').waitFor();
};

for (const staged of [false, true])
  test(`提交前检查期间切换项目：先询问，离开后不在新项目中提交（${staged ? '暂存区' : '变更列表'}）`, async () => {
    if (staged) await settings({ git: { stagingAreaEnabled: true } });
    const [a, b] = [repo(), repo()];
    a.write('a.txt', 'a2\n');
    b.write('a.txt', 'half done\n');
    if (staged) (a.git('add', 'a.txt'), b.git('add', 'a.txt'));
    const heads = [a, b].map((r) => r.git('rev-parse', 'HEAD'));
    await open(a.cwd);
    if (!staged) await page.getByText('Amend', { exact: true }).click(), await until(async () => (await message()) === 'base', '原消息');
    await type('MESSAGE OF A');
    const sent = calls();
    const h = await hold(staged ? 'stage.status' : 'commit.check');
    await commitButton(staged ? 'Commit' : 'Amend Commit').click();
    await h.reached();
    await go(b.cwd);
    await button('Stay', dialog('Commit in Progress')).click();
    assert.equal(await entered(), false);
    assert.equal(await current(), a.cwd);
    await go(b.cwd);
    await button('Cancel Commit', dialog('Commit in Progress')).click();
    assert.equal(await entered(), true);
    h.release();
    await until(() => page.evaluate(async () => (await import('/src/features/commit/commitFlow.tsx')).useFlow.getState().phase === 'idle'), '流程结束');
    assert.deepEqual([a, b].map((r) => r.git('rev-parse', 'HEAD')), heads);
    assert.deepEqual(sent.filter((c) => ['commit.run', 'stage.commit'].includes(c.cmd)), []);
    assert.notEqual(await message(), 'MESSAGE OF A');
    // 新项目里照常可以提交。
    if (!staged) await check('a.txt');
    await type('message of B');
    await commitButton().click();
    await until(() => b.git('log', '-1', '--format=%s') === 'message of B', 'B 的提交');
  });

test('刚输入的提交消息在切换项目后保留（变更列表与暂存区）', async () => {
  for (const staged of [false, true]) {
    await settings({ git: { stagingAreaEnabled: staged } });
    const [a, b] = [repo(), repo()];
    a.write('a.txt', 'a2\n');
    await open(a.cwd);
    await type('LONG DRAFT');
    await switchTo(b.cwd);
    assert.notEqual(await message(), 'LONG DRAFT');
    await switchTo(a.cwd);
    await until(async () => (await message()) === 'LONG DRAFT', '草稿恢复');
    await page.context().close();
  }
});

test('旧项目迟到的读取失败不影响打开新项目', async () => {
  const [a, b] = [repo(), repo()];
  await open(a.cwd);
  const sent = calls();
  const h = await hold('repo.list');
  await page.evaluate(async () => void (await import('/src/state/project.ts')).reloadRepos().catch(() => {}));
  await h.reached();
  await go(b.cwd);
  await until(async () => (await current()) === b.cwd, 'B 已打开');
  h.release();
  assert.equal(await entered(), true);
  assert.equal(await current(), b.cwd);
  assert.equal(await page.getByText('Cannot Open Project').count(), 0);
  assert.equal(sent.filter((c) => c.cmd === 'project.open').length, 1);
});

test('打开后的步骤失败：回到原项目，并关闭后端已打开的新项目', async () => {
  const [a, b] = [repo(), repo()];
  await open(a.cwd);
  const sent = calls();
  let failed = false;
  await page.route('**/rpc', (route) => {
    if (failed || route.request().postDataJSON()?.cmd !== 'repo.list') return route.continue();
    failed = true;
    return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, json: { err: { code: 'git', message: 'broken' } } });
  });
  await go(b.cwd);
  await page.getByText('Cannot Open Project').first().waitFor();
  assert.equal(await entered(), false);
  assert.equal(await current(), a.cwd);
  // 打开 B、关闭 A 与 B、重新打开 A。
  assert.deepEqual(sent.filter((c) => /^project\.(open|close)$/.test(c.cmd)).map((c) => c.cmd), ['project.close', 'project.open', 'project.close', 'project.open']);
});

test('差异标签有外部冲突时，关闭、切换项目、关闭窗口都先询问', async () => {
  const [r, other] = [repo(), repo()];
  r.write('a.txt', 'local\n');
  r.write('b.txt', 'other\n');
  await open(r.cwd);
  await openDiff(r);
  await editConflict(r);
  const ask = dialog('Unsaved Changes');
  const mine = () => right().innerText();
  for (const leave of [() => page.keyboard.press('Escape'), () => go(other.cwd), closing]) {
    await right().click();
    await leave();
    await button('Cancel', ask).click();
    await ask.waitFor({ state: 'detached' });
    assert.match(await mine(), /MINE/);
    assert.equal(r.read('a.txt'), 'outside\n');
  }
  assert.equal(await closed(), false);
  assert.equal(await entered(), false);
  await right().click();
  await page.keyboard.press('Escape');
  await button('Keep Memory Changes', ask).click();
  await page.locator('.diff-panel').waitFor({ state: 'detached' });
  await until(() => r.read('a.txt').includes('MINE'), '写回');
});

test('有外部冲突时在标签内换文件：编辑保留，回来后继续处理', async () => {
  const r = repo();
  r.write('a.txt', 'local\n');
  r.write('b.txt', 'other\n');
  await open(r.cwd);
  await openDiff(r);
  await editConflict(r);
  await button('Compare Next File').click();
  await right().filter({ hasText: 'other' }).waitFor();
  const note = page.locator('.noti-balloon', { hasText: 'Unsaved Changes' });
  await note.waitFor();
  await button('Compare Previous File').click();
  await right().filter({ hasText: 'MINE' }).waitFor();
  await note.waitFor({ state: 'detached' });
  await page.getByText('The file was changed on disk while it has unsaved edits').waitFor();
  assert.equal(r.read('a.txt'), 'outside\n');
  await button('Compare Next File').click();
  await note.getByText('Load File System Changes').click();
  await button('Compare Previous File').click();
  await right().filter({ hasText: 'outside' }).waitFor();
  assert.equal(r.read('a.txt'), 'outside\n');
});

test('合并窗口有未应用的修改时，关闭窗口先询问；冲突节点的“解决”总是列出冲突', async () => {
  const r = conflicted();
  await open(r.cwd);
  await page.locator('.cmt-tree').getByText('Resolve', { exact: true }).click();
  await button('Merge…', dialog('Conflicts')).click();
  const merge = page.getByRole('dialog', { name: /Merge Revisions/ });
  await merge.getByTestId('merge-status').filter({ hasText: /\d/ }).waitFor();
  await merge.locator('[data-testid=merge-base] .cm-content').click();
  await page.keyboard.type('resolved ');
  await closing();
  await button('Continue Merge').click();
  assert.equal(await closed(), false);
  await merge.getByText('resolved', { exact: false }).first().waitFor();
  await closing();
  await page.getByRole('alertdialog').getByRole('button').filter({ hasNotText: 'Continue Merge' }).click();
  assert.equal(await closed(), true);
});

test('文件标签：未保存的编辑写回后再切换项目；写不回去时询问', async () => {
  const [a, b] = [repo(), repo()];
  await open(a.cwd);
  const openFile = async () => {
    await page.evaluate(async (root) => (await import('/src/services.ts')).services.openFile({ ref: { kind: 'worktree', root, path: 'a.txt' } }), a.cwd);
    await page.locator('[data-editor-active] .cm-content').click();
  };
  await openFile();
  await page.keyboard.type('typed ');
  await switchTo(b.cwd);
  assert.match(a.read('a.txt'), /typed/);
  await switchTo(a.cwd);
  await openFile();
  await page.keyboard.type('again ');
  a.write('a.txt', 'outside\n');
  await page.getByText('in memory and on disk').waitFor();
  await go(b.cwd);
  await button('Cancel', dialog('Unsaved Changes')).click();
  assert.equal(await entered(), false);
  assert.match(await page.locator('[data-editor-active] .cm-content').innerText(), /again/);
  await go(b.cwd);
  await button('Discard Changes', dialog('Unsaved Changes')).click();
  assert.equal(await entered(), true);
  assert.equal(a.read('a.txt'), 'outside\n');
});

test('切回差异标签后焦点回到编辑器', async () => {
  const r = repo();
  r.write('a.txt', 'local\n');
  r.write('b.txt', 'other\n');
  await open(r.cwd);
  await openDiff(r);
  await page.evaluate(async (root) => (await import('/src/services.ts')).services.openFile({ ref: { kind: 'worktree', root, path: 'b.txt' } }), r.cwd);
  await page.locator('[data-editor-active] .hist-file .cm-content').waitFor();
  const inside = (sel) => page.evaluate((s) => !!document.activeElement?.closest(`[data-editor-active] ${s}`), sel);
  await until(() => inside('.hist-file .cm-content'), '文件获得焦点');
  await tab('Changes').or(tab('a.txt')).first().click();
  await until(() => inside('.diff-tab .cm-content'), '差异获得焦点');
  await tab('b.txt').click();
  await until(() => inside('.hist-file .cm-content'), '文件重新获得焦点');
});

test('文件编辑器的改动弹窗可以就地提交该块', async () => {
  const r = repo({ 'a.txt': Array.from({ length: 20 }, (_, i) => `l${i}\n`).join('') });
  r.write('a.txt', r.read('a.txt').replace('l2\n', 'two\n').replace('l15\n', 'fifteen\n'));
  await open(r.cwd);
  await page.evaluate(async (root) => (await import('/src/services.ts')).services.openFile({ ref: { kind: 'worktree', root, path: 'a.txt' } }), r.cwd);
  await until(async () => (await page.locator('.ged-lst-bar').count()) === 2, '两处改动');
  await page.locator('.ged-lst-group').first().click();
  await button('Commit This Change…', page.locator('.ged-lst-popup')).click();
  const popup = page.getByRole('dialog', { name: 'Commit This Change' });
  await popup.getByRole('textbox').fill('only two');
  await button('Commit', popup).click();
  await until(() => r.git('log', '-1', '--format=%s') === 'only two', '已提交');
  await popup.waitFor({ state: 'detached' });
  assert.match(r.git('diff', 'HEAD', '-U0'), /-l15\n\+fifteen/);
  assert.doesNotMatch(r.git('diff', 'HEAD', '-U0'), /two/);
  await until(async () => (await page.locator('.ged-lst-bar').count()) === 1, '剩一处改动');
});

test('仓库信息晚于差异载入：HEAD 一侧的标题仍是短哈希，并随提交更新', async () => {
  const r = repo();
  r.write('a.txt', 'local\n');
  r.write('b.txt', 'other\n');
  await open(r.cwd);
  await page.evaluate(async () => (await import('/src/state/project.ts')).useProject.setState({ repos: [] }));
  await openDiff(r);
  await page.evaluate(async () => (await import('/src/state/project.ts')).reloadRepos());
  const title = () => page.locator('.diff-title[data-side=left]').filter({ hasText: r.git('rev-parse', 'HEAD').slice(0, 8) });
  await title().waitFor();
  r.git('commit', '-qm', 'outside', 'b.txt');
  await title().waitFor();
});
