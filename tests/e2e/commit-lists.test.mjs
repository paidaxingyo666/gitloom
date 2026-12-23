// 变更列表：刷新保留、同文件多列表、冲突横幅、临时列表、搁置拖回、回滚。
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { button, check, commitButton, conflicted, dialog, drag, env, freshDir, menuItem, message, open, page, repo, req, row, settings, shot, snapshot, state, toast, type, until } from './commit-lib.mjs';

const lines = (n, change = {}) => `${Array.from({ length: n }, (_, i) => change[i + 1] ?? `line ${i + 1}`).join('\n')}\n`;
const newList = async (name, items = [], active = false) => {
  const q = await req();
  const { id } = await env.rpc('changes.createList', { ...q, name, comment: '', active });
  if (items.length) await env.rpc('changes.move', { ...q, items, to: id });
  await row(name).waitFor();
  return id;
};
const list = async (name) => (await snapshot()).changelists.find((l) => l.name === name);
const selected = () => page.locator('.cmt-tree [role=treeitem][aria-selected=true]').allInnerTexts();
const treeRows = async () => (await page.locator('.cmt-tree').getByRole('treeitem').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());

/** 用搁置功能的拖动数据，真实鼠标拖到目标行；target 为 null 时放在树的空白处。 */
const dragShelf = async (r, target) => {
  await page.evaluate(async () => {
    const { shelfPayload } = await import('/src/features/shelf/dnd.ts');
    const { beginDrag } = await import('/src/ui/tree/dnd.ts');
    const { rpc } = await import('/src/api/client.ts');
    const project = (await import('/src/state/project.ts')).useProject.getState().project.id;
    const shelf = (await rpc('shelf.list', { project })).find((l) => !l.deleted && !l.recycled);
    beginDrag({ clientX: 200, clientY: 200 }, () => shelfPayload([{ list: shelf }]));
  });
  const box = await (target ?? page.locator('.cmt-tree')).boundingBox();
  await page.mouse.move(210, 210);
  await page.mouse.move(box.x + 80, target ? box.y + 12 : box.y + box.height - 40, { steps: 5 });
  await page.waitForTimeout(100);
  await page.mouse.up();
};

test('C02 刷新后展开、选中与勾选不变；目录分组合并单链', async () => {
  await settings({ changes: { groupByDirectory: true } });
  const r = repo({ 'src/main/java/A.java': 'a\n', 'src/main/java/B.java': 'b\n', 'docs/x.md': 'x\n' });
  for (const f of ['src/main/java/A.java', 'src/main/java/B.java', 'docs/x.md']) r.write(f, 'changed\n');
  await open(r.cwd);
  await row('src\\main\\java').waitFor();
  await check('A.java');
  await row('docs').click();
  await page.keyboard.press('ArrowLeft');
  await row('x.md').waitFor({ state: 'detached' });
  await row('B.java').click();
  r.write('src/main/java/C.java', 'new\n');
  r.git('add', '-N', 'src/main/java/C.java');
  await row('C.java').waitFor();
  assert.equal(await row('x.md').count(), 0, '折叠保留');
  assert.match((await selected()).join(), /B\.java/);
  assert.equal(await state('A.java'), 'true');
  assert.equal(await state('C.java'), 'false', '新改动默认不勾选');
});

test('C05 重命名、移动后缀与图例', async () => {
  const body = lines(20);
  const r = repo({ 'a.txt': body, 'dir/c.txt': `${body}c\n`, 'd.txt': 'd\n' });
  r.git('mv', 'a.txt', 'renamed.txt');
  r.write('sub/keep', '');
  r.git('mv', 'dir/c.txt', 'sub/c.txt');
  r.git('rm', '-q', 'd.txt');
  await open(r.cwd);
  await row('renamed.txt').getByText('- renamed from a.txt').waitFor();
  await row('c.txt').getByText('- moved from ..\\dir').waitFor();
  assert.equal(await page.locator('.cmt-legend').innerText().catch(() => ''), '');
  await check('Changes');
  await until(async () => /1 deleted/.test(await page.locator('.cmt-legend').innerText()) && /2 modified/.test(await page.locator('.cmt-legend').innerText()), '图例');
  await type('moves');
  await commitButton().click();
  await until(() => r.git('log', '-1', '--format=%s') === 'moves');
  assert.equal(r.git('show', '--name-status', '--format=', '-M', 'HEAD').split('\n').filter((l) => l.startsWith('R')).length, 2);
});

