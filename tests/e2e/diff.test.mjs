// 差异查看器：编辑写回、导航、部分提交与暂存。
// node --test tests/e2e/diff.test.mjs（环境变量见 diff-lib.mjs）
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { commitAs, mac, mod, repo, read, write, git, show, lines, until, withPage, openLocal, editor, status, settled, gutter, clickGutter, caret, title, shot, three, threeChanges } from './diff-lib.mjs';

it('并排：还原一处差异写盘，一次撤销恢复；Ctrl 点击改为追加', () =>
  withPage(threeChanges, async (page) => {
    await openLocal(page, 'a.txt');
    await settled(page, '3 differences');
    await clickGutter(page, 'left', 'line 5', 'diff-g-arrow');
    await until(() => read('a.txt') === three().replace('line five', 'line 5'), 'reverted on disk');
    await settled(page, '2 differences');
    await editor(page, 'right').locator('.cm-content').press(`${mod}+z`);
    await until(() => read('a.txt') === three(), 'undone on disk');
    await settled(page, '3 differences');
    const arrow = await (await until(() => gutter(page, 'left', 'line 5', 'diff-g-arrow'), 'arrow')).boundingBox();
    await page.keyboard.down('Control');
    await editor(page, 'left').locator('[aria-label=Append]').first().waitFor();
    await page.mouse.click(arrow.x + arrow.width / 2, arrow.y + arrow.height / 2);
    await page.keyboard.up('Control');
    await until(() => read('a.txt') === three().replace('line five\n', 'line five\nline 5\n'), 'appended on disk');
  }));

it('编辑工作区一侧自动保存，保留 CRLF；外部改动刷新并保留光标位置', () =>
  withPage(
    () => {
      write('w.txt', lines(60).replaceAll('\n', '\r\n'));
      git('add', '-A');
      git('commit', '-qm', 'w');
      write('w.txt', lines(60, (i) => (i === 30 ? 'changed' : `line ${i}`)).replaceAll('\n', '\r\n'));
    },
    async (page) => {
      await openLocal(page, 'w.txt');
      await settled(page, '1 difference');
      const right = editor(page, 'right');
      await right.locator('.cm-line', { hasText: 'changed' }).click();
      await page.keyboard.press('End');
      await page.keyboard.type(' twice');
      await until(() => read('w.txt').includes('changed twice\r\nline 31\r\n'), 'saved with CRLF');
      assert.equal(read('w.txt').replaceAll('\r\n', '').includes('\n'), false);
      write('w.txt', `top\r\n${read('w.txt')}`);
      await settled(page, '2 differences');
      await until(async () => (await caret(page)).line === 30, 'caret follows its line');
    },
  ));

it('未保存的编辑遇到外部改动时提示并可选择', () =>
  withPage(threeChanges, async (page) => {
    await openLocal(page, 'a.txt');
    await settled(page, '3 differences');
    // 在保存延迟之内改写磁盘，制造冲突。
    await editor(page, 'right').locator('.cm-line', { hasText: 'line five' }).click();
    await page.keyboard.type('x');
    write('a.txt', 'from outside\n');
    const banner = page.getByText('The file was changed on disk');
    await banner.waitFor();
    assert.equal(read('a.txt'), 'from outside\n');
    await page.getByText('Load File System Changes').click();
    await editor(page, 'right').locator('.cm-line', { hasText: 'from outside' }).waitFor();
    await banner.waitFor({ state: 'detached' });
  }));

it('F7 逐处导航，到末尾先提示再换文件；Shift+F7 回到上一文件末处', () =>
  withPage(
    () => {
      threeChanges();
      write('b.txt', lines(9));
      git('add', 'b.txt');
      git('commit', '-qm', 'b');
      write('b.txt', lines(9, (i) => (i === 3 || i === 8 ? `new ${i}` : `line ${i}`)));
    },
    async (page) => {
      await openLocal(page, 'a.txt');
      await settled(page, '3 differences');
      assert.equal((await caret(page)).line, 4);
      await page.keyboard.press('F7');
      await until(async () => (await caret(page)).line === 20, 'second change');
      await page.keyboard.press('F7');
      const last = await until(async () => { const l = (await caret(page)).line; return l > 20 && l; }, 'third change');
      await page.keyboard.press('F7');
      await page.getByText('Press again to go to the next file').waitFor();
      await shot(page, 'hint');
      assert.equal((await caret(page)).line, last);
      await page.keyboard.press('F7');
      await settled(page, '2 differences');
      await until(async () => (await caret(page)).line === 2, 'first change of b.txt');
      await page.keyboard.press('Shift+F7');
      await page.getByText('Press again to go to the previous file').waitFor();
      await page.keyboard.press('Shift+F7');
      await settled(page, '3 differences');
      await until(async () => (await caret(page)).line === last, 'last change of a.txt');
      await page.keyboard.press(mac ? 'Control+Shift+ArrowRight' : 'Alt+Shift+ArrowRight');
      await settled(page, '2 differences');
      await page.locator('[data-diff-files]').click();
      await page.keyboard.type('a.txt');
      await page.keyboard.press('Enter');
      await settled(page, '3 differences');
    },
  ));

