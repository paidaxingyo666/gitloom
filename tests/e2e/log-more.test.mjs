// 日志：后退与前进、提示、比较标题、高亮条件、选项保持、多选操作的顺序、大量引用。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ALL, context, env, mac, mod, newRepo, open, until } from './log-lib.mjs';

const dialog = (ui) => ui.page.getByRole('dialog').or(ui.page.getByRole('alertdialog')).last();
const tabs = (ui) => ui.page.getByRole('tab').allInnerTexts();
const clean = (r) => (r.git('reset', '-q', '--hard'), r.git('clean', '-fdq'), r);
const at = async (ui, s) => until(async () => (await ui.selected()).join() === s, `选中 ${s}`);

describe('导航', () => {
  it('后退与前进：快捷键与鼠标侧键', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    for (const s of ['Add page 9', 'Add page 5', 'Initial commit']) {
      await ui.click(s);
      await at(ui, s);
    }
    const [back, forward] = mac ? ['Meta+BracketLeft', 'Meta+BracketRight'] : ['Control+Alt+ArrowLeft', 'Control+Alt+ArrowRight'];
    await ui.page.keyboard.press(back);
    await at(ui, 'Add page 5');
    await ui.page.keyboard.press(back);
    await at(ui, 'Add page 9');
    await ui.page.keyboard.press(forward);
    await at(ui, 'Add page 5');
    const side = (button) => ui.row('Add page 5').dispatchEvent('mouseup', { button, bubbles: true });
    await side(4);
    await at(ui, 'Initial commit');
    await side(3);
    await at(ui, 'Add page 5');
    // 选中新的提交后，原来的“前进”记录作废。
    await ui.click('Add page 2');
    await at(ui, 'Add page 2');
    await ui.page.keyboard.press(forward);
    await ui.page.waitForTimeout(150);
    await at(ui, 'Add page 2');
    assert.deepEqual(ui.errors, []);
  });

  it('修饰键加中键显示提交提示', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    await ui.row('Add page 5').locator('.log-author-cell').click({ button: 'middle', modifiers: [mac ? 'Control' : 'Alt'] });
    await at(ui, 'Add page 5');
    await ui.page.locator('.tooltip', { hasText: 'Add page 5' }).waitFor();
  });
});

describe('改动文件', () => {
  it('两种与本地比较的标签标题不同', async () => {
    const r = clean(newRepo());
    r.commit('Second', 'a.txt', '2\n');
    r.commit('Third', 'a.txt', '3\n');
    const ui = await open(r.name);
    await ui.click('Second');
    const file = ui.page.locator('.log-changes [role=treeitem]', { hasText: 'a.txt' });
    const hash = r.git('rev-parse', '--short=8', 'HEAD~1');
    r.git('checkout', '-q', '--', '.');
    for (const [item, title] of [['Compare with Local', `a.txt (${hash}) vs Local`], ['Compare Before with Local', `a.txt (before ${hash}) vs Local`]]) {
      await file.click({ button: 'right' });
      await ui.menu(item).click();
      await until(async () => (await tabs(ui)).some((t) => t.includes(title)), title);
    }
  });

  it('编辑源文件；只拣选所选更改', async () => {
    const r = clean(newRepo());
    r.git('checkout', '-q', '-b', 'side');
    for (const f of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(r.cwd, f), `${f}\n`);
    r.git('add', '-A');
    r.git('commit', '-q', '-m', 'Two files');
    r.git('checkout', '-q', 'main');
    // 用只记录参数的脚本充当外部编辑器，免得真的打开本机程序。
    const [editor, opened] = [path.join(env.dir, 'editor.sh'), path.join(env.dir, 'opened')];
    fs.writeFileSync(editor, `#!/bin/sh\nprintf '%s' "$1" > '${opened}'\n`, { mode: 0o755 });
    await env.rpc('app.patchSettings', { patch: { appearance: { externalEditor: `'${editor}' {file}` } } });
    const ui = await open(r.name);
    await ui.click('Add page 5');
    await ui.page.locator('.log-changes [role=treeitem]', { hasText: 'page5.ts' }).click({ button: 'right' });
    await ui.menu('Edit Source').click();
    await until(() => fs.readFileSync(opened, 'utf8') === path.join(r.cwd, 'src/pages/page5.ts'));
    await ui.click('Two files');
    await ui.page.locator('.log-changes [role=treeitem]', { hasText: 'a.txt' }).click({ button: 'right' });
    await ui.menu('Cherry-Pick Selected Changes').click();
    await ui.page.getByRole('dialog').getByRole('button', { name: 'OK' }).click();
    await until(() => fs.existsSync(path.join(r.cwd, 'a.txt')));
    assert.ok(!fs.existsSync(path.join(r.cwd, 'b.txt')));
    // 只带入工作区，不产生提交。
    assert.equal(r.git('log', '-1', '--format=%s'), 'Add date helper');
  });
});