test('C09 编辑列表；拖动后选中保留；搁置可拖回列表与空白处', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  r.write('b.txt', 'b2\n');
  await open(r.cwd);
  await newList('Second');
  await drag(row('a.txt'), row('Second'));
  await until(async () => (await list('Second')).changes.length === 1);
  await until(async () => /a\.txt/.test((await selected()).join()), '移动后仍选中');
  await row('Second').click();
  await page.keyboard.press('F2');
  const d = dialog('Edit Changelist');
  await d.getByRole('textbox').first().fill('Renamed list');
  await button('OK', d).click();
  await row('Renamed list').waitFor();
  await page.evaluate(async (root) => {
    const { rpc } = await import('/src/api/client.ts');
    const project = (await import('/src/state/project.ts')).useProject.getState().project.id;
    await rpc('shelf.create', { project, items: [{ root, path: 'b.txt' }], description: 'My shelf', rollback: true });
  }, r.cwd);
  await until(() => r.read('b.txt') === 'b\n', '已搁置');
  // 搁置在另一标签页，拖动中停在 Commit 标签上会切换过去，这里直接用搁置的拖动数据发起。
  await dragShelf(r, row('Renamed list'));
  await until(async () => r.read('b.txt') === 'b2\n' && (await list('Renamed list')).changes.length === 2, '拖回指定列表');
  await env.rpc('shelf.create', { ...(await req()), items: [{ root: r.cwd, path: 'b.txt' }], description: 'My shelf', rollback: true });
  await until(() => r.read('b.txt') === 'b\n');
  await dragShelf(r, null);
  await until(async () => (await list('My shelf'))?.changes[0]?.path === 'b.txt', '空白处新建列表');
});

test('C14 同一文件的块分属两个列表：只提交其中一个；C36 按列表回滚', async () => {
  const r = repo({ 'm.txt': lines(40) });
  r.write('m.txt', lines(40, { 2: 'ONE', 20: 'TWO', 38: 'THREE' }));
  await open(r.cwd);
  const second = await newList('Second');
  const third = await newList('Third');
  const q = { ...(await req()), file: { root: r.cwd, path: 'm.txt' } };
  const { hunks } = await env.rpc('changes.hunks', q);
  await env.rpc('changes.moveHunks', { ...q, hunks: [hunks[1]], to: second });
  await env.rpc('changes.moveHunks', { ...q, hunks: [hunks[2]], to: third });
  await until(async () => (await treeRows()).filter((t) => t.includes('m.txt')).length === 3, '出现在三个列表');
  const files = page.locator('.cmt-tree').getByRole('treeitem').filter({ hasText: 'm.txt' });
  await files.nth(1).locator('.tr-check').click();
  await files.nth(1).getByText('1 of 3 changes').waitFor();
  await type('second only');
  await commitButton().click();
  await until(() => r.git('log', '-1', '--format=%s') === 'second only');
  assert.equal(r.git('show', 'HEAD:m.txt'), lines(40, { 20: 'TWO' }).trimEnd());
  await until(async () => (await treeRows()).filter((t) => t.includes('m.txt')).length === 2);
  await dialog('Remove Empty Changelist').waitFor();
  await page.keyboard.press('Escape');
  await dialog('Remove Empty Changelist').waitFor({ state: 'detached' });
  await files.nth(1).click();
  await page.keyboard.press('Control+Alt+z');
  await button('Rollback', dialog('Rollback Changes')).click();
  await until(() => r.read('m.txt') === lines(40, { 2: 'ONE', 20: 'TWO' }), '只回滚第三个列表的块');
  assert.equal((await list('Changes')).changes.length, 1);
});

test('C13 行级勾选：修改块只勾新增行时提交旧行加新行', async () => {
  const r = repo({ 'm.txt': 'one\ntwo\nthree\n' });
  r.write('m.txt', 'one\nTWO\nthree\n');
  await open(r.cwd);
  await row('m.txt').dblclick();
  await page.locator('.diff-file .cm-content').first().waitFor();
  await page.evaluate(async (root) => {
    const { rpc } = await import('/src/api/client.ts');
    const inc = await import('/src/features/commit/inclusion.ts');
    const project = (await import('/src/state/project.ts')).useProject.getState().project.id;
    const file = { root, path: 'm.txt' };
    const { hunks, workHash } = await rpc('changes.hunks', { project, file });
    const id = (await import('/src/state/changes.ts')).useChanges.getState().snapshot.changelists[0].id;
    inc.setFileSelection(id, file, { base: [], work: [hunks[0].work] }, { hunks, workHash, workText: 'one\nTWO\nthree\n' });
  }, r.cwd);
  await until(async () => (await state('m.txt')) === 'mixed');
  await type('line');
  await commitButton().click();
  await until(() => r.git('log', '-1', '--format=%s') === 'line');
  assert.equal(r.git('show', 'HEAD:m.txt'), 'one\ntwo\nTWO\nthree');
  assert.equal(r.read('m.txt'), 'one\nTWO\nthree\n');
});

