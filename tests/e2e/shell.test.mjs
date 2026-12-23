// 外壳：设置、键位、主菜单、快速切换、通知与布局。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { action, button, dialog, env, mod, open, settings, setup, shop, shot, teardown, until } from './shell-lib.mjs';

before(setup);
after(teardown);

const page_ = (page, name) => dialog(page).getByRole('treeitem', { name, exact: true }).click();

test('设置：取消不保存，应用后落盘且重新打开仍在', () =>
  open(async (page) => {
    await page.keyboard.press(`${mod}+Comma`);
    await page_(page, 'Commit');
    const box = dialog(page).getByRole('checkbox', { name: 'Sign-off commit' });
    await box.click();
    await button(page, 'Cancel').click();
    assert.equal((await env().rpc('app.settings')).commit.signOff, false);

    await page.keyboard.press(`${mod}+Comma`);
    await page_(page, 'Commit');
    await box.click();
    await dialog(page).getByRole('checkbox', { name: 'Wrap when typing reaches right margin' }).click();
    await button(page, 'Apply').click();
    await until(async () => (await env().rpc('app.settings')).commit.signOff, 'saved');
    assert.equal((await env().rpc('app.settings')).ui['commit.wrapOnTyping'], true);
    await until(() => button(page, 'Apply').isDisabled(), 'apply disabled again');
    await button(page, 'OK').click();
    await dialog(page).waitFor({ state: 'detached' });
  }, { project: shop() }));

test('设置：搜索能定位选项，非法输入不能确定', () =>
  open(async (page) => {
    await action(page, 'app.settings');
    await page.keyboard.type('protected branches');
    await until(async () => (await dialog(page).getByRole('treeitem').count()) <= 3, 'tree filtered');
    await page_(page, 'Git');
    const size = dialog(page).getByLabel(/larger than/).and(dialog(page).locator('input[inputmode=numeric]'));
    await size.fill('0');
    await size.press('Tab');
    await until(async () => (await button(page, 'OK').isDisabled()) || (await size.inputValue()) !== '0', 'invalid value rejected');
    await page.keyboard.press('Escape');
  }, { project: shop() }));

test('默认值与规格一致', () =>
  open(async (page) => {
    const s = await settings(page);
    assert.deepEqual([s.log.highlightMyCommits, s.log.showRefNames, s.log.branchClickAction, s.log.compactReferences], [true, false, 'none', true]);
    assert.deepEqual([s.git.updateMethod, s.git.saveChangesPolicy, s.git.warnAboutCrlf, s.git.warnAboutDetachedHead], ['merge', 'shelve', true, true]);
  }));

test('键位：修改、冲突移除、保存后立即生效并可切回默认方案', () =>
  open(async (page) => {
    await action(page, 'app.keymap');
    const search = dialog(page).getByPlaceholder('Search by name');
    await search.fill('Compact Mode');
    const row = () => page.locator('.set-key-row', { hasText: 'Compact Mode' });
    await row().dblclick();
    // 与“从磁盘重新加载”相同的组合键。
    await page.keyboard.press(mod === 'Meta' ? 'Meta+Alt+KeyY' : 'Control+Alt+KeyY');
    await dialog(page).getByText('Reload All from Disk').waitFor();
    await shot(page, 'keymap-conflict');
    await button(page, 'Remove').click();
    await until(async () => (await row().locator('kbd').count()) === 1, 'shortcut listed');
    await search.fill('Reload All');
    assert.equal(await page.locator('.set-key-row', { hasText: 'Reload All' }).locator('kbd').count(), 0);
    await button(page, 'OK').click();
    await dialog(page).waitFor({ state: 'detached' });

    const press = () => page.keyboard.press(mod === 'Meta' ? 'Meta+Alt+KeyY' : 'Control+Alt+KeyY');
    await press();
    await until(async () => (await settings(page)).appearance.compactMode, 'custom shortcut runs');
    await press();
    await until(async () => !(await settings(page)).appearance.compactMode, 'toggled back');

    await page.keyboard.press('Control+Backquote');
    await page.getByRole('option', { name: 'Keymap' }).or(page.getByRole('menuitem', { name: 'Keymap' })).first().click();
    await page.getByText(/^(macOS|Windows)$/).last().click();
    await until(async () => JSON.parse(Object.entries((await settings(page)).ui).find(([k]) => k.startsWith('keymap.'))[1]).custom === false, 'default scheme');
    await press();
    await page.waitForTimeout(200);
    assert.equal((await settings(page)).appearance.compactMode, false);
  }, { project: shop() }));