it('块与行级包含：取消的部分不进入提交', () =>
  withPage(
    () => {
      write('p.txt', lines(30));
      git('add', '-A');
      git('commit', '-qm', 'p');
      write('p.txt', lines(30, (i) => (i === 3 ? 'three' : i === 20 ? 'twenty\nextra 1\nextra 2' : `line ${i}`)));
    },
    async (page) => {
      await openLocal(page, 'p.txt');
      await settled(page, '2 differences');
      const total = page.locator('.diff-title[data-side=right] [role=checkbox], .diff-title[data-side=right] input').first();
      if ((await total.getAttribute('aria-checked')) !== 'true' && !(await total.isChecked().catch(() => false))) await total.click();
      await clickGutter(page, 'right', 'three', 'diff-g-check');
      await settled(page, '2 differences, 1 included');
      // 悬停出现单行复选框，点击后该块按行勾选。
      const cell = await until(() => gutter(page, 'right', 'extra 1', 'diff-g-check'), 'line checkbox');
      await cell.hover();
      await (await gutter(page, 'right', 'extra 1', 'diff-g-check')).locator('.ged-icon').click();
      await until(async () => (await gutter(page, 'right', 'extra 2', 'diff-g-check'))?.locator('.ged-icon').count(), 'per-line checkboxes');
      await shot(page, 'partial-lines');
      await commitAs(page, 'partial');
      await until(() => git('log', '-1', '--format=%s') === 'partial', 'committed');
      assert.equal(`${show('HEAD:p.txt')}\n`, lines(30, (i) => (i === 20 ? 'twenty\nextra 2' : `line ${i}`)));
      assert.match(read('p.txt'), /three\n[^]*twenty\nextra 1\nextra 2\n/);
    },
  ));

it('统一查看器：编辑、还原与撤销都作用于工作区文件', () =>
  withPage(
    threeChanges,
    async (page) => {
      await openLocal(page, 'a.txt');
      await settled(page, '3 differences');
      const body = page.locator('.diff-unified-body');
      await body.locator('.cm-line', { hasText: 'line five' }).click();
      await page.keyboard.press('End');
      await page.keyboard.type('!!');
      await until(() => read('a.txt') === three().replace('line five', 'line five!!'), 'typed');
      await page.keyboard.press(`${mod}+z`);
      await until(() => read('a.txt') === three(), 'undone');
      await page.keyboard.press(`${mod}+Shift+z`);
      await until(() => read('a.txt').includes('line five!!'), 'redone');
      // 已删除的行不可编辑。
      await body.locator('.cm-line', { hasText: /^line 5$/ }).click();
      await page.keyboard.type('zzz');
      await page.waitForTimeout(400);
      assert.ok(!read('a.txt').includes('zzz'));
      await body.locator('.cm-gutters .ged-cell[role=button]').first().click();
      await until(() => read('a.txt') === three().replace('line five', 'line 5'), 'reverted');
      await settled(page, '2 differences');
      await shot(page, 'unified');
    },
    { settings: { diff: { viewer: 'unified' } } },
  ));

