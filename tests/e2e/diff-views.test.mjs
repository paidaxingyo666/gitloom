// 差异查看器：折叠、策略、横幅、三栏、All-in-One、标签与窗口、注解与同步滚动。
// node --test tests/e2e/diff-views.test.mjs（环境变量见 diff-lib.mjs）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { it } from 'node:test';
import { F, env, repo, abs, read, write, git, lines, until, withPage, openLocal, openRaw, text, editor, status, settled, caret, title, pick, shot, threeChanges, engine } from './diff-lib.mjs';

it('忽略与高亮策略立即重算并持久化；“不高亮”不保存', () =>
  withPage(
    () => {
      write('s.txt', 'a b\nsame\nx\n\nfoo bar\n');
      git('add', '-A');
      git('commit', '-qm', 's');
      write('s.txt', 'a  b\nsame\nx\n\n\nfoo baz\n');
    },
    async (page) => {
      await openLocal(page, 's.txt');
      await settled(page, /^[23] differences/);
      await pick(page, 'Ignore Changes', 'Ignore whitespaces and empty lines');
      await settled(page, '1 difference');
      await until(async () => (await env.rpc('app.settings')).diff.ignorePolicy === 'ignoreWhitespaceEmptyLines', 'policy persisted');
      await pick(page, 'Highlighting Mode', 'Do not highlight');
      await settled(page, 'Differences highlighting is off');
      assert.equal((await env.rpc('app.settings')).diff.highlightPolicy, 'words');
      await pick(page, 'Highlighting Mode', 'Highlight characters');
      await settled(page, '1 difference');
    },
  ));

it('折叠未变更片段逐层展开，两侧联动', () =>
  withPage(
    () => {
      write('f.txt', lines(100));
      git('add', '-A');
      git('commit', '-qm', 'f');
      write('f.txt', lines(100, (i) => (i === 10 || i === 90 ? `new ${i}` : `line ${i}`)));
    },
    async (page) => {
      await openLocal(page, 'f.txt');
      await settled(page, '2 differences');
      const has = (side, t) => editor(page, side).locator('.cm-line', { hasText: new RegExp(`^${t}$`) }).count();
      await until(async () => (await has('right', 'line 14')) && !(await has('right', 'line 15')), 'four lines of context');
      const fold = editor(page, 'right').locator('.cm-content [class*=fold]').nth(1);
      await fold.click();
      await until(async () => (await has('right', 'line 18')) && (await has('left', 'line 18')) && !(await has('left', 'line 19')), 'expanded one level on both sides');
      await page.getByRole('button', { name: 'Collapse Unchanged Fragments' }).click();
      await until(async () => (await has('left', 'line 30')) || (await has('left', 'line 20')), 'all expanded');
      await shot(page, 'expanded');
    },
  ));

it('横幅：仅换行符、仅编码、内容相同、单侧、二进制、图片', () =>
  withPage(
    () => {
      write('crlf.txt', lines(3));
      write('bin.dat', Buffer.from([0, 1, 2, 3]));
      write('bom.txt', 'x\n');
      git('add', '-A');
      git('commit', '-qm', 'x');
      write('crlf.txt', lines(3).replaceAll('\n', '\r\n'));
      write('bin.dat', Buffer.from([0, 1, 2, 9, 9]));
      write('bom.txt', '\ufeffx\n');
      write('fresh.txt', 'new\n');
      write('logo.png', fs.readFileSync(abs('logo.png')).subarray(0));
      git('add', '-N', 'fresh.txt');
    },
    async (page) => {
      await openLocal(page, 'crlf.txt');
      await page.getByText('Contents have differences only in line separators', { exact: true }).waitFor();
      await page.locator('.diff-tag-crlf').waitFor();
      await shot(page, 'crlf');
      await openLocal(page, 'bom.txt');
      await page.getByText('Contents have differences only in encoding', { exact: true }).waitFor();
      await openLocal(page, 'bin.dat');
      await settled(page, 'Files contents are different');
      await openLocal(page, 'fresh.txt');
      await page.getByText('Content added', { exact: true }).waitFor();
      const file = { root: repo, path: 'logo.png', status: 'modified' };
      const png = { ref: { kind: 'worktree', root: repo, path: 'logo.png' }, title: 'logo' };
      await openRaw(page, { files: [{ ...file, left: png, right: png }] });
      await settled(page, 'Files contents are identical');
      await page.locator('.diff-bin img').nth(1).waitFor();
      await shot(page, 'image');
      await openRaw(page, { files: [{ root: repo, path: 't.txt', status: 'modified', left: text('same\n'), right: text('same\n') }] });
      await page.getByText('Contents are identical', { exact: true }).waitFor();
      await page.getByText('Hide', { exact: true }).click();
      await page.getByText('Contents are identical', { exact: true }).waitFor({ state: 'detached' });
    },
  ));

