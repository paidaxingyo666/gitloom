// 文件标签的焦点与行状态快捷键、保存冲突、比较两个文件、托管网站链接、Get 的特殊情形。
// node --test tests/e2e/history-files.test.mjs（环境变量同 history.test.mjs）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { call, editor, git, menuItem, mod, openFile, read, repo, root, tabTitle, until, withPage, write } from './history-lib.mjs';

const mac = process.platform === 'darwin';
const jump = 'Control+Alt+Shift+ArrowDown';
const bars = (page) => page.locator('[data-editor-active] .ged-lst-bar').count();
const clipboard = (page) => page.evaluate(() => navigator.clipboard.readText());
/** 带快捷键的菜单项，可访问名里会附带快捷键文字。 */
const item = (page, text) => page.locator('[role=menuitem]').filter({ has: page.getByText(text, { exact: true }) });
const dirty = (page) => page.evaluate(async () => (await import('/src/state/changes.ts')).useChanges.getState().snapshot.changelists.flatMap((l) => l.changes).map((c) => c.path));

describe('文件标签与文件命令', { concurrency: false }, () => {
  it('未改动的文件没有行标记；编辑后出现，撤销后消失', () =>
    withPage(async (page) => {
      await openFile(page, 'package.json');
      await page.waitForTimeout(500);
      assert.equal(await bars(page), 0);
      await page.keyboard.type('x');
      await until(async () => (await bars(page)) === 1, '编辑后出现标记');
      await page.keyboard.press(`${mod}+z`);
      await until(async () => (await bars(page)) === 0, '撤销后标记消失');
    }, ['package.json']));

  it('切换与重新打开标签后可以直接输入', () =>
    withPage(async (page) => {
      const focused = () => page.evaluate(() => document.querySelector('[data-editor-active] .cm-content')?.contains(document.activeElement));
      await openFile(page, 'package.json');
      await openFile(page, 'src/order.ts');
      await until(focused, '新标签得到焦点');
      await call(page, 'openFile', { ref: { kind: 'worktree', root, path: 'package.json' } });
      await until(async () => (await tabTitle(page)) === 'package.json' && (await focused()), '重新打开后得到焦点');
      await page.locator('[data-editor-area] [role=tab]').filter({ hasText: 'order.ts' }).click();
      await until(async () => (await tabTitle(page)) === 'order.ts' && (await focused()), '点击标签后得到焦点');
    }));

  it('行标记弹窗：快捷键复制旧内容、显示该块差异', () =>
    withPage(async (page) => {
      write('src/order.ts', git('show', 'HEAD:src/order.ts').replace('  id: string;', '  id: number;') + '\n');
      await openFile(page, 'src/order.ts');
      await until(async () => (await bars(page)) === 1, '一处改动');
      await editor(page).click({ position: { x: 100, y: 8 } });
      await page.keyboard.press(jump);
      const popup = page.getByRole('dialog', { name: 'Changed Lines' });
      await popup.waitFor();
      await page.keyboard.press(`${mod}+c`);
      await until(async () => (await clipboard(page)).trim() === 'id: string;', '复制的是旧内容');
      if (!(await popup.count())) await page.keyboard.press(jump);
      await page.keyboard.press(`${mod}+d`);
      await until(async () => (await page.locator('[data-editor-area] [role=tab]').count()) === 2, '打开差异标签');
    }, ['src/order.ts']));

  it('混有其他编码字节的文件只读打开并说明原因', () =>
    withPage(async (page) => {
      const bytes = Buffer.concat([Buffer.from('\ufeffhead\n'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('\nlast\n')]);
      fs.writeFileSync(path.join(root, 'package.json'), bytes);
      await openFile(page, 'package.json');
      await page.getByText('contains bytes that are not valid UTF-8').waitFor();
      await page.keyboard.type('x');
      await page.keyboard.press(`${mod}+s`);
      assert.equal((await editor(page).innerText()).includes('x'), false);
      assert.deepEqual(fs.readFileSync(path.join(root, 'package.json')), bytes);
    }, ['package.json']));

  it('外部改动冲突：保存不会覆盖磁盘内容，三种处理都有效', () =>
    withPage(async (page) => {
      write('package.json', 'a\r\nb\r\n');
      await openFile(page, 'package.json');
      await page.keyboard.type('mine');
      write('package.json', 'outside\r\n');
      const load = page.getByText('Load File System Changes');
      await page.keyboard.press(`${mod}+s`);
      await load.waitFor();
      assert.equal(read('package.json'), 'outside\r\n');
      await page.getByText('Show Difference').click();
      await until(async () => (await page.locator('[data-editor-area] [role=tab]').count()) === 2, '差异标签');
      await page.locator('[data-editor-area] [role=tab]').first().click();
      await page.getByText('Keep Memory Changes').click();
      await until(() => read('package.json') === 'minea\r\nb\r\n', '保留内存内容并沿用 CRLF');
      await editor(page).click();
      await page.keyboard.type('Z');
      write('package.json', 'again\r\n');
      await load.click();
      await until(async () => (await editor(page).innerText()).startsWith('again'), '载入磁盘内容');
      assert.equal(read('package.json'), 'again\r\n');
    }, ['package.json']));

  it('文件窗口：比较两个文件，多选复制路径', () =>
    withPage(async (page) => {
      await page.keyboard.press(`${mac ? 'Meta' : 'Alt'}+1`);
      const tree = page.locator('[data-files-tree]');
      const pick = async () => {
        await tree.getByText('package.json', { exact: true }).click();
        await tree.getByText('README.md', { exact: true }).click({ modifiers: [mod] });
      };
      await pick();
      await tree.getByText('README.md', { exact: true }).click({ button: 'right' });
      await item(page, 'Copy Absolute Path').click();
      await until(async () => (await clipboard(page)).split('\n').length === 2, '两个路径各占一行');
      await tree.getByText('README.md', { exact: true }).click({ button: 'right' });
      await item(page, 'Compare Files').click();
      await until(async () => /package\.json vs README\.md|README\.md vs package\.json/.test(await tabTitle(page)), '比较标签');
      await page.keyboard.press(`${mod}+w`);
      await until(async () => (await page.locator('[data-editor-area] [role=tab]').count()) === 0, '标签已关闭');
      await pick();
      await page.keyboard.press(`${mod}+d`);
      await until(async () => (await page.locator('[data-editor-area] [role=tab]').count()) === 1, '快捷键同样比较');
      assert.match(await tabTitle(page), / vs /);
      // 临时比较可以交换两侧。
      const first = () => page.locator('.diff-side-body .ged .cm-content').first().innerText();
      await page.locator('.diff-side-body .ged .cm-content').nth(1).waitFor();
      const left = await first();
      await page.getByRole('button', { name: 'Swap Sides' }).click();
      await until(async () => (await first()) !== left, '两侧已交换');
    }));

  it('在托管网站上打开提交与文件', async () => {
    const url = git('remote', 'get-url', 'origin');
    git('remote', 'set-url', 'origin', 'git@github.com:acme/shop-app.git');
    try {
      await withPage(async (page) => {
        await page.evaluate(() => {
          window.opened = [];
          window.open = (u) => (window.opened.push(u), null);
        });
        const opened = async () => {
          await until(() => page.evaluate(() => window.opened.length > 0), '打开了链接');
          return page.evaluate(() => window.opened.splice(0)[0]);
        };
        const last = git('log', '-1', '--format=%H', '--', 'src/order.ts');
        await call(page, 'openFileHistory', { root, path: 'src/order.ts' });
        const history = page.locator('[data-context=fileHistory]');
        await history.locator('.vl-row').first().click({ button: 'right' });
        await item(page, 'Open on GitHub').click();
        assert.equal(await opened(), `https://github.com/acme/shop-app/commit/${last}`);

        await page.keyboard.press(`${mac ? 'Meta' : 'Alt'}+1`);
        const tree = page.locator('[data-files-tree]');
        await tree.getByText('package.json', { exact: true }).click({ button: 'right' });
        await item(page, 'Git').hover();
        await item(page, 'Open on GitHub').click();
        assert.equal(await opened(), `https://github.com/acme/shop-app/blob/${git('log', '-1', '--format=%H', '--', 'package.json')}/package.json`);
      });
    } finally {
      git('remote', 'set-url', 'origin', url);
    }
  });

  it('普通远程不显示托管网站入口', () =>
    withPage(async (page) => {
      await call(page, 'openFileHistory', { root, path: 'src/order.ts' });
      await page.locator('[data-context=fileHistory] .vl-row').first().click({ button: 'right' });
      await item(page, 'Copy Revision Number').waitFor();
      assert.equal(await page.locator('[role=menuitem]').filter({ hasText: 'Open on' }).count(), 0);
    }));

  it('Get：修订中已删除则删除本地文件，本地已删除则直接取回', () =>
    withPage(async (page) => {
      const head = git('rev-parse', 'HEAD');
      const file = path.join(repo, 'notes/get.txt');
      const commit = (msg) => git('commit', '-qm', msg, '--only', '--', 'notes/get.txt');
      try {
        fs.writeFileSync(file, 'one\r\n');
        git('add', 'notes/get.txt');
        commit('get: add');
        fs.rmSync(file);
        commit('get: remove');
        fs.writeFileSync(file, 'two\n');
        git('add', 'notes/get.txt');
        commit('get: again');
        await call(page, 'openFileHistory', { root, path: 'notes/get.txt' });
        const row = (t) => page.locator('[data-context=fileHistory] .vl-row').filter({ hasText: t });
        await row('get: remove').waitFor();
        await row('get: remove').click({ button: 'right' });
        await menuItem(page, 'Get').click();
        await until(() => !fs.existsSync(file), '本地文件被删除');
        await until(async () => (await dirty(page)).includes('notes/get.txt'), '界面已知道删除');
        await row('get: add').click({ button: 'right' });
        await menuItem(page, 'Get').click();
        await until(() => fs.existsSync(file) && read('notes/get.txt') === 'one\r\n', '逐字节取回，且不再询问');
        assert.equal(await page.getByRole('button', { name: 'Overwrite Modified File(s)' }).count(), 0);
      } finally {
        fs.rmSync(file, { force: true });
        git('update-index', '--force-remove', 'notes/get.txt');
        git('update-ref', 'HEAD', head);
      }
    }));

  it('Get：界面看不到的忽略文件也先确认；确认后写入', () =>
    withPage(async (page) => {
      const head = git('rev-parse', 'HEAD');
      const file = path.join(repo, 'notes/ign.txt');
      const exclude = path.join(repo, '.git/info/exclude');
      const rules = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
      try {
        write('notes/ign.txt', 'old\n');
        git('add', 'notes/ign.txt');
        git('commit', '-qm', 'ign: add', '--only', '--', 'notes/ign.txt');
        git('rm', '-q', 'notes/ign.txt');
        git('commit', '-qm', 'ign: remove', '--only', '--', 'notes/ign.txt');
        fs.writeFileSync(exclude, `${rules}\nnotes/ign.txt\n`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        write('notes/ign.txt', 'PRECIOUS\n');
        await call(page, 'openFileHistory', { root, path: 'notes/ign.txt' });
        const row = page.locator('[data-context=fileHistory] .vl-row').filter({ hasText: 'ign: add' });
        for (const answer of ['Cancel', 'Overwrite Modified File(s)']) {
          await row.click({ button: 'right' });
          await menuItem(page, 'Get').click();
          const b = page.getByRole('button', { name: answer });
          await b.waitFor();
          assert.equal(read('notes/ign.txt'), 'PRECIOUS\n');
          await b.click();
        }
        await until(() => read('notes/ign.txt') === 'old\n', '确认后写入');
      } finally {
        fs.writeFileSync(exclude, rules);
        fs.rmSync(file, { force: true });
        git('update-index', '--force-remove', 'notes/ign.txt');
        git('update-ref', 'HEAD', head);
      }
    }));

  it('Get：旧路径已被另一个文件占用时拒绝并说明', () =>
    withPage(async (page) => {
      const head = git('rev-parse', 'HEAD');
      const [was, now] = ['notes/was.txt', 'notes/now.txt'];
      try {
        write(was, 'old\n');
        git('add', was);
        git('commit', '-qm', 'get: first', '--only', '--', was);
        git('mv', was, now);
        git('commit', '-qm', 'get: moved', '--only', '--', was, now);
        fs.rmSync(path.join(repo, now));
        write(was, 'mine\n');
        await call(page, 'openFileHistory', { root, path: now });
        await page.locator('[data-context=fileHistory] .vl-row').filter({ hasText: 'get: first' }).click({ button: 'right' });
        await menuItem(page, 'Get').click();
        await page.getByText('is already used by another file').first().waitFor();
        assert.equal(read(was), 'mine\n');
      } finally {
        for (const f of [was, now]) {
          fs.rmSync(path.join(repo, f), { force: true });
          git('update-index', '--force-remove', f);
        }
        git('update-ref', 'HEAD', head);
      }
    }));
});
