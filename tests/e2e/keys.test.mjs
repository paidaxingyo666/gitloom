// 快捷键：两种平台的登记与 IDEA 默认键位一致，同一作用范围内没有冲突，常用的几个实际按下有效。
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import { context, env, mod, newRepo, open, until } from './log-lib.mjs';

/** 动作 → [macOS, Windows]。 */
const KEYS = {
  'git.commit': ['Mod+K', 'Ctrl+K'],
  'git.push': ['Mod+Shift+K', 'Ctrl+Shift+K'],
  'git.update': ['Mod+T', 'Ctrl+T'],
  'git.branches': ['Ctrl+Shift+Backquote', 'Ctrl+Shift+Backquote'],
  'git.operations': ['Ctrl+V', 'Alt+Backquote'],
  'git.newBranch': ['Mod+Alt+N', 'Ctrl+Alt+N'],
  'git.rollback': ['Mod+Alt+Z', 'Ctrl+Alt+Z'],
  'git.shelveSilently': ['Mod+Shift+H', 'Ctrl+Shift+H'],
  'app.settings': ['Mod+Comma', 'Ctrl+Alt+S'],
  'app.findAction': ['Mod+Shift+A', 'Ctrl+Shift+A'],
  'app.reload': ['Mod+Alt+Y', 'Ctrl+Alt+Y'],
  'toolWindow.commit': ['Mod+0', 'Alt+0'],
  'toolWindow.git': ['Mod+9', 'Alt+9'],
  'toolWindow.hideActive': ['Shift+Escape', 'Shift+Escape'],
  'toolWindow.hideAll': ['Mod+Shift+F12', 'Ctrl+Shift+F12'],
  'toolWindow.maximize': ['Mod+Shift+Quote', 'Ctrl+Shift+Quote'],
  'toolWindow.last': ['F12', 'F12'],
  'toolWindow.stretchLeft': ['Ctrl+Alt+Left', 'Ctrl+Alt+Shift+Left'],
  'tab.next': ['Mod+Shift+BracketRight / Ctrl+Right', 'Alt+Right'],
  'tab.previous': ['Mod+Shift+BracketLeft / Ctrl+Left', 'Alt+Left'],
  'tab.list': ['Ctrl+Shift+Down', 'Alt+Down'],
  'tab.close': ['Mod+W', 'Ctrl+F4'],
  'tab.closeActive': ['Ctrl+Shift+F4', 'Ctrl+Shift+F4'],
  'changes.addToVcs': ['Mod+Alt+A', 'Ctrl+Alt+A'],
  'changes.showDiff': ['Mod+D', 'Ctrl+D'],
  'changes.move': ['Mod+Shift+M', 'Alt+Shift+M'],
  'changes.setActiveList': ['Ctrl+Space', 'Ctrl+Space'],
  'changes.editList': ['F2 / Shift+F6', 'F2 / Shift+F6'],
  'changes.groupByDirectory': ['Ctrl+P', 'Ctrl+Alt+P'],
  'changes.quickPreview': ['Space', 'Space'],
  'changes.nextOccurrence': ['Mod+Alt+Down', 'Ctrl+Alt+Down'],
  'changes.previousOccurrence': ['Mod+Alt+Up', 'Ctrl+Alt+Up'],
  'log.changes.quickPreview': ['Space', 'Space'],
  'log.changes.nextOccurrence': ['Mod+Alt+Down', 'Ctrl+Alt+Down'],
  'log.changes.previousOccurrence': ['Mod+Alt+Up', 'Ctrl+Alt+Up'],
  'editor.expandAll': ['Mod+Shift+Equal', 'Ctrl+Shift+Equal'],
  'editor.collapseAll': ['Mod+Shift+Minus', 'Ctrl+Shift+Minus'],
  'commitMessage.reformat': ['Mod+Alt+L', 'Ctrl+Alt+L'],
  'commit.amend': ['Ctrl+Alt+M', 'Alt+M'],
  'commit.history': ['Ctrl+M', 'Ctrl+M'],
  'commit.options': ['Ctrl+O', 'Ctrl+O'],
  'commit.commitAndPush': ['Mod+Alt+K', 'Ctrl+Alt+K'],
  'stage.add': ['Mod+Alt+A', 'Ctrl+Alt+A'],
  'stage.unstage': ['Mod+Alt+Z', 'Ctrl+Alt+Z'],
  'shelf.unshelve': ['Mod+Shift+U', 'Ctrl+Shift+U'],
  'shelf.unshelveSilently': ['Mod+Alt+U', 'Ctrl+Alt+U'],
  'diff.next': ['F7', 'F7'],
  'diff.prev': ['Shift+F7', 'Shift+F7'],
  'diff.nextFile': ['Ctrl+Shift+Right', 'Alt+Shift+Right'],
  'diff.prevFile': ['Ctrl+Shift+Left', 'Alt+Shift+Left'],
  'diff.acceptLeft': ['Mod+Ctrl+Right', 'Ctrl+Alt+R'],
  'diff.acceptRight': ['Mod+Ctrl+Left', 'Ctrl+Alt+A'],
  'diff.switchSide': ['Ctrl+Shift+Tab', 'Ctrl+Shift+Tab'],
  'diff.settings': ['Mod+Shift+D', 'Ctrl+Shift+D'],
  'diff.editSource': ['F4 / Mod+Down', 'F4'],
  'log.focusFilter': ['Mod+L', 'Ctrl+L'],
  'log.goTo': ['Mod+F', 'Ctrl+F / Alt+F3'],
  'log.goParent': ['Right', 'Right'],
  'log.goChild': ['Left', 'Left'],
  'log.refresh': ['Mod+R', 'Ctrl+F5'],
  'log.showTooltip': ['F1 / Ctrl+J', 'Ctrl+Q'],
  'log.back': ['Mod+BracketLeft / Mod+Alt+Left', 'Ctrl+Alt+Left'],
  'log.forward': ['Mod+BracketRight / Mod+Alt+Right', 'Ctrl+Alt+Right'],
  'log.copyRevision': ['Mod+Alt+Shift+C', 'Ctrl+Alt+Shift+C'],
  'log.reword': ['F2 / Shift+F6', 'F2 / Shift+F6'],
  'log.newBranch': ['Mod+Alt+N', 'Ctrl+Alt+N'],
  'branches.navigate': ['Alt+F1', 'Alt+F1'],
  'branches.rename': ['F2 / Shift+F6', 'F2 / Shift+F6'],
};