describe('过滤与高亮', () => {
  it('用户名含正则特殊字符时按字面匹配', async () => {
    const r = clean(newRepo());
    const name = 'A.B (x) [y]* +c\\d$';
    r.git('-c', `user.name=${name}`, '-c', 'user.email=odd@example.com', 'commit', '-q', '--allow-empty', '-m', 'Odd author');
    r.git('-c', 'user.name=AxB x y', '-c', 'user.email=plain@example.com', 'commit', '-q', '--allow-empty', '-m', 'Plain author');
    const ui = await open(r.name);
    await ui.filter('user').click();
    await ui.page.getByRole('option', { name: 'Select…' }).click();
    const box = ui.page.locator('.log-multi-text');
    await box.fill(name);
    await box.press(`${mod}+Enter`);
    await ui.shows(['Odd author']);
  });

  it('我的提交、合并提交与当前分支：样式与失效条件', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    await ui.page.locator('.log-toolbar-right').getByLabel('View Options').click();
    const classes = async (s) => (await ui.row(s).getAttribute('class')).split(' ');
    const has = (s, c, want = true) => until(async () => (await classes(s)).includes(c) === want, `${s} ${c}=${want}`);
    for (const name of ['My Commits', 'Merge Commits', 'Current Branch']) if ((await ui.menu(name).getAttribute('aria-checked')) !== 'true') await ui.menu(name).click();
    await ui.page.keyboard.press('Escape');
    await has('Add page 9', 'log-mine', true);
    await has('Add page 10', 'log-mine', false);
    await has("Merge branch 'feature/discount'", 'log-gray');
    await has('Add page 10', 'log-cur');
    await has('支付：接入支付宝', 'log-cur', false);
    const style = (s, sel, p) => ui.row(s).locator(sel).evaluate((e, k) => getComputedStyle(e)[k], p);
    assert.ok(Number(await style('Add page 9', '.log-author', 'fontWeight')) >= 600);
    assert.ok(Number(await style('Add page 9', '.log-subject-text', 'fontWeight')) < 600);
    // 选中行不显示高亮。
    const gray = await style("Merge branch 'feature/discount'", '.log-subject-text', 'color');
    await ui.click("Merge branch 'feature/discount'");
    await until(async () => (await style("Merge branch 'feature/discount'", '.log-subject-text', 'color')) !== gray);
    await ui.click('Add page 9');
    await until(async () => Number(await style('Add page 9', '.log-author', 'fontWeight')) < 600);
    await ui.click('Add page 5');
    // 只看当前分支或自己时，相应的高亮没有意义。
    await ui.filter('branch').click();
    await ui.page.keyboard.type('HEAD');
    await ui.page.keyboard.press('Enter');
    await ui.shows(r.subjects('main', '--date-order'));
    await has('Add page 10', 'log-cur', false);
    await ui.page.locator('[data-filter=branch]').getByLabel('Clear').click();
    await has('Add page 10', 'log-cur');
    await ui.filter('user').click();
    await ui.page.getByRole('option', { name: 'me', exact: true }).click();
    await has('Add page 9', 'log-mine', false);
  });

  it('只有一个作者时不突出我的提交', async () => {
    const name = `log-solo-${process.pid}`;
    fs.mkdirSync(path.join(env.demo, name));
    env.git(name, 'init', '-q');
    env.git(name, 'commit', '-q', '--allow-empty', '-m', 'Alone');
    const ui = await open(name);
    await ui.page.waitForTimeout(500);
    assert.ok(!(await ui.row('Alone').getAttribute('class')).includes('log-mine'));
  });

  it('各显示选项在重启后保持', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    const names = ['Compact References View', 'Tag Names', 'Long Edges', 'Commit Timestamp', 'References on the Left', 'My Commits', 'Merge Commits', 'Current Branch'];
    const read = async () => {
      await ui.page.locator('.log-toolbar-right').getByLabel('View Options').click();
      const v = [];
      for (const n of names) v.push((await ui.menu(n).getAttribute('aria-checked')) === 'true');
      return v;
    };
    const before = await read();
    for (const n of names) await ui.menu(n).click();
    await ui.page.keyboard.press('Escape');
    await ui.page.waitForTimeout(700);
    await ui.page.reload();
    await ui.rows.first().waitFor();
    assert.deepEqual(await read(), before.map((v) => !v));
  });
});