it('暂存区：按块取消暂存、暂存与还原', () =>
  withPage(
    () => {
      write('st.txt', lines(30));
      git('add', '-A');
      git('commit', '-qm', 'st');
      write('st.txt', lines(30, (i) => (i === 5 ? 'staged' : `line ${i}`)));
      git('add', 'st.txt');
      write('st.txt', lines(30, (i) => (i === 5 ? 'staged' : i === 15 ? 'fifteen' : i === 25 ? 'twentyfive' : `line ${i}`)));
    },
    async (page) => {
      const open = (fn, key) =>
        page.evaluate(
          async ([fn, key, root]) => {
            const r = await import('/src/features/diff/request.ts');
            (await import('/src/services.ts')).services.openDiff({ key, title: key, files: [r[fn](root, { path: 'st.txt', status: 'modified' })], index: 0 });
          },
          [fn, key, repo],
        );
      await open('unstagedDiffFile', 'u');
      await settled(page, '2 differences');
      await clickGutter(page, 'right', 'fifteen', 'diff-g-arrow');
      await until(() => show(':st.txt').includes('fifteen') && !show(':st.txt').includes('twentyfive'), 'staged one chunk');
      await settled(page, '1 difference');
      await clickGutter(page, 'left', 'line 25', 'diff-g-arrow');
      await until(() => !read('st.txt').includes('twentyfive'), 'reverted in worktree');
      await open('stagedDiffFile', 's');
      await page.locator('.editors-tab:not(.editors-tab-hidden) .diff-status', { hasText: '2 differences' }).waitFor();
      const left = page.locator('.editors-tab:not(.editors-tab-hidden) .diff-side-body .ged').first();
      await left.locator('.diff-g-arrow .ged-icon').first().click();
      await until(() => !show(':st.txt').includes('staged') && show(':st.txt').includes('fifteen'), 'unstaged one chunk');
      assert.ok(read('st.txt').includes('staged'), 'worktree untouched');
    },
    { settings: { git: { stagingAreaEnabled: true } } },
  ));

it('统一查看器：外部改动载入后，撤销不会用旧全文盖掉它', () =>
  withPage(
    threeChanges,
    async (page) => {
      await openLocal(page, 'a.txt');
      await settled(page, '3 differences');
      const body = page.locator('.diff-unified-body');
      await body.locator('.cm-line', { hasText: 'line five' }).click();
      await page.keyboard.press('End');
      await page.keyboard.type('!!');
      await until(() => read('a.txt').includes('line five!!'), 'typed');
      const outside = read('a.txt').replace('line 2\n', 'line 2 outside\n');
      write('a.txt', outside);
      await body.locator('.cm-line', { hasText: 'line 2 outside' }).waitFor();
      await settled(page, '4 differences');
      await page.keyboard.press(`${mod}+z`);
      await page.waitForTimeout(600);
      assert.equal(read('a.txt'), outside);
      // 之后的编辑照常可以撤销。
      await page.keyboard.press('End');
      await page.keyboard.type('?');
      await until(() => read('a.txt').includes('line five!!?'), 'typed again');
      await page.keyboard.press(`${mod}+z`);
      await until(() => read('a.txt') === outside, 'undone back to the external version');
    },
    { settings: { diff: { viewer: 'unified' } } },
  ));

it('一侧只载入预览时不能应用差异，也不能编辑', () =>
  withPage(
    () => {
      const row = (i) => `row ${i} ${'x'.repeat(30)}`;
      write('big.txt', lines(600000, row));
      git('add', '-A');
      git('commit', '-qm', 'big');
      write('big.txt', lines(300000, row));
    },
    async (page) => {
      const before = read('big.txt').length;
      await openLocal(page, 'big.txt');
      await page.getByText('Only preview is loaded').waitFor();
      await settled(page, '1 difference');
      assert.equal(await page.locator('.diff-g-arrow .ged-icon').count(), 0);
      await page.evaluate(async () => (await import('/src/features/diff/controller.ts')).activeDiff().api.apply('left', false));
      await editor(page, 'right').locator('.cm-line').first().click();
      await page.keyboard.type('q');
      await page.getByText('This view is read-only.').waitFor();
      assert.equal(read('big.txt').length, before);
    },
  ));

it('内嵌预览默认锁定：键入时提示，启用编辑后可改', () =>
  withPage(threeChanges, async (page) => {
    await page.evaluate(async () => {
      const { createElement } = await import('/node_modules/.vite/deps/react.js').then((m) => m.default ?? m);
      const { DiffPreview } = await import('/src/features/diff/DiffPreview.tsx');
      const { localDiffFile } = await import('/src/features/diff/request.ts');
      const { openDialog } = await import('/src/state/dialogs.ts');
      const { Dialog } = await import('/src/ui/index.ts');
      const l = (await import('/src/state/changes.ts')).useChanges.getState().snapshot.changelists.find((x) => x.changes.length);
      const request = { key: 'p', title: 'p', files: [localDiffFile(l.changes[0], l.id)], index: 0, place: 'log' };
      void openDialog(() => createElement(Dialog, { title: 'preview', width: 1100, height: 600, noPadding: true, footer: null }, createElement(DiffPreview, { request })), {});
    });
    await settled(page, '3 differences');
    assert.equal(await page.locator('.diff-g-arrow .ged-icon').count(), 0);
    await editor(page, 'right').locator('.cm-line', { hasText: 'line five' }).click();
    await page.keyboard.type('q');
    await page.getByText('This view is read-only.').waitFor();
    await shot(page, 'locked');
    await page.getByText('Enable editing').click();
    await editor(page, 'right').locator('.cm-line', { hasText: 'line five' }).click();
    await page.keyboard.press('End');
    await page.keyboard.type('q');
    await until(() => read('a.txt').includes('line fiveq'), 'edited after unlock');
  }));

