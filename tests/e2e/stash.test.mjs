// 贮藏，以及创建与应用补丁。
// node --test tests/e2e/stash.test.mjs（GITLOOM_VITE 复用已运行的 vite；GITLOOM_NO_BUILD 跳过后端构建；GITLOOM_SHOTS 指定截图目录）
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { F, abs, applyPatchFile, button, call, change, dialog, env, files, firstLine, git, item, menuItem, mod, read, repo, row, shelfTree, shelve, shelves, shot, status, tab, toast, until, withPage, write } from './shelf-lib.mjs';

describe('贮藏', () => {
  it('对话框：信息、保留索引；与 git stash list 一致；标签页随贮藏出现', () =>
    withPage(change, async (page) => {
      write('README.md', 'staged\n');
      git('add', 'README.md');
      await call(page, 'openStashDialog');
      await dialog(page).locator('.cm-content').click();
      await page.keyboard.type('from dialog');
      await dialog(page).getByText('Keep index').click();
      await shot(page, 'stash-dialog');
      await button(page, 'Create Stash').click();
      await toast(page, 'Files stashed successfully');
      assert.match(git('stash', 'list'), /stash@\{0\}: On .+: from dialog/);
      assert.equal(status(), 'M  README.md');
      await tab(page, 'Stash');
      await row(page, 'from dialog').waitFor();
    }));

  it('文件列表含索引与未跟踪；应用、弹出、快捷键', () =>
    withPage(
      () => {
        change();
        write('README.md', 'staged\n');
        git('add', 'README.md');
        write('note.txt', 'untracked\n');
        git('stash', 'push', '-u', '-m', 'full');
      },
      async (page) => {
        await tab(page, 'Stash');
        await row(page, 'full').click();
        await files(page).getByText('order.ts').waitFor();
        await files(page).getByText('Untracked files').waitFor();
        await files(page).getByText('note.txt').waitFor();
        await files(page).getByText('Index', { exact: true }).waitFor();
        await shot(page, 'stash-tab');
        await row(page, 'full').click();
        await page.keyboard.press(`${mod}+Enter`);
        await toast(page, 'Stash successfully applied');
        await until(() => firstLine() === '// shelved' && fs.existsSync(abs('note.txt')), 'applied');
        assert.equal(git('stash', 'list').split('\n').length, 1);
        git('reset', '-q', '--hard');
        fs.rmSync(abs('note.txt'));
        await page.getByRole('button', { name: 'Pop', exact: true }).click();
        await until(() => git('stash', 'list') === '' && firstLine() === '// shelved', 'popped');
        await page.locator('[data-tool-window="commit"]').getByRole('tab', { name: 'Stash', exact: true }).waitFor({ state: 'detached' });
      },
    ));

  it('Unstash…：恢复索引；在新分支上展开', () =>
    withPage(
      () => {
        write('README.md', 'staged\n');
        git('add', 'README.md');
        change();
        git('stash', 'push', '-m', 'indexed');
      },
      async (page) => {
        const branch = git('branch', '--show-current');
        const open = async () => {
          await tab(page, 'Stash');
          await row(page, 'indexed').click({ button: 'right' });
          await menuItem(page, 'Unstash…').click();
        };
        await open();
        await dialog(page).getByText('Reinstate index').click();
        await shot(page, 'unstash-dialog');
        await button(page, 'Apply Stash').click();
        await until(() => status() === `M  README.md\n M ${F}`, 'index restored');
        git('reset', '-q', '--hard');
        await open();
        await dialog(page).getByRole('textbox').fill('from-stash');
        await button(page, 'Branch').click();
        await until(() => git('branch', '--show-current') === 'from-stash' && git('stash', 'list') === '', 'branch created');
        git('checkout', '-qf', branch);
        git('branch', '-D', 'from-stash');
      },
    ));

  it('冲突时保留贮藏；本地改动会被覆盖时工作区不变', () =>
    withPage(
      () => {
        change();
        git('stash', 'push', '-m', 'clash');
        write(F, `// mine\n${read(F)}`);
      },
      async (page) => {
        const mine = read(F);
        await tab(page, 'Stash');
        await row(page, 'clash').click();
        await page.getByRole('button', { name: 'Pop', exact: true }).click();
        await page.getByRole('button', { name: 'View them' }).or(page.getByText('View them')).first().click();
        await dialog(page).getByText('order.ts').click();
        await shot(page, 'stash-blocked');
        assert.equal(read(F), mine);
        await button(page, 'Rollback…').click();
        await dialog(page).getByText('Rollback Changes').first().waitFor();
        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
        await until(async () => !(await dialog(page).count()), 'dialogs closed');
        git('commit', '-qam', 'mine');
        await page.getByRole('button', { name: 'Pop', exact: true }).click();
        await until(() => git('status', '--porcelain').startsWith('UU'), 'conflict');
        assert.match(git('stash', 'list'), /clash/);
        await dialog(page).getByText('Conflicts during unstashing stash@{0}').waitFor();
        await page.waitForTimeout(300);
        await shot(page, 'stash-conflict');
        git('reset', '-q', '--hard', 'HEAD~1');
      },
    ));

  it('只贮藏所选文件；静默贮藏；删除与清空要确认', () =>
    withPage(
      () => {
        change();
        write('README.md', 'x\n');
      },
      async (page) => {
        await call(page, 'stashFiles', [item(F)]);
        await until(() => git('stash', 'list') && status() === ' M README.md', 'one file stashed');
        await page.evaluate(async () => (await import('/src/actions/registry.ts')).runAction('git.stashSilently'));
        await until(() => status() === '' && git('stash', 'list').split('\n').length === 2, 'all stashed');
        await tab(page, 'Stash');
        await until(async () => (await shelfTree(page).locator('.vl-row').count()) === 2, 'two rows');
        await shelfTree(page).locator('.vl-row').first().click();
        await page.keyboard.press('Delete');
        await dialog(page).getByText('Remove Stash stash@{0}?').last().waitFor();
        await button(page, 'Remove').click();
        await until(() => git('stash', 'list').split('\n').length === 1, 'dropped');
        await until(async () => (await shelfTree(page).locator('.vl-row').count()) === 1, 'one row');
        await shelfTree(page).locator('.vl-row').first().click({ button: 'right' });
        await menuItem(page, 'Clear').click();
        await dialog(page).getByText('This cannot be undone').waitFor();
        await button(page, 'Remove').click();
        await until(() => git('stash', 'list') === '', 'cleared');
      },
    ));

  it('合并标签页：搁置的应用保留、弹出移除', () =>
    withPage(
      () => {
        write('README.md', 'x\n');
        git('stash', 'push', '-m', 'a stash');
        change();
      },
      async (page) => {
        await shelve(page, [F], 'a shelf');
        await tab(page, 'Stashes and Shelves');
        await row(page, 'a stash').waitFor();
        await row(page, 'a shelf').click();
        await files(page).getByText('order.ts').waitFor();
        await shot(page, 'combined');
        await page.getByRole('button', { name: 'Apply', exact: true }).click();
        await until(() => firstLine() === '// shelved', 'applied');
        assert.equal((await shelves())[0].recycled, false);
        git('checkout', F);
        await page.getByRole('button', { name: 'Pop', exact: true }).click();
        await until(async () => firstLine() === '// shelved' && (await shelves())[0].recycled, 'popped');
      },
      { settings: { git: { combinedStashesAndShelves: true } } },
    ));
});

