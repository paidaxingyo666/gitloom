// 三方合并的保存格式、恢复贮藏、补丁冲突、特殊文件与布局。
// 运行：GITLOOM_VITE=http://127.0.0.1:1430 node --test tests/e2e/merge-more.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { BASE, L, MOD, OURS, SHOTS, THEIRS, button, call, close, conflicted, dialog, env, genv, icon, merge, open, repo, result, shot, simple, status, text } from './merge-lib.mjs';

test('CRLF 与无末尾换行保持原样；双方新增以公共行为基准', async () => {
  const crlf = (s) => s.replace(/\n/g, '\r\n').replace(/\r\n$/, '');
  const r = conflicted('crlf', { 'a.txt': crlf(BASE) }, { 'a.txt': crlf(OURS), 'new.txt': L('same', 'mine', 'end') }, { 'a.txt': crlf(THEIRS), 'new.txt': L('same', 'theirs', 'end') });
  const page = await merge(r);
  await button(page, 'All').click();
  await status(page, 'No changes. 1 conflict.');
  await icon(page, 'left', 'accept').click({ modifiers: ['Control'] });
  await button(page, 'Apply').click();
  assert.equal(await result(page), false);
  assert.equal(r.read('a.txt'), crlf(L('one', 'two LEFT', 'three', 'z', 'five', 'six', 'seven', 'eight RIGHT', 'nine')));
  await call(page, 'resolveConflicts', undefined, { file: { root: r.cwd, path: 'new.txt' } });
  await status(page, 'No changes. 1 conflict.');
  assert.equal(await text(page), L('same', 'end'));
  await icon(page, 'left', 'accept').click();
  await icon(page, 'right', 'accept').click();
  await page.keyboard.press(`${MOD}+Enter`);
  assert.equal(await result(page), true);
  assert.equal(r.read('new.txt'), L('same', 'mine', 'theirs', 'end'));
  await close(page);
});

test('恢复贮藏的改动：左侧为用户保存的改动；剩余冲突提醒', async () => {
  const r = repo('stash');
  r.write('a.txt', BASE);
  r.commit('base');
  r.write('a.txt', OURS);
  r.git('stash');
  r.write('a.txt', THEIRS);
  r.commit('newer');
  r.tryGit('stash', 'pop');
  const page = await open(r);
  await call(page, 'resolveConflicts', undefined, { reversed: true });
  await button(page, 'Merge…').click();
  await page.getByText('Your uncommitted changes', { exact: true }).waitFor();
  await status(page, '2 changes. 1 conflict.');
  assert.equal(await text(page, 'left'), OURS);
  await page.keyboard.press('Escape');
  await dialog(page, /Merge Revisions/).waitFor({ state: 'detached' });
  await button(dialog(page, 'Conflicts').locator('.dlg-footer'), 'Close').click();
  assert.equal(await result(page), false);
  await page.getByText('There are pending unresolved conflicts.').first().waitFor();
  await page.getByText('Resolve…', { exact: true }).first().click();
  await button(dialog(page, 'Conflicts'), 'Accept Yours').click();
  await dialog(page, 'Conflicts').waitFor({ state: 'detached' });
  assert.equal(r.read('a.txt'), OURS);
  await close(page);
});

test('关闭对话框后可从变更视图的横幅与冲突节点继续解决', async () => {
  const r = conflicted('panel', { 'a.txt': BASE, 'b.txt': BASE }, { 'a.txt': OURS, 'b.txt': OURS }, { 'a.txt': THEIRS, 'b.txt': THEIRS });
  const page = await open(r);
  const panel = page.locator('[data-tool-window="commit"]');
  for (const entry of [panel.getByText('Resolve…', { exact: true }), panel.getByText('Resolve', { exact: true })]) {
    await entry.click();
    await button(dialog(page, 'Conflicts').locator('.dlg-footer'), 'Close').click();
    await dialog(page, 'Conflicts').waitFor({ state: 'detached' });
  }
  await panel.getByText('Resolve', { exact: true }).click();
  const rows = dialog(page, 'Conflicts').locator('.vl-row');
  await rows.first().click();
  await rows.last().click({ modifiers: ['Shift'] });
  await button(dialog(page, 'Conflicts'), 'Accept Theirs').click();
  await dialog(page, 'Conflicts').waitFor({ state: 'detached' });
  assert.deepEqual([r.read('a.txt'), r.read('b.txt')], [THEIRS, THEIRS]);
  await panel.getByText('Resolve', { exact: true }).waitFor({ state: 'detached' });
  await close(page);
});