it('冲突文件以三栏只读显示，可切换比较对象', () =>
  withPage(
    () => {
      try {
        git('merge', 'conflict/totals');
      } catch {
        // 预期发生冲突。
      }
    },
    async (page) => {
      const side = { root: repo, path: F };
      await openRaw(page, { files: [{ ...side, status: 'conflict', left: { ref: { kind: 'revision', rev: 'HEAD', ...side }, title: 'HEAD' }, right: { ref: { kind: 'worktree', ...side }, title: 'Local', editable: true } }] });
      await page.locator('.diff-title').nth(2).waitFor();
      await settled(page, /change/);
      assert.equal(await page.locator('.diff-side-body .ged').count(), 3);
      assert.match(await status(page).innerText(), /conflict/);
      await shot(page, 'three-way');
      await page.getByRole('button', { name: 'Compare Contents' }).click();
      await page.getByRole('menuitem', { name: 'Left and Right' }).or(page.getByRole('menuitemcheckbox', { name: 'Left and Right' })).or(page.getByRole('menuitemradio', { name: 'Left and Right' })).first().click();
      await until(async () => (await page.locator('.diff-side-body .ged').count()) === 2, 'two panes');
    },
  ));

/** HEAD、暂存区与本地的三栏比较，各处差异分布在长文件中。 */
const threeWay = (path) => {
  const side = { root: repo, path };
  return {
    ...side, status: 'modified', left: { ref: { kind: 'revision', rev: 'HEAD', ...side }, title: 'HEAD' },
    middle: { ref: { kind: 'index', ...side }, title: 'Staged' }, right: { ref: { kind: 'worktree', ...side }, title: 'Local' },
  };
};
const threeWayFiles = (...paths) => {
  for (const p of paths) write(p, lines(300));
  git('add', '-A');
  git('commit', '-qm', 'three');
  for (const p of paths) write(p, lines(300, (i) => (i === 20 || i === 150 || i === 280 ? `new ${i} in ${p}` : `line ${i}`)));
};
const NO_FOLDS = { settings: { diff: { collapseUnchanged: false } } };
const atLine = (page, l, why) => until(async () => (await page.evaluate(async () => (await import('/src/features/diff/controller.ts')).activeDiff().api.position().line)) === l, why);