describe('补丁', () => {
  it('保存到文件：反向、基准路径、覆盖确认；可被 git apply', () =>
    withPage(change, async (page) => {
      const file = path.join(env.dir, 'out.patch');
      const create = async () => {
        await call(page, 'createPatch', { kind: 'local', items: [item(F)] }, 'feat: x');
        await dialog(page).getByText('Patch File Settings').waitFor();
        await dialog(page).getByLabel('To file:').last().fill(file);
      };
      await create();
      await shot(page, 'create-patch');
      await button(page, 'OK').click();
      await dialog(page).getByText('Successfully created patch').waitFor();
      await button(page, 'Close').click();
      git('apply', '-R', '--check', file);
      await create();
      await dialog(page).getByText('Reverse patch').click();
      await dialog(page).getByLabel('Base path:').fill(path.join(repo, 'src'));
      await button(page, 'OK').click();
      await dialog(page).getByText('Do you want to overwrite it?').waitFor();
      await button(page, 'Overwrite').click();
      await dialog(page).getByText('Successfully created patch').waitFor();
      await button(page, 'Close').click();
      assert.match(fs.readFileSync(file, 'utf8'), /^diff --git a\/order\.ts b\/order\.ts$/m);
      execFileSync('git', ['apply', '--directory=src', file], { cwd: repo });
      assert.equal(status(), '');
    }));

  it('应用：移除前导目录后找到文件，只应用勾选的文件', () =>
    withPage(change, async (page) => {
      write('README.md', 'patched readme\n');
      const file = path.join(env.dir, 'moved.patch');
      const text = git('diff').replace(/([ab])\/(src\/order\.ts|README\.md)/g, '$1/x/y/$2');
      fs.writeFileSync(file, `${text}\n`);
      git('reset', '-q', '--hard');
      await applyPatchFile(page, file);
      await dialog(page).getByText('order.ts').waitFor();
      await shot(page, 'apply-patch');
      await dialog(page).locator('.vl-row', { hasText: 'README.md' }).first().click();
      await page.keyboard.press('Space');
      await button(page, 'Apply Patch').click();
      await toast(page, 'Patch successfully applied');
      assert.equal(status(), ` M ${F}`);
    }));

  it('缺少基准：映射目录后可应用', () =>
    withPage(change, async (page) => {
      const file = path.join(env.dir, 'missing.patch');
      fs.writeFileSync(file, `${git('diff').replaceAll('order.ts', 'gone.ts')}\n`);
      git('reset', '-q', '--hard');
      await applyPatchFile(page, file);
      await dialog(page).getByText('Missing base', { exact: true }).waitFor();
      assert.ok(await button(page, 'Apply Patch').getAttribute('aria-disabled'));
      await shot(page, 'missing-base');
      await dialog(page).getByText('Select missing base').click();
      await dialog(page).getByRole('textbox').fill(abs(F));
      await page.keyboard.press('Enter');
      await dialog(page).getByText('New base detected').waitFor();
      await dialog(page).locator('.vl-row', { hasText: 'order.ts' }).or(dialog(page).locator('.vl-row', { hasText: 'gone.ts' })).last().dblclick();
      await dialog(page).getByText('After patch').first().waitFor();
      await page.waitForTimeout(400);
      await shot(page, 'patch-preview');
      await page.keyboard.press('Escape');
      await button(page, 'Apply Patch').click();
      await until(() => firstLine() === '// shelved', 'applied to the chosen file');
    }));

  it('映射基准目录；移除全部前导目录与恢复', () =>
    withPage(change, async (page) => {
      const file = path.join(env.dir, 'mapped.patch');
      fs.writeFileSync(file, `${git('diff').replaceAll('src/order.ts', 'lib/deep/order2.ts')}\n`);
      git('reset', '-q', '--hard');
      write('other/lib/deep/order2.ts', read(F));
      write('other/order2.ts', read(F));
      git('add', '-A');
      await applyPatchFile(page, file);
      const line = dialog(page).locator('.vl-row', { hasText: 'order2.ts' });
      await line.first().click();
      const menu = async (name) => {
        await button(page, 'Change Directory Paths').click();
        await menuItem(page, name).click();
      };
      const map = async (dir) => {
        await menu('Map Base Directory…');
        await dialog(page).getByRole('textbox').fill(dir);
        await page.keyboard.press('Enter');
      };
      await map(abs('other'));
      await line.first().click();
      await menu('Remove All Leading Directories');
      await dialog(page).getByText('stripped 2').waitFor();
      await shot(page, 'mapped');
      await button(page, 'Apply Patch').click();
      await until(() => firstLine('other/order2.ts') === '// shelved', 'applied below the mapped directory');
      assert.notEqual(firstLine('other/lib/deep/order2.ts'), '// shelved');
    }));

  it('部分失败可整体回滚；已包含时告知；剪贴板', () =>
    withPage(change, async (page) => {
      const good = git('diff');
      git('reset', '-q', '--hard');
      const file = path.join(env.dir, 'bad.patch');
      // 二进制内容不符：该文件失败，其余成功。
      write('blob.bin', '');
      fs.writeFileSync(abs('blob.bin'), Buffer.from([0, 1, 2]));
      git('add', 'blob.bin');
      git('commit', '-qm', 'bin');
      fs.writeFileSync(abs('blob.bin'), Buffer.from([0, 9, 9, 9]));
      const bad = execFileSync('git', ['diff', '--binary'], { cwd: repo }).toString();
      fs.writeFileSync(abs('blob.bin'), Buffer.from([0, 7]));
      git('commit', '-qam', 'bin2');
      fs.writeFileSync(file, `${good}\n${bad}`);
      await applyPatchFile(page, file);
      await dialog(page).getByText('blob.bin').waitFor();
      await button(page, 'Apply Patch').click();
      await dialog(page).getByText('Patch Applying Partly Failed').last().waitFor();
      await shot(page, 'partly-failed');
      await button(page, 'Rollback').click();
      await toast(page, 'Apply patch aborted');
      assert.equal(status(), '');
      await page.evaluate((t) => navigator.clipboard.writeText(t), `${good}\n`);
      for (const text of ['Patch successfully applied', 'All changes in the specified patch are already contained']) {
        await call(page, 'applyPatch', 'clipboard');
        await dialog(page).getByText('order.ts').waitFor();
        await button(page, 'Apply Patch').click();
        await toast(page, text);
      }
      await page.evaluate(() => navigator.clipboard.writeText('hello'));
      await call(page, 'applyPatch', 'clipboard');
      await toast(page, 'Clipboard content is not a patch');
      git('reset', '-q', '--hard', 'HEAD~2');
    }));

  it('从对话框导入到搁置', () =>
    withPage(change, async (page) => {
      const file = path.join(env.dir, 'to_shelf.patch');
      fs.writeFileSync(file, `${git('diff')}\n`);
      git('reset', '-q', '--hard');
      await applyPatchFile(page, file);
      await dialog(page).getByText('order.ts').waitFor();
      await button(page, 'Import to Shelf').click();
      await row(page, 'to shelf').waitFor();
      assert.equal(status(), '');
    }));
});
