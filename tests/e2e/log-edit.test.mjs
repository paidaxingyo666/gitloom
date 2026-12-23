// 日志：从提交菜单改写历史、合并文件三栏、仅移动的文件、标签标题、窄面板与出错后的重试。
// 环境变量同 log.test.mjs。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { chromium } from '@playwright/test';
import { browserExecutable, startEnv } from './env.mjs';

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
let env, browser, context, seq = 0;

before(async () => {
  env = await startEnv({ dir: process.env.GITLOOM_E2E_DIR, noBuild: !!process.env.GITLOOM_NO_BUILD });
  browser = await chromium.launch({ executablePath: browserExecutable() });
});
after(async () => {
  await browser?.close();
  env?.stop();
  if (env) fs.rmSync(env.dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await context?.close();
  context = await browser.newContext({ viewport: { width: 2000, height: 900 }, colorScheme: 'dark', locale: 'en-US' });
});

function newRepo() {
  const name = `edit-${process.pid}-${++seq}`;
  const cwd = path.join(env.demo, name);
  fs.cpSync(path.join(env.demo, 'shop-app'), cwd, { recursive: true });
  const git = (...a) => env.git(name, ...a);
  git('reset', '-q', '--hard');
  git('clean', '-fdq');
  const subjects = (...a) => git('log', '--format=%s', ...a).split('\n').filter(Boolean);
  return { name, cwd, git, subjects };
}

async function until(check, what = String(check), timeout = 8000) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      if (await check()) return;
      last = undefined;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw last ?? new Error(`等待超时：${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function open(name, query = {}) {
  const page = await context.newPage();
  const url = new URL(env.url);
  for (const [k, v] of Object.entries({ project: path.join(env.demo, name), ...query })) url.searchParams.set(k, v);
  await page.goto(url.href);
  const table = page.locator('.log-table:visible');
  const row = (t) => table.locator('.vl-row', { hasText: t }).first();
  await table.locator('.vl-row').first().waitFor();
  return {
    page, table, row,
    subjects: () => table.locator('.log-subject-text').allTextContents(),
    click: (t, o) => row(t).locator('.log-author-cell').click(o),
    menu: (t) => page.locator('[role=menu]').last().locator('[role^=menuitem]', { hasText: t }).first(),
    files: () => page.locator('.log-changes [role=treeitem]').allInnerTexts(),
    dialog: page.getByRole('dialog').or(page.getByRole('alertdialog')),
    tabs: () => page.getByRole('tab').allInnerTexts(),
  };
}

const ALL = ['HEAD', '--branches', '--remotes', '--tags', '--date-order'];

/** 让接下来的某个后端调用失败。 */
async function breakable(ctx) {
  const broken = new Set();
  await ctx.route('**/rpc', (route) => {
    const { cmd } = JSON.parse(route.request().postData() ?? '{}');
    if (!broken.has(cmd)) return route.continue();
    return route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ err: { code: 'git', message: `broken ${cmd}` } }) });
  });
  return broken;
}

describe('从日志改写历史', () => {
  it('撤销、丢弃、压缩与拣选后仓库与列表一致', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    await ui.click('支付：接入支付宝');
    await ui.page.locator('.log-toolbar-right').getByLabel('Cherry-Pick').click();
    await until(() => r.subjects('-1')[0] === '支付：接入支付宝');
    await until(async () => (await ui.subjects())[0] === '支付：接入支付宝');
    await ui.click('Add currency formatter');
    await ui.click('Add date helper', { modifiers: [mod] });
    await ui.click('Add date helper', { button: 'right' });
    await ui.menu('Squash Commits…').click();
    await ui.dialog.getByRole('button', { name: /OK|Squash/ }).first().click();
    await until(() => r.git('rev-list', '--count', 'origin/main..main') === '2');
    await until(async () => JSON.stringify(await ui.subjects()) === JSON.stringify(r.subjects(...ALL)));
    await ui.table.locator('.vl-row').nth(1).locator('.log-author-cell').click({ button: 'right' });
    await ui.menu('Drop Commit').click();
    await ui.dialog.getByRole('button', { name: /Drop|OK/ }).first().click({ timeout: 3000 }).catch(() => {});
    await until(() => r.git('rev-list', '--count', 'origin/main..main') === '1');
    await until(async () => JSON.stringify(await ui.subjects()) === JSON.stringify(r.subjects(...ALL)));
  });
});

describe('改动文件', () => {
  it('提取所选更改后直接跳到新提交，不提示找不到', async () => {
    const r = newRepo();
    for (const f of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(r.cwd, f), f);
    r.git('add', '-A');
    r.git('commit', '-q', '-m', 'Two files');
    const ui = await open(r.name);
    await ui.click('Two files');
    await ui.page.locator('.log-changes [role=treeitem]', { hasText: 'a.txt' }).click({ button: 'right' });
    await ui.menu('Extract Selected Changes').click();
    await ui.dialog.getByRole('button', { name: /OK|Extract|Commit/ }).first().click();
    await until(() => r.git('rev-list', '--count', 'origin/main..main') === '4');
    await until(async () => (await ui.table.locator('.vl-selected').count()) === 1 && JSON.stringify(await ui.subjects()) === JSON.stringify(r.subjects(...ALL)));
    assert.equal(await ui.page.getByText(/not found/).count(), 0);
  });

  it('合并时改过的文件三栏比较；可隐藏仅移动的文件；特殊文件名', async () => {
    const r = newRepo();
    try {
      r.git('merge', 'conflict/totals');
    } catch {
      // 预期冲突，下面手工解决。
    }
    fs.writeFileSync(path.join(r.cwd, 'src/order.ts'), 'export const merged = 1;\n');
    r.git('add', '-A');
    r.git('commit', '-q', '-m', 'Resolved merge');
    r.git('mv', 'src/util/date.ts', 'src/util/clock.ts');
    fs.writeFileSync(path.join(r.cwd, 'two\nlines "q".txt'), 'x\r\n');
    r.git('add', '-A');
    r.git('commit', '-q', '-m', 'Move only');
    const ui = await open(r.name);
    await ui.click('Move only');
    await until(async () => (await ui.files()).some((f) => f.includes('clock.ts')) && (await ui.files()).some((f) => f.includes('two␤lines "q".txt')));
    await ui.page.locator('.log-changes').getByLabel('View Options').click();
    await ui.menu('Moved without changes').click();
    await until(async () => (await ui.files()).length > 0 && !(await ui.files()).some((f) => f.includes('clock.ts')));
    await ui.page.keyboard.press('Escape');
    await ui.click('Resolved merge');
    const file = ui.page.locator('.log-changes [role=treeitem]', { hasText: 'order.ts' });
    await file.dblclick();
    const heads = [r.git('rev-parse', '--short=8', 'HEAD~1^1'), r.git('rev-parse', '--short=8', 'HEAD~1'), r.git('rev-parse', '--short=8', 'HEAD~1^2')];
    for (const h of heads) await ui.page.getByText(h, { exact: true }).first().waitFor();
    await until(async () => (await ui.page.locator('.cm-content:visible').evaluateAll((l) => l.filter((e) => !e.closest('[data-tool-window]')).length)) === 3);
  });
});

describe('标签与布局', () => {
  it('主标签标题随过滤与图选项变化；自定标题不变且重启后仍在', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    await ui.page.locator('.log-graph-options button').click();
    await ui.menu('First Parent').click();
    await ui.page.keyboard.press('Escape');
    await until(async () => (await ui.tabs()).some((t) => /^Log: /.test(t)));
    await ui.page.evaluate(async () => (await import('/src/services.ts')).services.openLogTab({ branches: ['main~2..main'] }, 'Update Info: now'));
    await until(async () => (await ui.subjects()).length === 2);
    await ui.page.locator('.log-text-filter:visible input').fill('date');
    await ui.page.keyboard.press('Enter');
    await until(async () => (await ui.subjects()).length === 1);
    assert.ok((await ui.tabs()).includes('Update Info: now'));
    await ui.page.waitForTimeout(700);
    await ui.page.reload();
    await ui.page.getByRole('tab', { name: 'Update Info: now' }).waitFor();
  });

  it('窄面板里标题仍占主要位置，标签不盖住标题', async () => {
    const r = newRepo();
    await context.close();
    context = await browser.newContext({ viewport: { width: 1100, height: 760 }, colorScheme: 'light', locale: 'en-US' });
    const ui = await open(r.name);
    await until(async () => (await ui.row('Apply tax rate').locator('.log-refs').count()) === 1);
    const m = await ui.row('Apply tax rate').evaluate((el) => {
      const box = (s) => el.querySelector(s).getBoundingClientRect();
      return { text: box('.log-subject-text'), refs: box('.log-refs'), table: el.closest('.vl-scroll').clientWidth, author: box('.log-author-cell').width };
    });
    assert.ok(m.text.right <= m.refs.left + 1, '标题与标签重叠');
    assert.ok(m.text.width > 40, `标题只剩 ${m.text.width}`);
    assert.ok(m.author <= 64);
  });
});

it('选中的提交被折叠后，再次展开时恢复选择', async () => {
  const r = newRepo();
  const ui = await open(r.name);
  const count = () => ui.table.locator('.vl-row').count();
  const selected = async () => (await ui.table.locator('.vl-selected .log-subject-text').allTextContents()).join();
  const total = await count();
  const cut = async (row) => {
    const box = await row.locator('.log-graph').boundingBox();
    await ui.page.mouse.click(box.x + 9.5, box.y + 1);
  };
  await ui.click('Add page 7');
  await cut(ui.row('Add page 5'));
  await until(async () => (await count()) < total);
  assert.equal(await selected(), '');
  await cut(ui.table.locator('.vl-row').filter({ has: ui.page.getByText('Add page 1', { exact: true }) }));
  await until(async () => (await count()) === total);
  await until(async () => (await selected()) === 'Add page 7');
});

describe('出错与重试', () => {
  it('打开、过滤与改动读取失败后都能恢复', async () => {
    const r = newRepo();
    const broken = await breakable(context);
    const ui = await open(r.name);
    const all = r.subjects(...ALL);
    const input = ui.page.locator('.log-text-filter input');
    broken.add('log.setFilter');
    await input.fill('page');
    await input.press('Enter');
    await ui.page.getByText('Error filtering commits').waitFor();
    broken.clear();
    // 失败后回到原来的条件，后端视图没有变化，列表也必须重新出现。
    await ui.page.getByText('Reset filters').click();
    await until(async () => JSON.stringify(await ui.subjects()) === JSON.stringify(all));
    broken.add('log.files');
    await ui.click('Add page 7');
    await ui.page.getByText('Error loading changes').waitFor();
    broken.clear();
    await ui.page.locator('.log-changes').getByText('Refresh').click();
    await until(async () => (await ui.files()).some((f) => f.includes('page7.ts')));
    broken.add('log.open');
    await ui.page.reload();
    await ui.page.getByText('Error loading commits').first().waitFor();
    broken.clear();
    await ui.table.getByText('Refresh').click();
    await until(async () => JSON.stringify(await ui.subjects()) === JSON.stringify(all));
  });

  it('Windows 键位', async () => {
    const r = newRepo();
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const ui = await open(r.name, { platform: 'windows' });
    await ui.click('Add page 9');
    await ui.page.keyboard.press('Control+ArrowDown');
    const selected = async () => (await ui.table.locator('.vl-selected .log-subject-text').allTextContents())[0];
    await until(async () => (await selected()) === 'Initial commit');
    await ui.page.keyboard.press('Control+Home');
    await until(async () => (await selected()) === 'Add date helper');
    await ui.page.keyboard.press('Control+Insert');
    await until(async () => (await ui.page.evaluate(() => navigator.clipboard.readText())).startsWith('Add date helper '));
    await ui.page.keyboard.press('Alt+F3');
    await ui.page.locator('.log-goto input').waitFor();
  });
});