it('三栏切到两栏后仍同步滚动，跳转作用于显示的两侧', () =>
  withPage(
    () => threeWayFiles('t.txt'),
    async (page) => {
      await openRaw(page, { files: [threeWay('t.txt')] });
      await settled(page, '3 changes');
      const scrolls = () => page.locator('.diff-side-body .cm-scroller').evaluateAll((els) => els.map((e) => e.scrollTop));
      for (const mode of ['Middle and Right', 'Left and Right', 'Left and Middle']) {
        await page.getByRole('button', { name: 'Compare Contents' }).click();
        await page.getByRole('menuitem', { name: mode }).or(page.getByRole('menuitemcheckbox', { name: mode })).or(page.getByRole('menuitemradio', { name: mode })).first().click();
        await until(async () => (await page.locator('.diff-side-body .ged').count()) === 2, mode);
        await settled(page, mode === 'Left and Middle' ? '0 changes' : '3 changes');
        // 滚动其中一侧，另一侧跟随。
        await editor(page, 'left').locator('.cm-scroller').evaluate((e) => (e.scrollTop = 0));
        await until(async () => (await scrolls()).every((y) => y === 0), `${mode}: top`);
        await editor(page, 'left').locator('.cm-scroller').hover();
        await page.mouse.wheel(0, 1500);
        await until(async () => (await scrolls()).every((y) => y > 1000), `${mode}: scrolled together`);
        if (mode === 'Left and Middle') continue;
        await page.evaluate(async () => (await import('/src/features/diff/controller.ts')).activeDiff().api.goTo(2));
        await atLine(page, 279, `${mode}: last change`);
        for (const side of ['left', 'right']) await editor(page, side).locator('.cm-line', { hasText: side === 'left' ? 'line 280' : 'new 280' }).waitFor();
        await until(async () => (await scrolls()).every((y) => y > 3000), `${mode}: both jumped`);
      }
    },
    NO_FOLDS,
  ));

it('按“上一处”回到三栏文件时停在最后一处', () =>
  withPage(
    () => threeWayFiles('t.txt', 'u.txt'),
    async (page) => {
      await openRaw(page, { files: [threeWay('t.txt'), threeWay('u.txt')], index: 1 });
      await settled(page, '3 changes');
      await atLine(page, 19, 'first change');
      await page.locator('.diff-side-body .cm-content').last().focus();
      await page.keyboard.press('Shift+F7');
      await page.getByText('Press again to go to the previous file').waitFor();
      await page.keyboard.press('Shift+F7');
      await until(async () => /t\.txt/.test(await page.evaluate(async () => (await import('/src/features/diff/controller.ts')).activeDiff().file.path)), 'previous file');
      await atLine(page, 279, 'last change');
    },
  ));

it('All-in-One：同一文件分属两个变更列表时，两块互不影响', () =>
  withPage(
    () => {
      write('l.txt', lines(60));
      git('add', '-A');
      git('commit', '-qm', 'l');
      write('l.txt', lines(60, (i) => (i === 5 || i === 50 ? `new ${i}` : `line ${i}`)));
    },
    async (page) => {
      await page.evaluate(async (root) => {
        const { rpc } = await import('/src/api/client.ts');
        const { reloadChanges } = await import('/src/state/changes.ts');
        const project = (await import('/src/state/project.ts')).useProject.getState().project.id;
        const file = { root, path: 'l.txt' };
        const { id } = await rpc('changes.createList', { project, name: 'Later' });
        const { hunks } = await rpc('changes.hunks', { project, file });
        await rpc('changes.moveHunks', { project, file, hunks: [hunks[1]], to: id });
        await reloadChanges(true);
      }, repo);
      await openLocal(page, 'l.txt');
      const heads = page.locator('.diff-block-head');
      assert.equal(await heads.count(), 2);
      const open = () => heads.evaluateAll((els) => els.map((e) => e.getAttribute('aria-expanded')).join());
      await page.locator('.diff-block-body .ged').nth(3).waitFor();
      await heads.nth(1).click();
      await until(async () => (await open()) === 'true,false', 'only the second block collapsed');
      await heads.nth(1).click();
      await until(async () => (await open()) === 'true,true', 'expanded again');
      await page.locator('.diff-block-body .ged').nth(3).waitFor();
      // 从第二块起跳：光标落在第二块，而不是第一块。
      const at = () => page.evaluate(() => [...document.querySelectorAll('.diff-block')].indexOf(document.activeElement.closest('.diff-block')));
      await heads.nth(0).click();
      await page.locator('.diff-block').nth(1).locator('.cm-content').last().click();
      await page.keyboard.press('Shift+F7');
      await page.keyboard.press('F7');
      await until(async () => (await at()) === 1, 'still in the second block');
    },
    { ui: { 'diff.combined': true } },
  ));

