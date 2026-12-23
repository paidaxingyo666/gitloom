// 搁置：创建、管理、取消搁置与冲突。
// node --test tests/e2e/shelf.test.mjs（GITLOOM_VITE 复用已运行的 vite；GITLOOM_NO_BUILD 跳过后端构建；GITLOOM_SHOTS 指定截图目录）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { F, abs, button, call, change, clip, dialog, env, files, firstLine, git, item, menuItem, mod, project, read, root, row, shelve, shelves, shot, status, tab, toast, until, withPage, write } from './shelf-lib.mjs';

describe('搁置', () => {
  it('对话框：选中的文件回滚到 HEAD，其余保留；取消搁置后还原', () =>
    withPage(
      () => {
        change();
        write('README.md', 'other\n');
        write('src/brand new.ts', 'export {};\n');
      },
      async (page) => {
        const before = read(F);
        await call(page, 'shelve', [item(F), item('src/brand new.ts')]);
        await dialog(page).getByText('2 files').last().waitFor();
        await dialog(page).locator('.cm-content').last().click();
        await page.keyboard.type('My shelf');
        await shot(page, 'shelve-dialog');
        await button(page, 'Shelve Changes').click();
        await row(page, 'My shelf').waitFor();
        assert.equal(git('diff', 'HEAD', '--name-only'), 'README.md');
        assert.ok(!fs.existsSync(abs('src/brand new.ts')));
        // 新条目已选中，直接用快捷键打开取消搁置对话框。
        await row(page, 'My shelf').click();
        await page.keyboard.press(`${mod}+Shift+u`);
        await dialog(page).getByText('order.ts').waitFor();
        await shot(page, 'unshelve-dialog');
        await dialog(page).getByText('Remove successfully applied files from the shelf').click();
        await button(page, 'Unshelve Changes').click();
        await until(() => read(F) === before && fs.existsSync(abs('src/brand new.ts')), 'unshelved');
        await until(async () => (await shelves()).every((l) => l.recycled), 'moved to applied');
      },
    ));

  it('静默搁置按变更列表拆分；仅保存不回滚', () =>
    withPage(change, async (page) => {
      write('README.md', 'other\n');
      await page.evaluate(async () => (await import('/src/state/changes.ts')).reloadChanges(true));
      const { id } = await env.rpc('changes.createList', { project, name: 'Second' });
      await env.rpc('changes.move', { project, items: [item('README.md')], to: id });
      await page.evaluate(async () => (await import('/src/state/changes.ts')).reloadChanges(true));
      await call(page, 'shelveSilently', [item(F), item('README.md')], { keepLocal: true });
      await until(async () => (await shelves()).length === 2, 'two shelves');
      assert.equal(git('diff', 'HEAD', '--name-only'), `README.md\n${F}`);
      await call(page, 'shelveSilently', [item(F), item('README.md')]);
      await toast(page, 'Changes shelved successfully');
      await until(() => status() === '', 'rolled back');
      assert.deepEqual((await shelves()).map((l) => l.description).sort(), ['Changes', 'Changes', 'Second', 'Second']);
      await env.rpc('changes.deleteList', { project, id });
    }));

  it('树：行内重命名、删除、撤销、恢复、彻底删除', () =>
    withPage(change, async (page) => {
      const id = await shelve(page, [F], 'Old name');
      const time = (await shelves())[0].time;
      await tab(page, 'Shelf');
      await row(page, 'Old name').click();
      await page.keyboard.press('F2');
      await page.locator('.shelf-rename').fill('New name');
      await page.keyboard.press('Enter');
      await row(page, 'New name').waitFor();
      await until(async () => (await shelves())[0].description === 'New name', 'renamed');
      await row(page, 'New name').click();
      await page.keyboard.press('Delete');
      await toast(page, "the 'New name' changelist deleted from shelf successfully");
      await until(async () => (await shelves())[0].deleted, 'deleted');
      await page.getByRole('button', { name: 'Undo', exact: true }).or(page.getByText('Undo', { exact: true })).first().click();
      await until(async () => !(await shelves())[0].deleted, 'undone');
      assert.equal((await shelves())[0].time, time);
      await row(page, 'New name').click();
      await page.keyboard.press('Delete');
      await row(page, 'Recently Deleted').dblclick();
      await row(page, 'New name').click({ button: 'right' });
      await shot(page, 'shelf-menu');
      await menuItem(page, 'Restore').click();
      await until(async () => !(await shelves())[0].deleted, 'restored');
      for (let i = 0; i < 2; i++) {
        await until(async () => {
          if (i && !(await row(page, 'New name').isVisible())) await row(page, 'Recently Deleted').dblclick();
          return row(page, 'New name').isVisible();
        }, 'visible');
        await row(page, 'New name').click();
        await page.keyboard.press('Delete');
        await until(async () => (await shelves()).every((l) => l.deleted), 'in trash');
      }
      await until(async () => (await shelves()).length === 0, `purged ${id}`);
    }));

  it('部分文件：静默取消搁置只应用选中文件；复制为补丁可被 git apply', () =>
    withPage(
      () => {
        change();
        write('README.md', 'shelved readme\n');
      },
      async (page) => {
        await shelve(page, [F, 'README.md'], 'Two files');
        await tab(page, 'Shelf');
        await row(page, 'Two files').dblclick();
        await row(page, 'README.md').click();
        await page.keyboard.press(`${mod}+Alt+u`);
        await until(() => read('README.md') === 'shelved readme\n', 'applied one');
        assert.equal(git('diff', 'HEAD', '--name-only'), 'README.md');
        await row(page, 'order.ts').click({ button: 'right' });
        await menuItem(page, 'Copy as Patch to Clipboard').click();
        await toast(page, 'Patch copied to clipboard');
        const file = path.join(env.dir, 'copied.patch');
        fs.writeFileSync(file, await clip(page));
        git('apply', file);
        assert.equal(firstLine(), '// shelved');
      },
    ));

  it('有新改动时三方合并：不重叠自动合并', () =>
    withPage(change, async (page) => {
      await shelve(page, [F], 'Merge me');
      write(F, `${read(F)}// local tail\n`);
      await tab(page, 'Shelf');
      await row(page, 'Merge me').click();
      await page.keyboard.press(`${mod}+Alt+u`);
      await until(() => firstLine() === '// shelved' && read(F).endsWith('// local tail\n'), 'merged');
    }));

  it('差异：文件与基准比较；“与本地比较”以本地为右侧', () =>
    withPage(change, async (page) => {
      await shelve(page, [F], 'With diff');
      write(F, `${read(F)}// only local\n`);
      await tab(page, 'Shelf');
      await row(page, 'With diff').dblclick();
      await row(page, 'order.ts').dblclick();
      const area = page.locator('[data-editor-area]');
      await area.getByText('Shelved version').waitFor();
      await until(async () => (await area.locator('.cm-content').allInnerTexts()).some((t) => t.includes('// shelved')), 'patched side');
      await shot(page, 'shelf-diff');
      await row(page, 'order.ts').click({ button: 'right' });
      await menuItem(page, 'Compare with Local').click();
      await until(async () => (await area.locator('[data-editor-active] .cm-content').last().innerText()).includes('import') && (await area.getByText('Local', { exact: true }).count()) > 0, 'local side');
      await shot(page, 'shelf-diff-local');
    }));

  it('重叠的改动进入合并窗口；放弃时文件与搁置都不变', () =>
    withPage(change, async (page) => {
      await shelve(page, [F], 'Clash');
      write(F, `// mine\n${read(F)}`);
      const mine = read(F);
      await tab(page, 'Shelf');
      await row(page, 'Clash').click();
      await page.keyboard.press(`${mod}+Alt+u`);
      await dialog(page).getByText('Local version').first().waitFor();
      await page.waitForTimeout(400);
      await shot(page, 'unshelve-conflict');
      await button(page, 'Abort…').click();
      await button(page, 'Skip').click();
      await until(async () => !(await dialog(page).count()), 'merge skipped');
      assert.equal(read(F), mine);
      assert.equal((await shelves())[0].recycled, false);
      await row(page, 'Clash').click();
      await page.keyboard.press(`${mod}+Shift+u`);
      await dialog(page).getByText('order.ts').waitFor();
      await dialog(page).getByText('Remove successfully applied files from the shelf').click();
      await button(page, 'Unshelve Changes').click();
      await button(page, 'Accept Right').click();
      await until(() => firstLine() === '// shelved' && !read(F).includes('// mine'), 'accepted theirs');
      await until(async () => (await shelves())[0].recycled, 'marked applied after merge');
    }));

  it('对话框中只搁置部分块', () =>
    withPage(
      () => {
        change();
        write(F, `${read(F)}// tail\n`);
      },
      async (page) => {
        await call(page, 'shelve', [item(F)]);
        await dialog(page).locator('.vl-row', { hasText: 'order.ts' }).dblclick();
        await dialog(page).getByText('// tail').first().waitFor();
        await page.waitForTimeout(500);
        await shot(page, 'shelve-partial');
        await dialog(page).locator('.cm-gutters [role=checkbox]').first().click();
        await dialog(page).getByText('1 of 2 changes').waitFor();
        await button(page, 'Shelve Changes').click();
        await until(async () => (await shelves()).length === 1, 'shelved');
        await until(() => firstLine() === '// shelved' && !read(F).includes('// tail'), 'only the tail is shelved');
      },
    ));

  it('改动拖到搁置标签页即搁置；导入目录中的补丁', () =>
    withPage(change, async (page) => {
      await shelve(page, [F], 'Existing', true);
      await tab(page, 'Shelf');
      const target = await row(page, 'Existing').boundingBox();
      await page.evaluate(async ([root, F, x, y]) => {
        const { beginDrag } = await import('/src/ui/tree/dnd.ts');
        beginDrag({ clientX: 5, clientY: 5 }, () => ({ kind: 'changes', data: [{ root, path: F }], label: '1 file' }));
        window.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y }));
        await new Promise((r) => setTimeout(r, 100));
        window.dispatchEvent(new MouseEvent('mouseup', { clientX: x, clientY: y }));
      }, [root, F, target.x + 20, target.y + 5]);
      await until(() => status() === '', 'shelved by drop');
      const dir = path.join(env.dir, 'patches');
      fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
      const { text } = await env.rpc('shelf.exportPatch', { project, id: (await shelves())[0].id });
      fs.writeFileSync(path.join(dir, 'my_first.patch'), text);
      fs.writeFileSync(path.join(dir, 'sub/second.diff'), text);
      await row(page, 'Existing').click({ button: 'right' });
      await menuItem(page, 'Import Patches…').hover();
      await menuItem(page, 'Directory…').click();
      await dialog(page).getByRole('textbox').fill(dir);
      await page.keyboard.press('Enter');
      await dialog(page).getByText('Found 2 patch files.').waitFor();
      await button(page, 'Yes').click();
      await row(page, 'my first').waitFor();
      await row(page, 'second').waitFor();
    }));

  it('冲突时中止并回滚撤回全部文件，搁置不变；跳过则只留下冲突的文件', () =>
    withPage(
      () => {
        change();
        write('README.md', 'shelved readme\n');
        write('新 dir/it\'s.txt', 'new\n');
      },
      async (page) => {
        const odd = "新 dir/it's.txt";
        await shelve(page, [F, 'README.md', odd], 'Mixed');
        write(F, `// mine\n${read(F)}`);
        await tab(page, 'Shelf');
        const unshelve = async () => {
          await row(page, 'Mixed').click();
          await page.keyboard.press(`${mod}+Shift+u`);
          await dialog(page).getByText('order.ts').waitFor();
          const remove = dialog(page).getByRole('checkbox', { name: 'Remove successfully applied files from the shelf' });
          if (!(await remove.isChecked())) await remove.click();
          await button(page, 'Unshelve Changes').click();
          await button(page, 'Abort…').waitFor();
          assert.equal(read(odd), 'new\n');
          await page.keyboard.press('Escape');
        };
        await unshelve();
        await shot(page, 'abort-patch');
        await button(page, 'Abort and Rollback').click();
        await toast(page, 'Apply patch aborted');
        await until(() => status() === ` M ${F}` && firstLine() === '// mine', 'rolled back');
        assert.ok(!fs.existsSync(path.dirname(abs(odd))));
        const [l] = await shelves();
        assert.deepEqual([l.recycled, l.changes.length], [false, 3]);
        await unshelve();
        await button(page, 'Skip').click();
        await until(async () => (await shelves()).length === 2, 'split into applied and remaining');
        const left = (await shelves()).find((x) => !x.recycled);
        assert.deepEqual(left.changes.map((c) => c.path), [F]);
        assert.equal(read('README.md'), 'shelved readme\n');
      },
    ));

  it('回滚失败可重试；期间又被修改的文件予以保留', { skip: process.platform === 'win32' }, () =>
    withPage(
      () => {
        change();
        write('README.md', 'shelved readme\n');
        write('ro/new.txt', 'new\n');
      },
      async (page) => {
        await shelve(page, [F, 'README.md', 'ro/new.txt'], 'Mixed');
        write(F, `// mine\n${read(F)}`);
        await tab(page, 'Shelf');
        await row(page, 'Mixed').click();
        await page.keyboard.press(`${mod}+Shift+u`);
        await dialog(page).getByText('order.ts').waitFor();
        await button(page, 'Unshelve Changes').click();
        await button(page, 'Abort…').waitFor();
        write('README.md', 'shelved readme\nlater\n');
        fs.chmodSync(abs('ro'), 0o555);
        try {
          await page.keyboard.press('Escape');
          await button(page, 'Abort and Rollback').click();
          await dialog(page).getByText('Not rolled back:').waitFor();
          await dialog(page).getByText('ro/new.txt').waitFor();
          await shot(page, 'rollback-failed');
        } finally {
          fs.chmodSync(abs('ro'), 0o755);
        }
        await button(page, 'Retry').click();
        await toast(page, 'have been modified since then');
        await until(() => !fs.existsSync(abs('ro')), 'rolled back after retry');
        assert.equal(read('README.md'), 'shelved readme\nlater\n');
        assert.equal((await shelves())[0].changes.length, 3);
      },
    ));

  it('更改搁置位置：移动已有搁置，目标不可用时保持原样', () =>
    withPage(change, async (page) => {
      await shelve(page, [F], 'Moved shelf');
      await call(page, 'openSettings', 'shelf');
      const place = page.locator('.shelf-location-field');
      await place.getByText('Current location is').waitFor();
      const open = () => place.getByRole('button').click();
      const submit = async (dir) => {
        await dialog(page).getByText('Custom directory:').click();
        await dialog(page).getByRole('textbox').fill(dir);
        await button(page, 'Change Location').click();
      };
      await open();
      await dialog(page).getByText('Move shelves to the new location').click();
      const bad = abs('README.md');
      await submit(bad);
      await button(page, 'Revert').click();
      assert.equal((await env.rpc('shelf.location', { project })).custom, null);
      const dir = path.join(path.dirname(root), '搁置 目录');
      await open();
      await submit(dir);
      await place.getByText('搁置 目录').waitFor();
      await shot(page, 'shelf-location');
      assert.equal(fs.readdirSync(path.join(dir, fs.readdirSync(dir)[0])).length, 1);
      assert.equal((await shelves())[0].description, 'Moved shelf');
      await env.rpc('shelf.setLocation', { project, dir: null, moveExisting: false });
    }));

  it('多份搁置一起取消到同一个新列表；其中一份冲突时可跳过并继续', () =>
    withPage(
      () => {
        change();
        write('README.md', 'one\n');
        write('b.txt', 'two\n');
      },
      async (page) => {
        await shelve(page, ['README.md'], 'First');
        await shelve(page, [F], 'Second');
        await shelve(page, ['b.txt'], 'Third');
        write(F, `// mine\n${read(F)}`);
        await tab(page, 'Shelf');
        await row(page, 'Third').click();
        await row(page, 'First').click({ modifiers: ['Shift'] });
        await page.keyboard.press(`${mod}+Shift+u`);
        await dialog(page).getByText('Unshelve Changes to Changelist').waitFor();
        await shot(page, 'unshelve-many');
        await dialog(page).getByRole('combobox').or(dialog(page).getByRole('textbox')).first().fill('Joined');
        await button(page, 'Unshelve Changes').click();
        await button(page, 'Abort…').click();
        await button(page, 'Skip').click();
        await until(() => read('README.md') === 'one\n' && fs.existsSync(abs('b.txt')), 'the others are applied');
        await until(async () => {
          const c = await env.rpc('changes.refresh', { project });
          return c.changelists.find((l) => l.name === 'Joined')?.changes.length === 2;
        }, 'moved to the new changelist');
      },
    ));
});