describe('快捷键', () => {
  for (const [i, platform] of ['macos', 'windows'].entries())
    it(`${platform}：键位与 IDEA 一致且不冲突`, async () => {
      const ui = await open(newRepo().name, { platform });
      const read = () =>
        ui.page.evaluate(async () => {
          const m = await import('/src/actions/registry.ts');
          return m.allActions().map((a) => ({ id: a.id, context: a.context ?? '', keys: m.shortcutsOf(a) }));
        });
      await until(async () => (await read()).some((a) => a.id === 'git.push'));
      const all = await read();
      const got = Object.fromEntries(all.map((a) => [a.id, a.keys.join(' / ')]));
      assert.deepEqual(Object.fromEntries(Object.keys(KEYS).map((k) => [k, got[k]])), Object.fromEntries(Object.entries(KEYS).map(([k, v]) => [k, v[i]])));
      // 同一范围内一个键只能对应一个动作；按所选内容区分的除外。
      const byState = new Set(['changes.deleteList', 'changes.delete', 'stage.unstage', 'stage.rollback', 'changes.addToVcs', 'stage.add']);
      const seen = new Map();
      for (const a of all) for (const k of a.keys) {
        const slot = `${a.context} ${k}`;
        if (seen.has(slot) && !(byState.has(a.id) && byState.has(seen.get(slot)))) assert.fail(`${slot}: ${seen.get(slot)}、${a.id}`);
        seen.set(slot, a.id);
      }
      // 实际按下：日志后退、工具窗口显隐、转到哈希。
      const [back, git, goTo] = platform === 'macos' ? ['Meta+Alt+ArrowLeft', 'Meta+Digit9', 'Meta+KeyF'] : ['Control+Alt+ArrowLeft', 'Alt+Digit9', 'Alt+F3'];
      for (const s of ['Add page 9', 'Add page 5']) {
        await ui.click(s);
        await until(async () => (await ui.selected())[0] === s);
      }
      await ui.page.keyboard.press(back);
      await until(async () => (await ui.selected())[0] === 'Add page 9');
      await ui.page.keyboard.press(goTo);
      await ui.page.locator('.log-goto input').waitFor();
      await ui.page.keyboard.press('Escape');
      await until(() => ui.table.evaluate((el) => el.contains(document.activeElement)));
      await ui.page.keyboard.press(git);
      await ui.table.waitFor({ state: 'hidden' });
      await ui.page.keyboard.press(git);
      await ui.table.waitFor();
      assert.deepEqual(ui.errors, []);
    });

  it('编辑器撤销与重做的另一组键', async () => {
    const r = newRepo();
    for (const [platform, undo, redo] of [['macos', 'Meta+KeyZ', 'Alt+Shift+Backspace'], ['windows', 'Alt+Backspace', 'Alt+Shift+Backspace']]) {
      // CodeMirror 按浏览器报告的系统选键位，不看地址参数。
      await context.addInitScript((v) => Object.defineProperty(navigator, 'platform', { get: () => v, configurable: true }), platform === 'windows' ? 'Win32' : 'MacIntel');
      const ui = await open(r.name, { platform });
      const box = ui.page.locator('[data-tool-window=commit] .cm-content');
      await box.click();
      await ui.page.keyboard.type('hello world');
      await until(async () => (await box.innerText()).trim() === 'hello world');
      await ui.page.keyboard.press(undo);
      await until(async () => !(await box.innerText()).includes('hello'), `${platform} 撤销`);
      await ui.page.keyboard.press(redo);
      await until(async () => (await box.innerText()).trim() === 'hello world', `${platform} 重做`);
      await ui.page.keyboard.press(platform === 'windows' ? 'Control+KeyA' : 'Meta+KeyA');
      await ui.page.keyboard.press('Delete');
      await ui.page.close();
    }
  });

  const active = (page) => page.evaluate(() => document.activeElement?.closest('[data-context]')?.dataset.context);
  const press = (platform, keys) => keys.replace('Mod', platform === 'macos' ? 'Meta' : 'Control');

  for (const platform of ['macos', 'windows'])
    it(`${platform}：改动树中跳到下一个、上一个文件与快速预览`, async () => {
      const r = newRepo();
      for (const f of ['occ/a.txt', 'occ/b.txt', 'occ2/c.txt']) {
        fs.mkdirSync(`${r.cwd}/${f.split('/')[0]}`, { recursive: true });
        fs.writeFileSync(`${r.cwd}/${f}`, `${f}\n`);
      }
      r.git('add', 'occ', 'occ2');
      r.git('commit', '-q', '-m', 'Occurrences', '--', 'occ', 'occ2');
      const ui = await open(r.name, { platform });
      await ui.click('Occurrences');
      const tree = ui.page.locator('.log-changes [role=tree]');
      const picked = () => tree.locator('.vl-selected').allTextContents();
      await until(async () => (await ui.files()).some((t) => t.includes('c.txt')));
      const next = press(platform, 'Mod+Alt+ArrowDown');
      const prev = press(platform, 'Mod+Alt+ArrowUp');
      // 折叠起来的目录也要能进入。
      await tree.locator('.vl-row', { hasText: 'occ2' }).first().click();
      await ui.page.keyboard.press('ArrowLeft');
      await until(async () => !(await ui.files()).some((t) => t.includes('c.txt')), '目录已折叠');
      await tree.locator('.vl-row', { hasText: 'a.txt' }).click();
      for (const [key, name] of [[next, 'b.txt'], [next, 'c.txt'], [next, 'c.txt'], [prev, 'b.txt']]) {
        await ui.page.keyboard.press(key);
        await until(async () => (await picked()).join().includes(name), `${key} → ${name}`);
      }
      // 选中目录时，下一个是目录里的第一个文件。
      await tree.locator('.vl-row', { hasText: 'occ2' }).first().click();
      await ui.page.keyboard.press(next);
      await until(async () => (await picked()).join().includes('c.txt'), '目录 → 其中第一个文件');
      assert.equal(await active(ui.page), 'log.changes');
      // 工具栏按钮上的空格仍是按下按钮。
      await ui.page.locator('.log-changes button[aria-label="Collapse All"]').focus();
      await ui.page.keyboard.press('Space');
      await until(async () => !(await ui.files()).some((t) => t.includes('c.txt')), '按钮生效');
      assert.equal(await ui.page.locator('.diff-panel').count(), 0);
      await ui.page.locator('.log-changes button[aria-label="Expand All"]').click();
      await tree.locator('.vl-row', { hasText: 'b.txt' }).click();
      await ui.page.keyboard.press('Space');
      await until(() => ui.page.evaluate(() => !!document.activeElement?.closest('.diff-tab .cm-content')), '焦点进入差异');
      await ui.page.keyboard.press('Escape');
      await ui.page.locator('.diff-tab').waitFor({ state: 'detached' });
      assert.equal(await active(ui.page), 'log.changes');
      assert.deepEqual(ui.errors, []);
    });

  it('提交窗口：空格切换勾选，跳到相邻文件时预览跟随', async () => {
    const r = newRepo();
    for (const f of ['k1.txt', 'k2.txt']) fs.writeFileSync(`${r.cwd}/${f}`, 'x\n');
    r.git('add', 'k1.txt', 'k2.txt');
    const ui = await open(r.name, { platform: 'macos' });
    const tree = ui.page.locator('[data-context=commitTree]');
    const row = tree.locator('.vl-row', { hasText: 'k1.txt' });
    await row.locator('.tr-text').click();
    const state = () => row.locator('.tr-check').evaluate((e) => e.outerHTML);
    const before = await state();
    await ui.page.keyboard.press('Space');
    await until(async () => (await state()) !== before, '勾选已切换');
    assert.equal(await ui.page.locator('.diff-panel').count(), 0);
    await ui.page.keyboard.press('Meta+KeyD');
    await ui.page.locator('.diff-tab').waitFor();
    await row.locator('.tr-text').click();
    await ui.page.keyboard.press('Meta+Alt+ArrowDown');
    await ui.page.locator('.tab', { hasText: 'Commit: k2.txt' }).first().waitFor();
    assert.match((await tree.locator('.vl-selected').allTextContents()).join(), /k2\.txt/);
    assert.deepEqual(ui.errors, []);
  });

  it('暂存区模式没有复选框，空格打开差异', async () => {
    await env.rpc('app.patchSettings', { patch: { git: { stagingAreaEnabled: true } } });
    try {
      const r = newRepo();
      fs.writeFileSync(`${r.cwd}/k1.txt`, 'x\n');
      r.git('add', 'k1.txt');
      const ui = await open(r.name, { platform: 'macos' });
      await ui.page.locator('[data-context=commitTree] .vl-row', { hasText: 'k1.txt' }).locator('.tr-text').click();
      await ui.page.keyboard.press('Space');
      await ui.page.locator('.diff-tab .diff-panel').waitFor();
      assert.deepEqual(ui.errors, []);
    } finally {
      await env.rpc('app.patchSettings', { patch: { git: { stagingAreaEnabled: false } } });
    }
  });

  it('差异编辑器全部展开、折叠', async () => {
    const r = newRepo();
    const body = (v) => Array.from({ length: 120 }, (_, i) => (i === 60 ? v : `line ${i}`)).join('\n');
    r.commit('Fold base', 'fold.txt', body('old'));
    r.commit('Fold change', 'fold.txt', body('new'));
    const ui = await open(r.name, { platform: 'windows' });
    await ui.click('Fold change');
    await ui.page.locator('.log-changes .vl-row', { hasText: 'fold.txt' }).dblclick();
    const folds = ui.page.locator('.diff-tab .cm-content .ged-fold');
    await until(async () => (await folds.count()) > 0, '有折叠');
    await ui.page.locator('.diff-tab .cm-content').last().click();
    const n = await folds.count();
    await ui.page.keyboard.press('Control+Shift+Equal');
    await until(async () => (await folds.count()) === 0, '全部展开');
    await ui.page.keyboard.press('Control+Shift+Minus');
    await until(async () => (await folds.count()) === n, '全部折叠');
    assert.deepEqual(ui.errors, []);
  });

  it('重新格式化提交消息可以改键', async () => {
    const r = newRepo();
    const ui = await open(r.name, { platform: 'windows' });
    const box = ui.page.locator('[data-tool-window=commit] .cm-content');
    const long = 'word '.repeat(30).trim();
    const lines = () => box.locator('.cm-line').count();
    const fill = async () => {
      await box.click();
      await ui.page.keyboard.press(`${mod}+KeyA`);
      await ui.page.keyboard.press('Delete');
      await ui.page.keyboard.type('subject');
      await ui.page.keyboard.press('Enter');
      await ui.page.keyboard.press('Enter');
      await ui.page.keyboard.type(long);
      await until(async () => (await lines()) === 3);
    };
    await fill();
    await ui.page.keyboard.press('Control+Alt+KeyL');
    await until(async () => (await lines()) > 3, '默认键');
    const keymap = (v) => ui.page.evaluate(async (v) => (await import('/src/state/settings.ts')).setUiState('keymap.win', v), v);
    await keymap(JSON.stringify({ custom: true, map: { 'commitMessage.reformat': ['Ctrl+Alt+J'] } }));
    await fill();
    await ui.page.keyboard.press('Control+Alt+KeyL');
    await ui.page.waitForTimeout(200);
    assert.equal(await lines(), 3);
    await ui.page.keyboard.press('Control+Alt+KeyJ');
    await until(async () => (await lines()) > 3, '自定义键');
    await keymap(undefined);
    assert.deepEqual(ui.errors, []);
  });

  it('主菜单引用的动作都已登记，设置页列出尚未打开过的面板的动作', async () => {
    const ui = await open(newRepo().name, { platform: 'macos' });
    const ids = async () => new Set(await ui.page.evaluate(async () => (await import('/src/actions/registry.ts')).allActions().map((a) => a.id)));
    await until(async () => (await ids()).has('git.push'));
    const all = await ids();
    const src = fs.readFileSync(new URL('../../src/app/menu.ts', import.meta.url), 'utf8');
    const used = [...src.matchAll(/'((?:app|project|toolWindow|view|git|file|window|tab|diff|shelf)\.[A-Za-z]+)'/g)].map((m) => m[1]);
    assert.ok(used.length > 50);
    assert.deepEqual(used.filter((i) => !all.has(i)), []);
    for (const id of ['history.showDiff', 'selectionHistory.showDiff', 'rewrite.todo.squash', 'log.changes.history']) assert.ok(all.has(id), id);
    // 欢迎页上没有打开日志，提交动作仍须显示各自的名称。
    const page = await context.newPage();
    const url = new URL(env.url);
    url.searchParams.delete('project');
    url.searchParams.set('welcome', '1');
    await page.goto(url.href);
    await until(async () =>
      page.evaluate(async () => {
        const list = (await import('/src/actions/registry.ts')).allActions();
        const text = (id) => list.find((a) => a.id === id)?.text();
        return text('log.cherryPick') === 'Cherry-Pick' && text('log.changes.history') === 'History Up to Here' && list.some((a) => a.id === 'history.refresh');
      }),
    );
  });

  it('Windows：外壳设置生效前，浏览器会抢的键都有兜底', async () => {
    const ui = await open(newRepo().name, { platform: 'windows' });
    // 系统或 WebView2 无论如何都收不到的组合；Ctrl+Esc 是 IDEA 自身的默认键，会被开始菜单占用。
    const reserved = ['Alt+F4', 'Alt+Tab', 'Alt+Space', 'Alt+Escape', 'Mod+Alt+Delete', 'Mod+Shift+Escape'];
    const bad = await ui.page.evaluate(async (reserved) => {
      const m = await import('/src/actions/registry.ts');
      return m.allActions().flatMap((a) => m.shortcutsOf(a).map(m.normalizeShortcut).filter((s) => reserved.includes(s) || /Meta/.test(s)).map((s) => `${a.id} ${s}`));
    }, reserved);
    assert.deepEqual(bad, []);
    // 启用的动作会取消浏览器默认行为。
    const table = ui.table;
    await ui.click('Add page 9');
    const prevented = await table.evaluate((el) => {
      const e = new KeyboardEvent('keydown', { code: 'F5', key: 'F5', ctrlKey: true, bubbles: true, cancelable: true });
      (document.activeElement ?? el).dispatchEvent(e);
      return e.defaultPrevented;
    });
    assert.equal(prevented, true);
  });
});