it('从设置菜单切换“折叠未变更片段”，已打开的文件随之变化', () =>
  withPage(
    () => {
      for (const p of ['f.txt', 'g.txt']) write(p, lines(100));
      git('add', '-A');
      git('commit', '-qm', 'f');
      for (const p of ['f.txt', 'g.txt']) write(p, lines(100, (i) => (i === 50 ? `new ${i}` : `line ${i}`)));
    },
    async (page) => {
      const folded = () => page.locator('.ged .cm-content [class*=fold]').count();
      const choose = async () => {
        await page.evaluate(async () => (await import('/src/features/diff/controller.ts')).activeDiff().showSettings());
        await page.getByRole('menuitemcheckbox', { name: 'Collapse Unchanged Fragments' }).or(page.getByRole('menuitem', { name: 'Collapse Unchanged Fragments' })).first().click();
        await page.keyboard.press('Escape');
      };
      await openLocal(page, 'f.txt');
      await page.locator('.diff-block-body .ged').nth(3).waitFor();
      await until(async () => (await folded()) >= 8, 'collapsed');
      await choose();
      await until(async () => (await folded()) === 0, 'expanded in both blocks');
      await choose();
      await until(async () => (await folded()) >= 8, 'collapsed again');
    },
    { ui: { 'diff.combined': true } },
  ));

it('预览标签：双击打开，随选择更新，Esc 关闭并归还焦点', () =>
  withPage(
    () => {
      write('README.md', `${read('README.md')}more\n`);
      write(F, `// top\n${read()}`);
    },
    async (page) => {
      const tree = page.locator('[data-tool-window="commit"]');
      await tree.locator('.vl-row', { hasText: 'order.ts' }).first().dblclick();
      await settled(page, '1 difference');
      assert.match(await title(page), /Commit: order\.ts/);
      await until(() => page.evaluate(() => !!document.activeElement.closest('.diff-panel')), 'diff focused');
      await tree.locator('.vl-row', { hasText: 'README.md' }).first().click();
      await until(async () => /Commit: README\.md/.test(await title(page)), 'preview follows selection');
      assert.equal(await page.locator('.editors [role=tab]').count(), 1);
      await page.locator('.diff-side-body .cm-content, .diff-unified-body .cm-content').last().click();
      await page.keyboard.press('Escape');
      await page.locator('.diff-panel').waitFor({ state: 'detached' });
      await until(() => page.evaluate(() => !!document.activeElement.closest('[data-tool-window="commit"]')), 'focus returned to the tree');
    },
  ));

it('All-in-One：上千文件只载入附近的块，导航直接进入下一文件', () =>
  withPage(
    () => {
      for (let i = 0; i < 1000; i++) write(`many/f${String(i).padStart(4, '0')}.txt`, lines(12));
      git('add', '-A');
      git('commit', '-qm', 'many');
      for (let i = 0; i < 1000; i++) write(`many/f${String(i).padStart(4, '0')}.txt`, lines(12, (n) => (n === 6 ? `edit ${i}` : `line ${n}`)));
    },
    async (page) => {
      await openLocal(page, 'many/f0000.txt');
      await page.locator('.diff-block-body .cm-line', { hasText: 'edit 0' }).first().waitFor();
      assert.equal(await page.locator('.diff-block').count(), 1000);
      const loaded = () => page.locator('.diff-block .ged').count();
      assert.ok((await loaded()) < 30, `loaded ${await loaded()}`);
      await until(() => page.evaluate(() => !!document.activeElement.closest('.diff-block .cm-content')), 'first block focused');
      await page.keyboard.press('F7');
      await until(async () => (await caret(page)).line === 5, 'first change');
      await page.keyboard.press('F7');
      await until(async () => /edit 1$/.test(await page.evaluate(() => document.activeElement.innerText.match(/edit \d+/)?.[0] ?? '')), 'next file entered');
      await page.evaluate(() => { const b = document.querySelector('.diff-combined'); b.scrollTop = b.scrollHeight; });
      await page.locator('.diff-block-body .cm-line', { hasText: 'edit 999' }).first().waitFor();
      await until(async () => (await loaded()) <= 45, 'distant blocks unloaded');
      await page.locator('.diff-block-head').last().click();
      await until(async () => (await page.locator('.diff-block-head').last().getAttribute('aria-expanded')) === 'false', 'collapsed');
      // 按下与松开之间标题移位（上方的块刚好载入完成），点击仍然有效。
      const head = page.locator('.diff-block-head').last();
      // 高负载下布局可能还在变，整个手势可以重试；没有指针捕获时怎么重试都不会展开。
      await until(async () => {
        await head.hover({ position: { x: 300, y: 17 } });
        await page.mouse.down();
        await head.evaluate((h) => (h.style.transform = 'translateY(-60px)'));
        await page.mouse.up();
        const open = (await head.getAttribute('aria-expanded')) === 'true';
        await head.evaluate((h) => (h.style.transform = ''));
        return open;
      }, 'expanded despite the shift');
      await shot(page, 'combined-many');
    },
    { ui: { 'diff.combined': true } },
  ));