test('C45 关闭部分变更列表时，编辑非活动列表的文件出现横幅', async () => {
  await settings({ changes: { partialChangelistsEnabled: false } });
  const r = repo();
  r.write('a.txt', 'a2\n');
  r.write('b.txt', 'b2\n');
  await open(r.cwd);
  await newList('Other', [{ root: r.cwd, path: 'a.txt' }, { root: r.cwd, path: 'b.txt' }]);
  await row('a.txt').dblclick();
  const right = page.locator('.diff-file .cm-content').last();
  await right.waitFor();
  const banner = page.getByText('File from non-active changelist is modified');
  assert.equal(await banner.count(), 0, '仅查看时没有横幅');
  await right.click();
  await page.keyboard.type('edit ');
  await banner.waitFor();
  await shot('c45');
  await button('Move changes').click();
  const d = dialog('Move Changes to Active Changelist');
  await d.getByText('Select current file only').click();
  await button('OK', d).click();
  await until(async () => (await list('Changes')).changes.map((c) => c.path).join() === 'a.txt', '只移动当前文件');
  await banner.waitFor({ state: 'detached' });
  await row('b.txt').dblclick();
  await until(async () => /b2/.test(await page.locator('.diff-file .cm-content').last().innerText()));
  await page.locator('.diff-file .cm-content').last().click();
  await page.keyboard.type('x');
  await banner.waitFor();
  await button('Switch changelist').click();
  await until(async () => (await list('Other')).active);
  await banner.waitFor({ state: 'detached' });
});

/** main 上依次拣选 one、two 都会冲突。 */
function picks() {
  const r = repo({ 'x.txt': 'x\n', 'y.txt': 'y\n', 'z.txt': 'z\n' });
  r.git('checkout', '-q', '-b', 'feature');
  r.write('x.txt', 'x one\n');
  r.write('clean.txt', 'clean\n');
  const one = r.commit('Pick one');
  r.write('y.txt', 'y two\n');
  const two = r.commit('Pick two');
  r.git('checkout', '-q', 'main');
  r.write('x.txt', 'x main\n');
  r.write('y.txt', 'y main\n');
  r.commit('Main');
  r.write('z.txt', 'z local\n');
  return { ...r, one, two };
}

test('拣选冲突：临时变更列表随操作建立与移除，剩余提交只继续一次', async () => {
  await settings({ changes: { createChangelistsAutomatically: true } });
  const r = picks();
  await open(r.cwd);
  await row('z.txt').waitFor();
  await page.evaluate(
    async ([root, ...hashes]) => {
      const { rpc } = await import('/src/api/client.ts');
      const old = window.fetch;
      window.continues = 0;
      window.fetch = (u, o) => {
        if (typeof o?.body === 'string' && o.body.includes('"pick.continue"')) window.continues++;
        return old(u, o);
      };
      void rpc;
      const { services } = await import('/src/services.ts');
      void services.cherryPick(hashes.map((hash) => ({ root, hash })).reverse());
    },
    [r.cwd, r.one, r.two],
  );
  const accept = async (file) => {
    const d = dialog('Conflicts');
    await d.waitFor();
    await d.getByText(file).first().click();
    await d.getByRole('button', { name: 'Accept Theirs' }).click();
    await d.waitFor({ state: 'detached' });
  };
  await until(async () => (await list('Pick one'))?.active, '临时列表已建立并活动');
  await accept('x.txt');
  await until(async () => (await message()) === 'Pick one', '填入提交消息');
  await until(async () => (await list('Pick one')).changes.length === 2, '拣选的改动都在临时列表');
  assert.deepEqual((await list('Changes')).changes.map((c) => c.path), ['z.txt']);
  await shot('pick-list');
  for (const p of ['x.txt', 'clean.txt']) if ((await state(p)) === 'false') await check(p);
  await commitButton().click();
  await until(() => r.git('log', '-1', '--format=%s') === 'Pick one');
  await until(async () => (await list('Pick two'))?.active && !(await list('Pick one')), '换成下一个提交的临时列表');
  assert.equal(await dialog('Conflicts').count(), 1, '只弹出一个冲突框');
  await accept('y.txt');
  await until(async () => (await message()) === 'Pick two');
  await until(async () => (await list('Pick two')).changes.length === 1);
  if ((await state('y.txt')) === 'false') await check('y.txt');
  await commitButton().click();
  await until(() => r.git('log', '--format=%s', '-3') === 'Pick two\nPick one\nMain');
  await until(async () => (await snapshot()).changelists.length === 1 && (await list('Changes')).active, '恢复原活动列表');
  assert.equal(await dialog('Remove Empty Changelist').count(), 0);
  assert.equal(await page.evaluate(() => window.continues), 2);
  assert.deepEqual((await list('Changes')).changes.map((c) => c.path), ['z.txt']);
});