it('快速切换文件只显示最后一个的结果', () =>
  withPage(
    () => {
      for (let i = 0; i < 20; i++) write(`q/${i}.txt`, 'x\n');
      git('add', '-A');
      git('commit', '-qm', 'q');
      for (let i = 0; i < 20; i++) write(`q/${i}.txt`, `x\n${lines(i + 1, (n) => `f${i}-${n}`)}`);
    },
    async (page) => {
      await openLocal(page, 'q/0.txt');
      await until(() => page.evaluate(async () => !!(await import('/src/features/diff/controller.ts')).activeDiff()), 'controller');
      const name = await page.evaluate(async () => {
        const { activeDiff } = await import('/src/features/diff/controller.ts');
        const files = activeDiff().request.files;
        const { services } = await import('/src/services.ts');
        for (let i = 0; i < 20; i++) {
          services.openDiff({ key: 'test', title: 'Changes', files, index: i });
          await new Promise((r) => setTimeout(r, 5));
        }
        return files[19].path.match(/\d+/)[0];
      });
      await editor(page, 'right').locator('.cm-line', { hasText: `f${name}-1` }).first().waitFor();
      await page.waitForTimeout(300);
      assert.equal(await editor(page, 'right').locator('.cm-line', { hasText: new RegExp(`^f(?!${name}-)`) }).count(), 0);
    },
  ));

it('把光标处的块移到另一个变更列表，差异中不再计入', () =>
  withPage(threeChanges, async (page) => {
    const id = await page.evaluate(async () => {
      const { rpc } = await import('/src/api/client.ts');
      const project = (await import('/src/state/project.ts')).useProject.getState().project.id;
      const r = await rpc('changes.createList', { project, name: 'Later' });
      await (await import('/src/state/changes.ts')).reloadChanges(true);
      return r.id;
    });
    await openLocal(page, 'a.txt');
    await settled(page, '3 differences');
    await editor(page, 'right').locator('.cm-line', { hasText: 'inserted A' }).click();
    await page.keyboard.press(mac ? 'Meta+Shift+M' : 'Alt+Shift+M');
    const dlg = page.locator('[role=dialog]').last();
    const name = dlg.locator('input').first();
    await name.fill('Later');
    await dlg.getByRole('button', { name: 'OK', exact: true }).click();
    await settled(page, /2 differences.*\(1 inactive\)/);
    const snap = await page.evaluate(async () => (await import('/src/state/changes.ts')).useChanges.getState().snapshot.changelists.map((l) => [l.id, l.changes.length]));
    assert.deepEqual(snap.find(([x]) => x === id), [id, 1]);
    assert.equal(await gutter(page, 'right', 'inserted A', 'diff-g-check').then((c) => c?.locator('.ged-icon').count() ?? 0), 0);
  }));

it('连续操作：重新计算期间箭头与复选框照样有效', () =>
  withPage(threeChanges, async (page) => {
    await openLocal(page, 'a.txt');
    await settled(page, '3 differences');
    // 两次点击之间不等待，第二次落在重新计算期间。
    const click = (cls, text) =>
      page.evaluate(
        ([cls, text]) => {
          const ed = [...document.querySelectorAll('.diff-side-body .ged')][cls === 'diff-g-arrow' ? 0 : 1];
          const y = [...ed.querySelectorAll('.cm-line')].find((l) => l.textContent === text).getBoundingClientRect().top;
          const cell = [...ed.querySelectorAll(`.${cls} .cm-gutterElement`)].find((c) => c.getBoundingClientRect().height && Math.abs(c.getBoundingClientRect().top - y) < 3);
          const icon = cell.querySelector('.ged-icon');
          for (const type of ['mousedown', 'mouseup', 'click']) icon.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 }));
        },
        [cls, text],
      );
    await click('diff-g-arrow', 'line 5');
    await click('diff-g-check', 'inserted A');
    await settled(page, '2 differences, 1 included');
    await click('diff-g-arrow', 'line 21');
    await click('diff-g-arrow', 'line 34');
    await until(() => read('a.txt') === lines(40), 'all reverted');
    assert.equal(read('a.txt'), lines(40));
  }));