test('冲突在别处解决后提示失效，可恢复文件', async () => {
  const r = simple('outdated');
  const marked = r.read('a.txt');
  const page = await merge(r);
  r.write('a.txt', 'resolved elsewhere\n');
  r.git('add', 'a.txt');
  await page.evaluate(async () => (await import('/src/state/changes.ts')).reloadChanges(true));
  await page.getByText('Conflict is not valid and no longer can be resolved.').waitFor();
  await shot(page, 'outdated-dark');
  await page.getByText('Abort Resolve').click();
  await button(page, 'Restore').click();
  await dialog(page, /Merge Revisions/).waitFor({ state: 'detached' });
  assert.equal(r.read('a.txt'), marked);
  await close(page);
});

test('补丁冲突：应用写入工作区，缺少基准时合成，中止回滚已写入的文件', async () => {
  const r = repo('patch');
  r.write('a.txt', OURS);
  r.write('b.txt', L('h', 'local', 't'));
  r.commit('base');
  const page = await open(r);
  const titles = { left: 'Local version', right: 'Patched version' };
  const conflicts = [
    { root: r.cwd, path: 'a.txt', local: OURS, base: BASE, patched: THEIRS },
    { root: r.cwd, path: 'b.txt', local: L('h', 'local', 't'), base: null, patched: L('h', 'patch', 't') },
  ];
  await call(page, 'resolvePatchConflicts', conflicts, titles);
  await page.getByText('Patched version').waitFor();
  await status(page, '2 changes. 1 conflict.');
  await button(page, 'All').click();
  await icon(page, 'right', 'accept').click({ modifiers: ['Control'] });
  await button(page, 'Apply').click();
  await dialog(page, 'Patch Conflict for b.txt').waitFor();
  await status(page, 'No changes. 1 conflict.');
  assert.equal(await text(page), L('h', 't'));
  assert.equal(r.read('a.txt'), L('one', 'two LEFT', 'three', 'y', 'five', 'six', 'seven', 'eight RIGHT', 'nine'));
  await page.keyboard.press('Escape');
  await page.getByText('Abort and Rollback applying patch or Skip this file?').waitFor();
  await button(page, 'Continue Resolve').click();
  await button(page, 'Abort…').click();
  await button(page, 'Abort and Rollback').click();
  assert.equal(await result(page), 'rollback');
  assert.equal(r.read('a.txt'), OURS);
  await call(page, 'resolvePatchConflicts', conflicts.slice(1), titles);
  await status(page, 'No changes. 1 conflict.');
  await button(page, 'Accept Right').click();
  assert.equal(await result(page), 'resolved');
  assert.equal(r.read('b.txt'), L('h', 'patch', 't'));
  // 跳过一个继续下一个；开始时不存在的文件在回滚时删除。
  const gone = { root: r.cwd, path: 'gone.txt', local: 'x\n', base: 'y\n', patched: 'z\n' };
  r.write('a.txt', OURS);
  await call(page, 'resolvePatchConflicts', [conflicts[0], gone, conflicts[1]], titles);
  await status(page, '2 changes. 1 conflict.');
  await button(page, 'Abort…').click();
  await button(page, 'Skip').click();
  await dialog(page, 'Patch Conflict for gone.txt').waitFor();
  await button(page, 'Accept Right').click();
  await dialog(page, 'Patch Conflict for b.txt').waitFor();
  assert.equal(r.read('gone.txt'), 'z\n');
  await page.keyboard.press('Escape');
  await button(page, 'Abort and Rollback').click();
  assert.equal(await result(page), 'rollback');
  assert.ok(!fs.existsSync(path.join(r.cwd, 'gone.txt')));
  assert.equal(r.read('a.txt'), OURS);
  await close(page);
});