test('快速切换主题即时预览，取消后恢复', () =>
  open(async (page) => {
    const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
    await page.keyboard.press('Control+Backquote');
    await page.getByRole('option', { name: 'Theme', exact: true }).click();
    await page.getByRole('option', { name: 'Dark', exact: true }).hover();
    await until(async () => (await theme()) === 'dark', 'preview');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await until(async () => (await theme()) === 'light', 'restored');
  }, { project: shop() }));

test('Windows 主菜单：三种显示方式、键盘操作与补齐的菜单项', () =>
  open(async (page) => {
    await page.evaluate(async (root) => (await import('/src/services.ts')).services.openFile({ ref: { kind: 'worktree', root, path: 'README.md' } }), shop());
    await page.locator('.cm-editor').first().waitFor();
    await page.keyboard.press('Alt+Backslash');
    await page.locator('.menubar').waitFor();
    await page.locator('.menubar-item', { hasText: 'Git' }).hover();
    for (const t of ['Uncommitted Changes', 'Current File', 'Patch']) await page.getByRole('menuitem', { name: t }).first().waitFor();
    await page.getByRole('menuitem', { name: 'Uncommitted Changes' }).hover();
    for (const t of ['Shelve Silently', 'Show Git Stash']) await page.getByRole('menuitem', { name: t }).first().waitFor();
    await shot(page, 'win-menu');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.locator('.menubar').waitFor({ state: 'detached' });

    for (const [mode, rows] of [['toolbar', 1], ['separate', 2]]) {
      await page.evaluate(async (m) => (await import('/src/state/settings.ts')).setUiState('shell.mainMenu', m), mode);
      await page.locator('.menubar-fixed').waitFor();
      assert.equal(await page.locator('.titlebar').count(), rows);
      assert.equal(await page.locator('.winctl').count(), 1);
      await page.locator('.menubar-item', { hasText: 'File' }).click();
      await page.getByRole('menuitem', { name: 'Close Project' }).waitFor();
      await shot(page, `win-${mode}`);
      await page.keyboard.press('Escape');
      await page.getByRole('menuitem', { name: 'Close Project' }).waitFor({ state: 'detached' });
    }
  }, { project: shop(), platform: 'windows' }));

test('通知：同类替换、不再显示可恢复、时间线与建议分栏', () =>
  open(async (page) => {
    const send = (n) => page.evaluate(async (x) => (await import('/src/state/notifications.ts')).notify(x), n);
    await send({ key: 'k', title: 'First', dontShowAgain: 'demo' });
    await send({ key: 'k', title: 'Second', dontShowAgain: 'demo' });
    await page.locator('.noti-balloon', { hasText: 'Second' }).waitFor();
    assert.equal(await page.locator('.noti-balloon', { hasText: 'First' }).count(), 0);
    await page.locator('.noti-balloon').getByText("Don't show again").click();
    await send({ key: 'k', title: 'Third', dontShowAgain: 'demo' });
    await send({ title: 'Try this', suggestion: true });
    await action(page, 'toolWindow.notifications');
    const view = page.locator('[data-tool-window="notifications"]');
    await view.getByText('Try this').waitFor();
    assert.equal(await view.getByText('Third').count(), 0);
    assert.equal(await view.getByText('Suggestions', { exact: true }).count(), 1);
    await shot(page, 'notifications');

    await page.waitForTimeout(700);
    await action(page, 'app.settings');
    await page_(page, 'Confirmation');
    await dialog(page).getByRole('button', { name: /Ask Again|again/i }).first().click();
    await button(page, 'OK').click();
    await dialog(page).waitFor({ state: 'detached' });
    await send({ title: 'Fourth', dontShowAgain: 'demo' });
    await view.getByText('Fourth').waitFor();
  }, { project: shop() }));