describe('多选操作', () => {
  it('不论点选次序，拣选从旧到新，还原从新到旧', async () => {
    const r = clean(newRepo());
    const ui = await open(r.name);
    const both = async (a, b) => {
      await ui.click(a);
      await ui.click(b, { modifiers: [mod] });
      await until(async () => (await ui.selected()).length === 2);
    };
    await both('支付：接入微信支付', '支付：接入支付宝');
    await ui.page.locator('.log-toolbar-right').getByLabel('Cherry-Pick').click();
    await until(() => r.subjects('-2').join() === '支付：接入微信支付,支付：接入支付宝');
    await until(async () => (await ui.subjects())[0] === '支付：接入微信支付');
    await both('Add currency formatter', 'Add date helper');
    await ui.click('Add date helper', { button: 'right' });
    await ui.menu('Revert Commits').click();
    await until(async () => {
      const ok = dialog(ui).getByRole('button', { name: /OK|Revert|Commit/ }).first();
      if (await ok.isVisible()) await ok.click();
      return r.subjects('-2').join() === 'Revert "Add currency formatter",Revert "Add date helper"';
    });
  });

  it('改写消息与压缩后可撤销', async () => {
    const r = clean(newRepo());
    const head = r.git('rev-parse', 'HEAD');
    const ui = await open(r.name);
    const undo = async () => {
      await ui.page.getByRole('button', { name: 'Undo' }).last().click();
      await until(() => r.git('rev-parse', 'HEAD') === head, '撤销后回到原提交');
      await until(async () => (await ui.subjects())[0] === 'Add date helper');
    };
    await ui.click('Add currency formatter');
    await ui.page.keyboard.press('F2');
    const text = dialog(ui).locator('.cm-content, textarea').first();
    await text.click();
    await ui.page.keyboard.press(`${mod}+KeyA`);
    await ui.page.keyboard.type('Reworded');
    await dialog(ui).getByRole('button', { name: /OK|Reword/ }).first().click();
    await until(() => r.subjects('-2').join() === 'Add date helper,Reworded');
    await undo();
    await ui.click('Add currency formatter');
    await ui.click('Add date helper', { modifiers: [mod] });
    await ui.click('Add date helper', { button: 'right' });
    await ui.menu('Squash Commits…').click();
    await dialog(ui).getByRole('button', { name: /OK|Squash/ }).first().click();
    await until(() => r.git('rev-list', '--count', 'origin/main..main') === '1');
    await undo();
  });
});

it('同一提交上有上万个引用时仍可流畅使用', async () => {
  const r = clean(newRepo());
  const h = r.git('rev-parse', 'HEAD');
  const lines = Array.from({ length: 6000 }, (_, i) => `${h} refs/heads/bulk/b${i}\n${h} refs/remotes/origin/bulk/b${i}\n`).join('');
  fs.writeFileSync(path.join(r.cwd, '.git/packed-refs'), `# pack-refs with: peeled fully-peeled sorted \n${[...(lines + r.git('for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/remotes', 'refs/tags')).split('\n')].filter(Boolean).sort((a, b) => (a.slice(41) < b.slice(41) ? -1 : 1)).join('\n')}\n`);
  assert.ok(r.git('for-each-ref').split('\n').length > 12000);
  const ui = await open(r.name);
  await until(async () => (await ui.row('Add date helper').locator('.log-refs').count()) === 1, '引用标签出现', 30000);
  const t = Date.now();
  await ui.click('Add date helper');
  await ui.details.getByText('Add date helper').first().waitFor();
  const cost = Date.now() - t;
  console.log(`# 选中含 12000 个引用的提交：${cost} ms`);
  assert.ok(cost < 5000, `${cost} ms`);
  assert.deepEqual(ui.errors, []);
});