test('C07 双击冲突进入合并；冲突差异为三栏；接受己方', async () => {
  const r = conflicted();
  await open(r.cwd);
  await row('x.txt').click();
  await page.keyboard.press('Control+d');
  await until(async () => (await page.locator('.diff-file .cm-content').count()) === 3, '三栏差异');
  await shot('conflict-diff');
  await row('x.txt').dblclick();
  await until(() => page.getByText('Accept Left').first().isVisible(), '三方合并');
  await page.keyboard.press('Escape');
});

test('多仓库平铺时仓库名不重复；窄面板可用', async () => {
  const base = freshDir('-multi');
  const one = repo({ 'src/deep/a.txt': 'a\n' }, path.join(base, 'one'));
  const two = repo({ 'b.txt': 'b\n' }, path.join(base, 'two'));
  one.write('src/deep/a.txt', 'a2\n');
  two.write('b.txt', 'b2\n');
  await open(base);
  await row('a.txt').waitFor();
  assert.match((await row('a.txt').innerText()).replace(/\s+/g, ' ').trim(), /^a\.txt src\\deep$/);
  await shot('multi');
});

test('C37 右键菜单：未跟踪、改动与列表各自的条目', async () => {
  const r = repo();
  r.write('a.txt', 'a2\n');
  r.write('new.txt', 'n\n');
  r.git('rm', '-q', '--cached', 'b.txt');
  await open(r.cwd);
  const menu = async (name) => {
    await row(name).click({ button: 'right' });
    await menuItem('Refresh').waitFor();
    const items = await page.getByRole('menuitem').allInnerTexts();
    await page.keyboard.press('Escape');
    return items.map((t) => t.split('\n')[0]);
  };
  const change = await menu('a.txt');
  for (const x of ['Commit File…', 'Rollback…', 'Move to Another Changelist…', 'Show Diff', 'Jump to Source', 'Delete…', 'New Changelist…', 'Edit Changelist…', 'Shelve Changes…', 'Git']) assert.ok(change.includes(x), `${x}：${change}`);
  for (const x of ['Add to VCS', 'Delete Changelist', 'Merge…']) assert.ok(!change.includes(x), x);
  assert.ok((await menu('Changes')).includes('Delete Changelist'));
  await row('Unversioned Files').click();
  await page.keyboard.press('ArrowRight');
  const fresh = await menu('new.txt');
  for (const x of ['Add to VCS', 'Add to .gitignore', 'Commit File…']) assert.ok(fresh.includes(x), `${x}：${fresh}`);
  assert.ok(!fresh.includes('Rollback…'));
  await shot('menu');
});

test('T20 写入 .git/info/exclude；末尾无换行时不粘行', async () => {
  await settings({ changes: { showIgnored: true } });
  const r = repo({ 'a.txt': 'a\n' });
  r.write('.git/info/exclude', '*.tmp');
  r.write('带 空格#1.txt', 'x');
  await open(r.cwd);
  await row('Unversioned Files').click();
  await page.keyboard.press('ArrowRight');
  await row('带 空格#1.txt').click({ button: 'right' });
  await menuItem('Add to .gitignore').hover();
  await page.getByRole('menuitem', { name: /info\/exclude/ }).click();
  await row('Ignored Files').waitFor();
  assert.equal(r.read('.git/info/exclude').trimEnd(), '*.tmp\n/带 空格#1.txt');
  await row('Unversioned Files').waitFor({ state: 'detached' });
});