test('界面状态：连续修改不丢失，窗口重载后保留', () =>
  open(async (page) => {
    await page.evaluate(async () => {
      const m = await import('/src/state/settings.ts');
      m.setUiState('shell.statusBar', false);
      // 紧接着的设置请求返回时，前一项还没有写到后端。
      await m.patchSettings({ appearance: { compactMode: true } });
    });
    assert.equal((await settings(page)).ui['shell.statusBar'], false);
    await until(async () => (await env().rpc('app.settings')).ui['shell.statusBar'] === false, 'saved');
    await page.reload();
    await page.locator('[data-tool-window="commit"]').waitFor({ timeout: 20000 });
    assert.equal(await page.locator('.statusbar').count(), 0);
    const h = (s) => page.locator(s).first().evaluate((e) => e.getBoundingClientRect().height);
    assert.equal(await h('.titlebar'), 32);
    await shot(page, 'compact');
  }, { project: shop() }));

test('工具窗口快捷键、最大化与焦点', () =>
  open(async (page) => {
    const commit = page.locator('[data-tool-window="commit"]');
    await page.keyboard.press(`${mod}+9`);
    await page.keyboard.press(`${mod}+0`);
    await until(() => commit.evaluate((e) => e.contains(document.activeElement)), 'commit focused');
    await page.keyboard.press(`${mod}+0`);
    await until(async () => !(await commit.isVisible()), 'hidden');
    await page.keyboard.press(`${mod}+0`);
    await until(() => commit.isVisible(), 'shown');
    await page.keyboard.press(`${mod}+Shift+Quote`);
    await until(async () => !(await page.locator('[data-tool-window="git"]').isVisible()), 'maximized');
    await page.keyboard.press(`${mod}+Shift+Quote`);
    await until(() => page.locator('[data-tool-window="git"]').isVisible(), 'restored');
  }, { project: shop() }));

test('Find Action：双击 Shift 打开并运行', () =>
  open(async (page) => {
    await page.keyboard.press('Shift');
    await page.keyboard.press('Shift');
    await page.getByPlaceholder('Type action name').waitFor();
    await page.keyboard.type('compact mode');
    await page.keyboard.press('Enter');
    await until(async () => (await settings(page)).appearance.compactMode, 'ran');
  }, { project: shop() }));

test('Find Action：中文界面可用英文名搜索', () =>
  open(async (page) => {
    const input = page.getByPlaceholder('输入操作名称');
    for (const [q, name] of [['compact mode', '紧凑模式'], ['directory mapp', '目录映射']]) {
      await action(page, 'app.findAction');
      await input.fill(q);
      await page.getByRole('option', { name }).first().waitFor();
      await page.keyboard.press('Escape');
      if (await input.isVisible()) await page.keyboard.press('Escape');
      await input.waitFor({ state: 'detached' });
    }
    await action(page, 'app.findAction');
    await input.fill('compact mode');
    await page.getByRole('option', { name: '紧凑模式' }).first().waitFor();
    await page.keyboard.press('Enter');
    await until(async () => (await settings(page)).appearance.compactMode, 'ran');
  }, { project: shop(), lang: 'zh' }));