test('浅色与中文；macOS 按钮顺序', { skip: !SHOTS }, async () => {
  const long = Array.from({ length: 120 }, (_, i) => `const value${i} = compute(${i}, 'item ${i}');`);
  const edit = (m) => long.map((l, i) => m[i] ?? l).join('\n') + '\n';
  const r = conflicted(
    'light',
    { 'src/a.ts': edit({}) },
    { 'src/a.ts': edit({ 4: "const value4 = compute(4, 'left');\nconst extra = true;", 30: "const value30 = compute(30, 'mine');", 60: "const value60 = compute(60, 'only left');" }) },
    { 'src/a.ts': edit({ 12: '// right', 30: "const value30 = computeAll(30, 'item 30');", 90: '// removed\n// two' }) },
  );
  const page = await open(r, { locale: 'zh-CN', platform: 'macos', theme: 'light' });
  await call(page, 'resolveConflicts');
  await button(page, '合并…').waitFor();
  await page.getByText('正在将分支 feature 合并到分支 main').waitFor();
  await shot(page, 'conflicts-light');
  await button(page, '合并…').click();
  await status(page, '4 处变更，1 处冲突');
  await shot(page, 'merge-light');
  await button(page, '全部').click();
  await shot(page, 'merge-applied-light');
  await close(page);
});