it('与剪贴板比较可交换两侧；版本差异没有交换按钮', () =>
  withPage(threeChanges, async (page) => {
    await openLocal(page, 'a.txt');
    await settled(page, '3 differences');
    assert.equal(await page.getByRole('button', { name: 'Swap Sides' }).count(), 0);
    // Playwright 的 WebKit 不给网页读剪贴板；桌面版走系统插件，不受此限制。
    if (engine === 'webkit') await page.evaluate(() => (navigator.clipboard.readText = async () => 'clip one\nclip two\n'));
    else await page.evaluate(() => navigator.clipboard.writeText('clip one\nclip two\n'));
    await editor(page, 'right').locator('.cm-line', { hasText: 'line five' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Compare with Clipboard' }).click();
    await until(async () => /Clipboard vs a\.txt/.test(await title(page)), 'clipboard tab');
    const tab = page.locator('.editors-tab:not(.editors-tab-hidden)');
    await tab.locator('.ged').first().locator('.cm-line', { hasText: 'clip one' }).waitFor();
    await tab.getByRole('button', { name: 'Swap Sides' }).click();
    await tab.locator('.ged').nth(1).locator('.cm-line', { hasText: 'clip one' }).waitFor();
  }));

it('独立窗口与 HEAD、暂存区、本地三栏比较', () =>
  withPage(
    () => {
      write('t3.txt', lines(9));
      git('add', '-A');
      git('commit', '-qm', 't3');
      write('t3.txt', lines(9, (i) => (i === 2 ? 'staged' : `line ${i}`)));
      git('add', 't3.txt');
      write('t3.txt', lines(9, (i) => (i === 2 ? 'staged' : i === 8 ? 'local' : `line ${i}`)));
    },
    async (page) => {
      const at = { root: repo, path: 't3.txt' };
      await openRaw(page, {
        key: 'three', title: 'three',
        files: [{ ...at, status: 'modified', left: { ref: { kind: 'revision', rev: 'HEAD', ...at }, title: 'HEAD' }, middle: { ref: { kind: 'index', ...at }, title: 'Staged' }, right: { ref: { kind: 'worktree', ...at }, title: 'Local' } }],
      });
      const dlg = page.locator('[role=dialog]');
      await dlg.locator('.diff-title').nth(2).waitFor();
      assert.deepEqual(await dlg.locator('.diff-title').allInnerTexts(), ['HEAD', 'Staged', 'Local']);
      await dlg.locator('.diff-status', { hasText: '2 changes' }).waitFor();
      assert.equal(await page.locator('.editors [role=tab]').count(), 0);
      await page.keyboard.press('Escape');
      await dlg.waitFor({ state: 'detached' });
    },
    { ui: { 'diff.window': true } },
  ));

it('装订线右键注解，左右两侧独立', () =>
  withPage(threeChanges, async (page) => {
    await openLocal(page, 'a.txt');
    await settled(page, '3 differences');
    await editor(page, 'left').locator('.ged-numbers .cm-gutterElement:visible').nth(3).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Annotate with Git Blame' }).or(page.getByRole('menuitemcheckbox', { name: 'Annotate with Git Blame' })).click();
    const cells = (side) => editor(page, side).locator('.cm-gutters').allInnerTexts().then((t) => t.join());
    await until(async () => /Today/.test(await cells('left')), 'annotations on the left');
    assert.ok(!/Today/.test(await cells('right')));
    await shot(page, 'annotate-left');
  }));

it('同步滚动以视口三分之一处为锚，经过单侧新增块时另一侧停住；对齐模式下两侧等高', () =>
  withPage(
    () => {
      write('long.txt', lines(300));
      git('add', '-A');
      git('commit', '-qm', 'long');
      const s = lines(300).split('\n');
      s.splice(100, 0, ...Array.from({ length: 60 }, (_, i) => `added ${i + 1}`));
      write('long.txt', s.join('\n'));
    },
    async (page) => {
      await openLocal(page, 'long.txt');
      await settled(page, '1 difference');
      // 滚动右侧到指定位置，返回两侧在视口三分之一处的行内容与左侧滚动量。
      const scrollTo = (row) =>
        page.evaluate(async (row) => {
          const frame = () => new Promise((r) => requestAnimationFrame(r));
          const [l, r] = [...document.querySelectorAll('.diff-side-body .ged .cm-scroller')];
          const h = r.querySelector('.cm-line').getBoundingClientRect().height;
          r.scrollTop = row * h - r.clientHeight / 3 + h / 2;
          for (let i = 0; i < 6; i++) await frame();
          const at = (sc) => {
            const b = sc.getBoundingClientRect();
            const y = b.top + sc.clientHeight / 3;
            return [...sc.querySelectorAll('.cm-line')].find((x) => x.getBoundingClientRect().top <= y && x.getBoundingClientRect().bottom > y)?.textContent;
          };
          return { left: at(l), right: at(r), top: l.scrollTop };
        }, row);
      const before = await scrollTo(60);
      assert.equal(before.right, 'line 61');
      assert.equal(before.left, 'line 61');
      const inside = [await scrollTo(110), await scrollTo(130), await scrollTo(150)];
      assert.match(inside[1].right, /^added/);
      assert.ok(Math.max(...inside.map((x) => x.top)) - Math.min(...inside.map((x) => x.top)) < 2, JSON.stringify(inside));
      const after = await scrollTo(220);
      assert.equal(after.right, 'line 161');
      assert.equal(after.left, 'line 161');

      await page.evaluate(async () => (await import('/src/features/diff/settings.ts')).patchView('default', { alignChanges: true }));
      await until(async () => {
        await scrollTo(220);
        const y = (side) => editor(page, side).locator('.cm-line', { hasText: /^line 161$/ }).boundingBox();
        const [a, b] = [await y('left'), await y('right')];
        return a && b && Math.abs(a.y - b.y) < 1;
      }, 'aligned rows');
    },
    { settings: { diff: { collapseUnchanged: false } } },
  ));

it('转到更改：列表打开时选中当前文件，可用键盘换到其他文件', () =>
  withPage(
    () => {
      for (const n of ['a', 'b', 'c']) write(`${n}.txt`, 'old');
      git('add', '-A');
      git('commit', '-qm', 'files');
      for (const n of ['a', 'b', 'c']) write(`${n}.txt`, `new ${n}`);
    },
    async (page) => {
      await openLocal(page, 'b.txt');
      await settled(page, '1 difference');
      const current = () => page.evaluate(async () => (await import('/src/features/diff/controller.ts')).activeDiff().file.path);
      await page.locator('[data-diff-files]').click();
      await page.getByRole('option').first().waitFor();
      await page.keyboard.press('Enter');
      await page.getByRole('option').first().waitFor({ state: 'detached' });
      assert.equal(await current(), 'b.txt');
      await page.locator('[data-diff-files]').click();
      await page.getByRole('option').first().waitFor();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await until(async () => (await current()) === 'c.txt', 'moved to c.txt');
    },
  ));

it('对齐模式与软换行同时开启：折成多行的内容两侧仍对齐', () =>
  withPage(
    () => {
      const long = (w) => Array.from({ length: 30 }, (_, i) => `${w}${i}`).join(' ');
      write('wrap.txt', lines(40));
      git('add', '-A');
      git('commit', '-qm', 'wrap');
      write('wrap.txt', lines(40, (i) => (i === 5 ? long('word') : i === 20 ? `line 20\n${long('add')}` : `line ${i}`)));
    },
    async (page) => {
      await openLocal(page, 'wrap.txt');
      await settled(page, '2 differences');
      const y = async (side, text) => (await editor(page, side).locator('.cm-line', { hasText: new RegExp(`^${text}$`) }).boundingBox())?.y;
      for (const line of ['line 7', 'line 22']) await until(async () => Math.abs((await y('left', line)) - (await y('right', line))) < 1, `${line} aligned`);
      const wrapped = await editor(page, 'right').locator('.cm-line', { hasText: 'word0' }).boundingBox();
      assert.ok(wrapped.height > 40);
      await shot(page, 'align-wrap');
      await page.setViewportSize({ width: 1200, height: 1100 });
      await page.waitForTimeout(500);
      for (const line of ['line 7', 'line 22']) await until(async () => Math.abs((await y('left', line)) - (await y('right', line))) < 1, `${line} aligned after resize`);
    },
    { settings: { diff: { alignChanges: true, softWraps: true } }, height: 1100 },
  ));

it('二进制：把旧内容整体复制回工作区，需要确认，图片两侧并列', () =>
  withPage(
    () => {
      const png = (b) => Buffer.from(`iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk${b}QHwAEhQGAhKmMIQAAAABJRU5ErkJggg==`, 'base64');
      fs.writeFileSync(abs('图 1.png'), png('+M/w'));
      git('add', '-A');
      git('commit', '-qm', 'png');
      fs.writeFileSync(abs('图 1.png'), Buffer.concat([png('+M/w'), Buffer.from([0, 1, 2])]));
    },
    async (page) => {
      const before = fs.readFileSync(abs('图 1.png'));
      await openLocal(page, '图 1.png');
      await settled(page, 'Files contents are different');
      assert.equal(await page.locator('.diff-bin-pane img').count(), 2);
      const copy = page.getByRole('button', { name: 'Copy Content to Right' });
      await copy.click();
      await page.getByRole('button', { name: 'Cancel' }).click();
      assert.deepEqual(fs.readFileSync(abs('图 1.png')), before);
      await copy.click();
      await shot(page, 'binary-copy');
      await page.getByRole('button', { name: 'Replace' }).click();
      await until(() => git('status', '--porcelain') === '', 'restored');
    },
  ));

it('超过大小上限的文件只比较开头的预览，不能编辑', () =>
  withPage(
    () => {
      const line = 'some text line with content 0123456789\n';
      const all = line.repeat(Math.ceil((21 * 1024 * 1024) / line.length));
      write('huge.txt', all);
      git('add', '-A');
      git('commit', '-qm', 'huge');
      write('huge.txt', `first changed\n${all}`);
    },
    async (page) => {
      await openLocal(page, 'huge.txt');
      await page.getByText('File is too large. Only preview is loaded.').waitFor({ timeout: 20000 });
      await settled(page, /difference/);
      await editor(page, 'right').locator('.cm-line', { hasText: 'first changed' }).click();
      await page.keyboard.type('x');
      await page.getByText('This view is read-only.').waitFor();
      await shot(page, 'preview');
    },
  ));