test('Git ▸ 当前文件：条目与次序符合规格，没有打开的文件时隐藏', () =>
  open(async (page) => {
    const items = () => page.evaluate(async () => {
      const { mainMenu } = await import('/src/app/menu.ts');
      const { getAction, isActionEnabled } = await import('/src/actions/registry.ts');
      const m = mainMenu().find((x) => x.id === 'git').items.find((x) => x && x.text === 'Current File');
      return m?.submenu.map((id) => (id === '-' ? id : `${getAction(id).text()}${isActionEnabled(getAction(id)) ? '' : ' (off)'}`));
    });
    assert.equal(await items(), undefined);
    await page.evaluate(async (root) => (await import('/src/services.ts')).services.openFile({ ref: { root, path: 'README.md' } }), shop());
    await page.locator('[data-editor-area] .cm-content').first().waitFor();
    await until(async () => (await items())?.length, 'menu');
    const list = (await items()).map((t) => t.replace(' (off)', ''));
    assert.deepEqual(list, ['Commit File…', 'Add', '-', 'Annotate with Git Blame', 'Show Diff', 'Compare with Revision…', 'Compare with Branch or Tag…', '-', 'Show History', 'Show History for Selection…', '-', 'Rollback…']);
    await until(async () => (await items()).filter((t) => /^(Annotate|Show|Compare)/.test(t)).every((t) => !t.endsWith('(off)')), 'enabled');
  }, { project: shop() }));

test('项目弹窗：过长的路径省略中间，末级目录完整可见', async () => {
  const last = 'last-directory-name';
  const dir = path.join(env().dir, 'deep', ...Array.from({ length: 6 }, (_, i) => `a-rather-long-directory-name-${i}`), last);
  fs.mkdirSync(dir, { recursive: true });
  await open(async (page) => {
    await page.evaluate(async (p) => (await import('/src/state/project.ts')).useProject.setState((s) => ({ project: { ...s.project, path: p } })), dir);
    await page.locator('[data-project-widget]').click();
    const row = page.locator('.plist-path').filter({ hasText: last }).first();
    await row.waitFor();
    await shot(page, 'project-popup-long');
    const [head, tail] = await row.locator('> span').evaluateAll((l) =>
      l.map((e) => {
        const all = document.createRange();
        all.selectNodeContents(e);
        return { text: e.textContent, cut: all.getBoundingClientRect().width > e.getBoundingClientRect().width + 0.01 };
      }));
    assert.equal(tail.text, `/${last}`);
    assert.equal(tail.cut, false);
    assert.equal(head.cut, true);
  }, { project: shop() });
});

for (const platform of ['macos', 'windows'])
  test(`标题栏：窄窗口与超长分支名（${platform}）`, () =>
    open(async (page) => {
      await page.evaluate(async () => {
        const { useProject } = await import('/src/state/project.ts');
        const long = 'feature/a-very-long-branch-name-that-does-not-fit-into-the-toolbar-of-a-narrow-window';
        useProject.setState((s) => ({ repos: s.repos.map((r) => ({ ...r, state: 'rebasing', branch: null, rebase: { branch: long, current: 1, total: 2, stoppedForEdit: false } })) }));
      });
      for (const width of [640, 720, 800, 1000]) {
        await page.setViewportSize({ width, height: 600 });
        const bad = await page.locator('.titlebar').first().evaluate((bar) => {
          const list = [...bar.querySelectorAll('button')].filter((b) => b.offsetParent).map((b) => ({ name: b.getAttribute('aria-label') ?? b.textContent, r: b.getBoundingClientRect() }));
          const inner = [...bar.querySelectorAll('.widget > *')].map((e) => ({ name: 'inner', r: e.getBoundingClientRect(), box: e.parentElement.getBoundingClientRect() }));
          return [
            ...list.flatMap((a, i) => list.slice(i + 1).filter((b) => a.r.right > b.r.left + 0.5 && b.r.right > a.r.left + 0.5).map((b) => `${a.name} / ${b.name}`)),
            ...list.filter((a) => a.r.right > innerWidth + 0.5).map((a) => `${a.name} outside`),
            ...inner.filter((a) => a.r.right > a.box.right + 0.5).map(() => 'widget overflows'),
          ];
        });
        await shot(page, `titlebar-${platform}-${width}`);
        assert.deepEqual(bad, [], `width ${width}`);
      }
    }, { project: shop(), platform }));

