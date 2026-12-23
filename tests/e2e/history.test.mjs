// 文件标签、文件窗口、注解、文件历史、选区历史、比较、按版本浏览。
// node --test tests/e2e/history.test.mjs（可设 GITLOOM_VITE 复用已运行的 vite，GITLOOM_NO_BUILD 跳过后端构建）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { mod, env, root, repo, read, write, git, loaded, withPage, call, openFile, editor, tabTitle, menuItem, until, annotations } from './history-lib.mjs';

describe('文件与历史', { concurrency: false }, () => {
  it('文件树：状态颜色、打开、编辑保存、外部改动', () =>
    withPage(async (page) => {
      await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Alt'}+1`);
      const tree = page.locator('[data-files-tree]');
      await tree.getByText('src', { exact: true }).dblclick();
      await tree.getByText('order.ts', { exact: true }).dblclick();
      await editor(page).getByText('interface').first().waitFor();
      assert.equal(await tabTitle(page), 'order.ts');
      const color = (t) => tree.getByText(t, { exact: true }).evaluate((e) => getComputedStyle(e).color);
      assert.notEqual(await color('order.ts'), await color('httpClient.ts'));

      await editor(page).click();
      await page.keyboard.press(`${mod}+ArrowUp`);
      await page.keyboard.press('Control+Home');
      await page.keyboard.type('// typed\n');
      await page.keyboard.press(`${mod}+s`);
      await until(() => read('src/order.ts').includes('// typed\n'), '保存到磁盘');

      write('src/order.ts', read('src/order.ts').replace('// typed', '// from outside'));
      await editor(page).getByText('// from outside').waitFor();

      // 未保存时又被外部修改：由用户选择。
      await page.keyboard.type('mine ');
      write('src/order.ts', read('src/order.ts').replace('// from outside', '// second'));
      await page.getByText('Load File System Changes').click();
      await editor(page).getByText('// second').waitFor();
      assert.ok(!read('src/order.ts').includes('mine'));
    }, ['src/order.ts']));

  it('行状态：弹出工具条、回滚行、移到其他 changelist', () =>
    withPage(async (page) => {
      await openFile(page, 'src/order.ts');
      const bars = page.locator('[data-editor-active] .ged-lst-group');
      await bars.first().waitFor();
      const count = await page.locator('.ged-lst-bar').count();
      assert.equal(count, git('diff', '-U0', 'HEAD', '--', 'src/order.ts').split('\n').filter((l) => l.startsWith('@@')).length);
      await bars.last().click();
      const popup = page.getByRole('dialog', { name: 'Changed Lines' });
      await popup.getByText('export function isEmpty(').waitFor();
      await popup.getByRole('button', { name: 'Rollback Lines' }).click();
      await page.keyboard.press(`${mod}+s`);
      await until(() => read('src/order.ts').includes('function isEmpty('), '回滚后保存');
      await until(async () => (await page.locator('.ged-lst-bar').count()) === count - 1, '标记减少');

      const { id } = await env.rpc('changes.createList', { project: await page.evaluate(async () => (await import('/src/state/project.ts')).currentProject().id), name: 'Other' });
      await until(() => page.evaluate(async () => (await import('/src/state/changes.ts')).useChanges.getState().snapshot.changelists.length > 1), '新列表');
      await bars.first().click();
      await popup.locator('.link-dropdown').click();
      await menuItem(page, 'Other').click();
      await page.locator('.ged-lst-bar--hollow').first().waitFor();
      const pid = await page.evaluate(async () => (await import('/src/state/project.ts')).currentProject().id);
      const { hunks } = await env.rpc('changes.hunks', { project: pid, file: { root, path: 'src/order.ts' } });
      assert.equal(hunks.filter((h) => h.changelistId === id).length, 1);
      await env.rpc('changes.deleteList', { project: pid, id });
    }, ['src/order.ts']));

  it('行状态：快捷键把所选行移到新 changelist', () =>
    withPage(async (page) => {
      await openFile(page, 'src/order.ts');
      await page.locator('[data-editor-active] .ged-lst-group').first().waitFor();
      await editor(page).getByText('累加每一项的小计').click();
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+M' : 'Alt+Shift+M');
      const dialog = page.getByRole('dialog', { name: 'Move Lines to Another Changelist' });
      await dialog.getByRole('combobox').fill('Moved lines');
      await page.keyboard.press('Enter');
      const pid = await page.evaluate(async () => (await import('/src/state/project.ts')).currentProject().id);
      const list = async () => (await page.evaluate(async () => (await import('/src/state/changes.ts')).useChanges.getState().snapshot.changelists)).find((l) => l.name === 'Moved lines');
      await until(list, '新建列表');
      const { id } = await list();
      const line = read('src/order.ts').split('\n').findIndex((l) => l.includes('累加每一项'));
      let mine = [];
      await until(async () => (mine = (await env.rpc('changes.hunks', { project: pid, file: { root, path: 'src/order.ts' } })).hunks.filter((h) => h.changelistId === id)).length > 0, '移动所选块');
      assert.equal(mine.length, 1);
      assert.ok(mine[0].work[0] <= line && line < mine[0].work[1]);
      await env.rpc('changes.deleteList', { project: pid, id });
    }, ['src/order.ts']));

  it('行状态：取消勾选“纳入提交”只排除该块', () =>
    withPage(async (page) => {
      await openFile(page, 'src/order.ts');
      const bars = page.locator('[data-editor-active] .ged-lst-group');
      await page.evaluate(async (f) => {
        const { setFileSelection } = await import('/src/features/commit/inclusion.ts');
        const list = (await import('/src/state/changes.ts')).useChanges.getState().snapshot.changelists.find((l) => l.active);
        setFileSelection(list.id, f, 'all');
      }, { root, path: 'src/order.ts' });
      await bars.first().click();
      const popup = page.getByRole('dialog', { name: 'Changed Lines' });
      const box = popup.getByRole('checkbox');
      await until(() => box.isChecked(), '初始已勾选');
      await popup.getByText('Include into commit').click();
      await until(async () => !(await box.isChecked()), '取消勾选');
      const items = await page.evaluate(async () => (await import('/src/services.ts')).services.includedItems());
      const item = items.find((i) => i.path === 'src/order.ts');
      const line = read('src/order.ts').split('\n').findIndex((l) => l.includes('累加每一项'));
      assert.ok(item.selection && !item.selection.work.some(([a, b]) => a <= line && line < b));
    }));

  it('暂存模式：按块暂存与取消暂存', () =>
    withPage(async (page) => {
      await env.rpc('app.patchSettings', { patch: { git: { stagingAreaEnabled: true } } });
      try {
        await openFile(page, 'src/order.ts');
        const bars = page.locator('[data-editor-active] .ged-lst-group');
        const popup = page.getByRole('dialog', { name: 'Changed Lines' });
        await bars.first().click();
        await popup.getByRole('button', { name: 'Stage', exact: true }).click();
        await until(() => git('diff', '--cached', '--', 'src/order.ts').includes('累加每一项的小计'), '写入暂存区');
        assert.ok(!git('diff', '--cached', '--', 'src/order.ts').includes('isEmptyOrder'));
        await page.locator('.ged-lst-bar--hollow').waitFor();
        await bars.first().click();
        await popup.getByRole('button', { name: 'Unstage' }).click();
        await until(() => git('diff', '--cached', '--', 'src/order.ts') === '', '取消暂存');
      } finally {
        await env.rpc('app.patchSettings', { patch: { git: { stagingAreaEnabled: false } } });
      }
    }, ['src/order.ts']));

  it('注解：与 git blame -w 一致，本地行为空，选项与上一修订', () =>
    withPage(async (page) => {
      await openFile(page, 'src/order.ts', { annotate: true });
      const gutter = page.locator('[data-editor-active] .ann-gutter');
      await gutter.locator('.ann-cell').first().click({ button: 'right' });
      await menuItem(page, 'View').hover();
      await menuItem(page, 'Revision').click();
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await until(async () => /^[0-9a-f]{8}$/.test((await annotations(page))[1]?.[0] ?? ''), '修订列');

      // 选项保存在设置里，重新打开应用后仍有效。
      await page.waitForTimeout(700);
      await page.reload();
      await loaded(page);
      await openFile(page, 'src/order.ts', { annotate: true });
      await until(async () => /^[0-9a-f]{8}$/.test((await annotations(page))[1]?.[0] ?? ''), '重启后保留修订列');

      // 工作区行 → HEAD 行 → blame 提交。
      const blame = git('blame', '-w', '-s', '-l', 'HEAD', '--', 'src/order.ts').split('\n').map((l) => l.replace('^', '').slice(0, 8));
      const head = git('show', 'HEAD:src/order.ts').split('\n');
      const work = read('src/order.ts').split('\n');
      const expected = {};
      let h = 0;
      work.forEach((l, i) => {
        const at = head.indexOf(l, h);
        const same = at >= 0 && at - h < 3 && l !== '';
        if (same) h = at + 1;
        if (same) expected[i + 1] = blame[at];
      });
      const shown = await annotations(page);
      let checked = 0;
      for (const [n, cells] of Object.entries(shown)) if (expected[n]) (assert.equal(cells[0], expected[n], `第 ${n} 行`), checked++);
      assert.ok(checked > 20, `核对了 ${checked} 行`);
      const localLine = work.findIndex((l) => l.includes('累加每一项')) + 1;
      assert.deepEqual(shown[localLine] ?? [], []);

      // 悬停提示含完整哈希与邮箱。
      await gutter.locator('.ann-cell').first().hover();
      await page.locator('.ann-card').getByText('commit').waitFor();
      assert.match(await page.locator('.ann-card').innerText(), /commit [0-9a-f]{40}[\s\S]*Author: .+@/);

      // 点击注解：日志选中对应提交。
      const target = Object.values(shown)[0][0];
      await gutter.locator('.ann-cell').first().click();
      const subject = git('log', '-1', '--format=%s', target);
      await page.locator('[data-tool-window=git] .tw-tab:not(.tw-tab-hidden) [role=row][aria-selected=true], [data-tool-window=git] .tw-tab:not(.tw-tab-hidden) [role=option][aria-selected=true]').getByText(subject, { exact: true }).waitFor();

      // 注解上一修订：打开对应版本并自动注解。
      const last = git('log', '-1', '--format=%H', '--', 'src/order.ts');
      assert.ok(Object.values(shown).some((c) => c[0] === last.slice(0, 8)));
      await gutter.locator('.ann-cell--last').first().click({ button: 'right' });
      await menuItem(page, 'Annotate Previous Revision').click();
      const prev = git('log', '-2', '--format=%H', '--', 'src/order.ts').split('\n')[1];
      await until(async () => (await tabTitle(page)).trim() === `order.ts (${prev.slice(0, 8)})`, '上一修订标签');
      await page.locator('[data-editor-active] .ann-cell').first().waitFor();
      await page.evaluate(async () => (await import('/src/state/settings.ts')).setUiState('annotate.options', undefined));
      await page.waitForTimeout(600);
    }));

  it('文件历史：跨重命名、每行用当时路径、Get 改回旧路径', () =>
    withPage(async (page) => {
      await openFile(page, 'src/httpClient.ts');
      await editor(page).click({ button: 'right' });
      await menuItem(page, 'Git').hover();
      await menuItem(page, 'Show History').click();
      const table = page.getByRole('grid', { name: 'History: httpClient.ts' }).or(page.getByRole('listbox', { name: 'History: httpClient.ts' }));
      const subjects = git('log', '--follow', '--format=%s', '--', 'src/httpClient.ts').split('\n');
      for (const s of subjects) await table.getByText(s, { exact: true }).waitFor();
      assert.equal(await table.getByRole('row').count(), subjects.length);

      // 最旧的版本在旧路径上。
      const oldest = table.getByText(subjects.at(-1), { exact: true });
      await oldest.click({ button: 'right' });
      await menuItem(page, 'Show File at Revision').click();
      await until(async () => (await tabTitle(page)).startsWith('http.ts ('), '按旧路径打开');

      await oldest.click({ button: 'right' });
      await menuItem(page, 'Get').click();
      await until(() => fs.existsSync(path.join(repo, 'src/http.ts')) && !fs.existsSync(path.join(repo, 'src/httpClient.ts')), '改回历史路径');
      const rev = git('log', '--follow', '--format=%H', '--', 'src/httpClient.ts').split('\n').at(-1);
      assert.equal(read('src/http.ts').trimEnd(), git('show', `${rev}:src/http.ts`));
    }, ['src/httpClient.ts', 'src/http.ts']));

  it('Get：本地有修改时先确认，再写入该修订的内容', () =>
    withPage(async (page) => {
      const before = read('src/order.ts');
      await call(page, 'openFileHistory', { root, path: 'src/order.ts' });
      const row = page.locator('[data-context=fileHistory]').getByText('Initial commit', { exact: true });
      await row.click({ button: 'right' });
      await menuItem(page, 'Get').click();
      await page.getByRole('button', { name: 'Cancel' }).click();
      assert.equal(read('src/order.ts'), before);
      await row.click({ button: 'right' });
      await menuItem(page, 'Get').click();
      await page.getByRole('button', { name: 'Overwrite Modified File(s)' }).click();
      const rev = git('log', '--format=%H', '--', 'src/order.ts').split('\n').at(-1);
      await until(() => read('src/order.ts').trimEnd() === git('show', `${rev}:src/order.ts`), '内容为该修订');
    }, ['src/order.ts']));

  it('文件历史：双击打开差异，All branches 包含其他分支', () =>
    withPage(async (page) => {
      await call(page, 'openFileHistory', { root, path: 'src/order.ts' });
      const table = page.locator('[data-context=fileHistory]');
      const head = git('log', '--format=%s', '--', 'src/order.ts').split('\n');
      await table.getByText(head[0], { exact: true }).dblclick();
      await until(async () => (await tabTitle(page)).startsWith('order.ts ('), '差异标签');
      const all = git('log', '--all', '--format=%s', '--', 'src/order.ts').split('\n').filter((s) => !head.includes(s));
      assert.ok(all.length > 0);
      await table.getByText('Branch: HEAD').click();
      await menuItem(page, 'All branches').click();
      await table.getByText(all[0], { exact: true }).first().waitFor();
      await table.locator('.hist-mine').first().waitFor();
    }));

  it('目录历史打开带路径过滤的日志标签', () =>
    withPage(async (page) => {
      await call(page, 'openFileHistory', { root, path: 'src/pages' }, { isDirectory: true });
      const subject = git('log', '-1', '--format=%s', '--', 'src/pages');
      const other = git('log', '-1', '--format=%s', '--', 'src/order.ts');
      const log = page.locator('[data-tool-window=git]');
      await log.locator('.tw-tab:not(.tw-tab-hidden)').getByText(subject).first().waitFor();
      assert.equal(await log.locator('.tw-tab:not(.tw-tab-hidden)').getByText(other, { exact: true }).count(), 0);
    }));

  it('选区历史：只列出改动过所选行的修订', () =>
    withPage(async (page) => {
      await openFile(page, 'src/order.ts');
      const line = read('src/order.ts').split('\n').findIndex((l) => l.includes('sum += item.price'));
      await call(page, 'openSelectionHistory', { root, path: 'src/order.ts' }, [line, line + 1]);
      const dialog = page.getByRole('dialog', { name: /History for Selection/ });
      const changed = git('log', '--format=%s', '-Gsum \\+= ', '--', 'src/order.ts').split('\n');
      for (const s of changed) await dialog.getByRole('row').getByText(s, { exact: true }).waitFor();
      assert.equal(await dialog.locator('[role=row][aria-selected]').count(), changed.length);
      await dialog.getByText('Changes only').click();
      await dialog.getByText('Local Changes', { exact: true }).first().waitFor();
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
    }));

  it('与分支、标签、修订比较；目标中不存在时提示', () =>
    withPage(async (page) => {
      await call(page, 'compareWithBranch', { root, path: 'src/order.ts' });
      await page.getByPlaceholder('Search for branches and tags').fill('payment');
      await page.keyboard.press('Enter');
      await page.locator('[data-editor-active]').getByText('feature/payment', { exact: true }).first().waitFor();
      await page.locator('[data-editor-active]').getByText('Local', { exact: true }).first().waitFor();

      await call(page, 'compareWithBranch', { root, path: 'src/httpClient.ts' });
      await page.getByPlaceholder('Search for branches and tags').fill('v1.0.0');
      await page.keyboard.press('Enter');
      await page.getByText("File src/httpClient.ts doesn't exist in tag 'v1.0.0'").waitFor();
      await page.keyboard.press('Escape');

      await call(page, 'compareWithBranch', { root, path: 'src' });
      await page.getByPlaceholder('Search for branches and tags').fill('v1.0.0');
      await page.keyboard.press('Enter');
      const tab = page.locator('[data-tool-window=git] .tw-tab:not(.tw-tab-hidden)');
      await tab.getByText('order.ts', { exact: true }).waitFor();
      await tab.getByText('httpClient.ts', { exact: true }).waitFor();

      await call(page, 'compareWithRevision', { root, path: 'src/order.ts' });
      const first = git('log', '-1', '--format=%s', '--', 'src/order.ts');
      await page.getByRole('option').filter({ hasText: first }).click();
      const h = git('log', '-1', '--format=%H', '--', 'src/order.ts').slice(0, 8);
      await page.locator('[data-editor-active]').getByText(h).first().waitFor();
    }));

  it('按版本浏览仓库：懒加载只读树', () =>
    withPage(async (page) => {
      await call(page, 'browseRevision', root, 'v1.0.0');
      const short = git('rev-parse', 'v1.0.0^{commit}').slice(0, 8);
      const files = page.locator('[data-tool-window=files]');
      await files.getByRole('tab', { name: `shop-app at ${short}` }).waitFor();
      const tree = files.locator('.files-tree:not([hidden])');
      await tree.getByText('src', { exact: true }).dblclick();
      await tree.getByText('http.ts', { exact: true }).dblclick();
      await until(async () => (await tabTitle(page)).trim() === `http.ts (${short})`, '只读标签');
      await editor(page).click();
      await page.keyboard.type('x');
      assert.equal(git('status', '--porcelain', 'src/http.ts'), '');
      await page.getByText('File is read-only').waitFor();

      await tree.getByText('order.ts', { exact: true }).click({ button: 'right' });
      await menuItem(page, 'Compare with Local').click();
      await page.locator('[data-editor-active]').getByText('Local', { exact: true }).first().waitFor();
      await page.locator('[data-editor-active]').getByText(short).first().waitFor();
    }));
});