test('符号链接与子模块只能整体取舍；多个仓库按根目录分组', async () => {
  const parent = path.join(env.dir, 'repos', `${process.pid}-multi`);
  const fill = (name) => {
    const cwd = path.join(parent, name);
    fs.mkdirSync(cwd, { recursive: true });
    const git = (...a) => execFileSync('git', a, { cwd, env: genv, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trimEnd();
    const put = (n) => {
      fs.writeFileSync(path.join(cwd, 'a.txt'), `${n}\n`);
      fs.rmSync(path.join(cwd, 'link'), { force: true });
      fs.symlinkSync(`target-${n}`, path.join(cwd, 'link'));
      git('add', 'a.txt', 'link');
      git('update-index', '--add', '--cacheinfo', `160000,${String(n).repeat(40)},sub`);
      git('commit', '-q', '-m', `c${n}`);
    };
    git('init', '-q');
    fs.mkdirSync(path.join(cwd, 'sub'));
    put(1);
    git('checkout', '-q', '-b', 'feature');
    put(2);
    git('checkout', '-q', 'main');
    put(3);
    try {
      git('merge', 'feature');
    } catch {
      // 预期以冲突结束。
    }
    return { cwd, git, unmerged: () => git('diff', '--name-only', '--diff-filter=U') };
  };
  const one = fill('one');
  const two = fill('two');
  const page = await open({ cwd: parent });
  await call(page, 'resolveConflicts');
  const list = dialog(page, 'Conflicts');
  const rows = list.locator('.vl-row');
  await rows.filter({ hasText: 'link' }).first().waitFor();
  await shot(page, 'conflicts-multi-dark');
  assert.equal(await rows.filter({ hasText: 'link' }).count(), 2);
  await rows.filter({ hasText: 'link' }).first().dblclick();
  await page.getByText(/is a symbolic link or a submodule and cannot be merged/).waitFor();
  await page.keyboard.press('Escape');
  await rows.first().click();
  await page.keyboard.press(`${MOD}+a`);
  await button(list, 'Accept Theirs').click();
  assert.equal(await result(page), true);
  for (const r of [one, two]) {
    assert.equal(r.unmerged(), '');
    assert.equal(fs.readlinkSync(path.join(r.cwd, 'link')), 'target-2');
    assert.match(r.git('ls-files', '-s', 'sub'), /^160000 2{40} 0/);
  }
  await close(page);
});

test('大文件与窄窗口：全部应用保持流畅，工具栏不溢出；比较内容', async () => {
  const lines = Array.from({ length: 20000 }, (_, i) => `line ${i} content`);
  const edit = (at, tag) => lines.map((l, i) => (i % 40 === at ? `${l} ${tag}` : l)).join('\n') + '\n';
  const r = conflicted('large', { 'a.txt': edit(-1) }, { 'a.txt': edit(5, 'L') }, { 'a.txt': edit(25, 'R').replace('line 45 content', 'line 45 theirs') });
  const page = await open(r);
  await page.setViewportSize({ width: 900, height: 620 });
  await call(page, 'resolveConflicts', undefined, { file: { root: r.cwd, path: 'a.txt' } });
  await status(page, '999 changes. 1 conflict.');
  await shot(page, 'merge-narrow-dark');
  const box = await page.locator('.mrg-toolbar').evaluate((d) => ({ inner: d.scrollWidth, outer: d.clientWidth }));
  assert.ok(box.inner <= box.outer + 1, JSON.stringify(box));
  await page.getByTestId('merge-base').locator('.cm-line').last().click();
  await page.locator('.mrg-done').waitFor({ state: 'detached' });
  const t0 = Date.now();
  await page.evaluate(async () => (await import('/src/actions/registry.ts')).runAction('merge.applyAll'));
  await status(page, 'No changes. 1 conflict.');
  assert.ok(Date.now() - t0 < 3000, `应用 999 处用时 ${Date.now() - t0} ms`);
  await page.keyboard.press(`${MOD}+z`);
  await status(page, '999 changes. 1 conflict.');
  console.log('apply+undo', Date.now() - t0);
  await page.locator('.mrg-dialog').getByRole('button', { name: /Compare/ }).click();
  await page.getByRole('menuitem').first().click();
  await page.getByRole('dialog').nth(1).waitFor();
  await shot(page, 'merge-compare-dark');
  await close(page);
});

test('刷新期间仍可关闭冲突对话框；相同请求共用窗口，不同请求依次打开', async () => {
  const r = simple('close-race');
  const page = await open(r);
  await call(page, 'resolveConflicts');
  await dialog(page, 'Conflicts').waitFor();
  await page.evaluate(async () => {
    const { services } = await import('/src/services.ts');
    window.done = [];
    void services.resolveConflicts().then(() => window.done.push('same'));
    void services.resolveConflicts(undefined, { reversed: true }).then(() => window.done.push('other'));
  });
  // 让合并窗口关闭之后的刷新停住。
  let release;
  const gate = new Promise((r) => (release = r));
  await page.route('**/rpc', async (route) => {
    if (route.request().postData()?.includes('conflict.list')) await gate;
    await route.continue();
  });
  await button(page, 'Merge…').click();
  await dialog(page, /Merge Revisions/).waitFor();
  await page.keyboard.press('Escape');
  await dialog(page, /Merge Revisions/).waitFor({ state: 'detached' });
  await button(dialog(page, 'Conflicts').locator('.dlg-footer'), 'Close').click();
  await dialog(page, 'Conflicts').waitFor({ state: 'detached' });
  release();
  assert.equal(await result(page), false);
  // 方向不同的请求随后打开自己的窗口，而不是沿用前一个的结果。
  await dialog(page, 'Conflicts').waitFor();
  assert.deepEqual(await page.evaluate(() => window.done), ['same']);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.done.length === 2);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await close(page);
});

test('视图：栏宽拖动、软换行、折叠与展开、查找框中的撤销不影响正文', async () => {
  const lines = (m) => L(...Array.from({ length: 80 }, (_, i) => m[i] ?? `line ${i} ${'wide '.repeat(40)}`));
  const r = conflicted('view', { 'a.txt': lines({}) }, { 'a.txt': lines({ 5: 'LEFT' }) }, { 'a.txt': lines({ 5: 'RIGHT', 60: 'more' }) });
  const page = await merge(r);
  const width = (p) => page.getByTestId(`merge-${p}`).evaluate((e) => e.offsetWidth);
  const [l, b] = [await width('left'), await width('base')];
  const bar = await page.locator('.mrg-divider-1').boundingBox();
  await page.mouse.move(bar.x + bar.width / 2, bar.y + 300);
  await page.mouse.down();
  await page.mouse.move(bar.x + bar.width / 2 + 120, bar.y + 300, { steps: 4 });
  await page.mouse.up();
  assert.ok(Math.abs((await width('left')) - l - 120) < 3 && Math.abs(b - (await width('base')) - 120) < 3);
  const height = () => page.getByTestId('merge-left').locator('.cm-content').evaluate((e) => e.offsetHeight);
  const before = await height();
  const settings = async (name) => {
    await button(page, 'Settings').click();
    await page.getByRole('menuitemcheckbox', { name }).or(page.getByRole('menuitem', { name })).first().click();
  };
  await settings(/Soft.?Wrap/i);
  await page.waitForFunction((h) => document.querySelector('[data-testid=merge-left] .cm-content').offsetHeight > h, before);
  await shot(page, 'merge-softwrap');
  await page.keyboard.press('F7');
  await page.waitForTimeout(300);
  await settings(/Soft.?Wrap/i);
  await button(page, 'Collapse Unchanged Fragments').click();
  await page.waitForFunction((h) => document.querySelector('[data-testid=merge-left] .cm-content').offsetHeight < h, before);
  await shot(page, 'merge-collapsed');
  await button(page, 'Collapse Unchanged Fragments').click();
  await page.waitForFunction((h) => document.querySelector('[data-testid=merge-left] .cm-content').offsetHeight >= h - 1, before);
  // 查找框里的撤销只作用于输入框。
  await icon(page, 'left', 'accept').click({ modifiers: ['Control'] });
  await status(page, '1 change. No conflicts.');
  await page.getByTestId('merge-base').locator('.cm-content').focus();
  await page.keyboard.press(`${MOD}+f`);
  const find = page.getByTestId('merge-base').locator('.ged-find-input').first();
  await find.fill('more');
  await find.press(`${MOD}+z`);
  await status(page, '1 change. No conflicts.');
  await shot(page, 'merge-find');
  await page.keyboard.press('Escape');
  await dialog(page, /Merge Revisions/).waitFor();
  await page.keyboard.press(`${MOD}+z`);
  await status(page, '1 change. 1 conflict.');
  await close(page);
});

test('编码无法表示时改用 UTF-8；合并期间文件被改过时确认覆盖', async () => {
  const latin = (r, t) => fs.writeFileSync(path.join(r.cwd, 'a.txt'), Buffer.from(t, 'latin1'));
  const r = simple('encoding');
  latin(r, r.read('a.txt') + 'caf\u00e9 d\u00e9j\u00e0 vu\n');
  const page = await merge(r);
  await button(page, 'All').click();
  await icon(page, 'left', 'accept').click({ modifiers: ['Control'] });
  await page.getByText('All changes have been processed').waitFor();
  await page.getByTestId('merge-base').locator('.cm-line').last().click();
  await page.locator('.mrg-done').waitFor({ state: 'detached' });
  await page.keyboard.type('\u4e2d\u6587 ');
  r.write('a.txt', 'edited outside \u00e9\n');
  latin(r, 'edited outside \u00e9\n');
  await button(page, 'Apply').click();
  // 两个确认的先后由后端检查顺序决定。
  const seen = new Set();
  while (seen.size < 2) {
    const ok = button(page, 'Overwrite').or(button(page, 'Save in UTF-8'));
    await ok.waitFor();
    const name = await ok.textContent();
    seen.add(name);
    await shot(page, `save-${name.replace(/\W/g, '')}`);
    await ok.click();
    await button(page, name).waitFor({ state: 'detached' });
  }
  assert.equal(await result(page), true);
  assert.match(r.read('a.txt'), /\u4e2d\u6587/);
  assert.equal(r.unmerged(), '');
  await close(page);
});