test('桌面外壳：双击标题栏最大化，确认关闭时重复请求不叠加对话框', () =>
  open(async (page, ctx) => {
    // 以桌面端的方式加载页面，命令转给同一后端，其余只记录。
    await ctx.addInitScript(() => {
      const q = new URLSearchParams(location.search);
      const calls = (window.__calls = []);
      const handlers = {};
      let n = 0;
      window.__fire = (event) => Object.values(handlers).filter((h) => h.event === event).forEach((h) => h.fn({ event, id: 0, payload: null }));
      const callbacks = {};
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
      window.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
        transformCallback: (fn) => ((callbacks[++n] = fn), n),
        unregisterCallback() {},
        convertFileSrc: (p) => p,
        async invoke(cmd, args) {
          if (cmd === 'rpc') {
            const r = await fetch(`http://127.0.0.1:${q.get('dev')}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-token': q.get('token') }, body: JSON.stringify(args) });
            const j = await r.json();
            if ('err' in j) throw j.err;
            return j.ok;
          }
          calls.push(cmd);
          if (cmd === 'plugin:event|listen') return (handlers[++n] = { event: args.event, fn: callbacks[args.handler] }), n;
          if (cmd === 'list_windows') return [{ label: 'main', path: null, name: null, current: true }];
          return null;
        },
      };
    });
    await page.reload();
    await page.locator('.welcome').waitFor();
    const count = (cmd) => page.evaluate((c) => window.__calls.filter((x) => x === c).length, cmd);
    const bar = await page.locator('.titlebar').first().boundingBox();
    await page.mouse.dblclick(bar.x + bar.width / 2, bar.y + bar.height / 2);
    await until(async () => (await count('plugin:window|toggle_maximize')) === 1, 'maximized');
    assert.equal(await count('plugin:window|start_dragging'), 1, 'only the first press drags');

    // F5 等不能刷新页面。
    assert.equal(await page.evaluate(() => !window.dispatchEvent(new KeyboardEvent('keydown', { code: 'F5', key: 'F5', cancelable: true }))), true);

    await page.evaluate(async () => (await import('/src/state/tasks.ts')).useTasks.setState({ tasks: [{ id: 'x', title: 'Fetching', text: '', fraction: null }] }));
    for (let i = 0; i < 3; i++) await page.evaluate(() => window.__fire('tauri://close-requested'));
    await dialog(page).getByText('Fetching').waitFor();
    assert.equal(await page.getByRole('alertdialog').count(), 1);
    await button(page, 'Cancel').click();
    await until(async () => (await count('cancel_quit')) === 1, 'canceled');
    await page.evaluate(() => window.__fire('tauri://close-requested'));
    await button(page, 'Close').click();
    await until(async () => (await count('plugin:window|destroy')) === 1, 'closed');
  }, { platform: 'windows' }));

test('拖入补丁文件打开应用补丁', () =>
  open(async (page) => {
    const fs = await import('node:fs');
    const f = `${env().dir}/my change.patch`;
    fs.writeFileSync(f, 'diff --git a/new-by-patch.txt b/new-by-patch.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new-by-patch.txt\n@@ -0,0 +1 @@\n+hello\n');
    await page.evaluate(async (p) => (await import('/src/app/dropFolder.ts')).openDropped([p]), f);
    await dialog(page).getByText('new-by-patch.txt').first().waitFor();
    await page.keyboard.press('Escape');
  }, { project: shop() }));

for (const [name, o] of [['narrow-zh-dark', { lang: 'zh', theme: 'dark', viewport: { width: 760, height: 520 } }], ['win-zh', { lang: 'zh', platform: 'windows', viewport: { width: 1000, height: 640 } }]])
  test(`布局不溢出：${name}`, () =>
    open(async (page) => {
      await shot(page, name);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), true);
      const box = await page.locator('.titlebar').first().evaluate((e) => [...e.querySelectorAll('button')].filter((b) => b.offsetParent).every((b) => b.getBoundingClientRect().right <= innerWidth + 1));
      assert.equal(box, true, 'toolbar buttons stay inside the window');
      await action(page, 'app.settings');
      await dialog(page).waitFor();
      await shot(page, `${name}-settings`);
      const d = await dialog(page).boundingBox();
      assert.ok(d.x >= 0 && d.y >= 0 && d.x + d.width <= o.viewport.width && d.y + d.height <= o.viewport.height);
    }, { project: shop(), ...o }));
