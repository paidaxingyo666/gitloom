// 日志：提交表、过滤、跳转、详情、改动文件、多标签与持久化。
// node --test tests/e2e/log.test.mjs（GITLOOM_VITE 复用已运行的 vite，GITLOOM_NO_BUILD 跳过后端构建，
// GITLOOM_E2E_DIR 指定数据目录，GITLOOM_SHOTS 指定截图目录）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { chromium } from '@playwright/test';
import { browserExecutable, startEnv } from './env.mjs';

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const mac = process.platform === 'darwin';
const shots = process.env.GITLOOM_SHOTS;
let env, browser, context, seq = 0;

before(async () => {
  if (shots) fs.mkdirSync(shots, { recursive: true });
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
  context = await browser.newContext({ viewport: { width: 2500, height: 900 }, colorScheme: 'dark', locale: 'en-US' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await env.rpc('app.patchSettings', {
    patch: { log: { showRefNames: false, compactReferences: true, labelsOnLeft: false, showLongEdges: false, sort: 'off', columns: ['subject', 'author', 'date'], showDetails: true, showDiffPreview: false, showChangesFromParents: false, showBranchesPanel: true } },
  });
});

/** 复制一份演示仓库，用例之间互不影响。 */
function newRepo() {
  const name = `log-${process.pid}-${++seq}`;
  fs.cpSync(path.join(env.demo, 'shop-app'), path.join(env.demo, name), { recursive: true });
  const git = (...a) => env.git(name, ...a);
  const commit = (message, file = 'extra.txt', text = message) => {
    fs.writeFileSync(path.join(env.demo, name, file), text);
    git('add', file);
    git('commit', '-q', '-m', message, '--', file);
    return git('rev-parse', 'HEAD');
  };
  const subjects = (...a) => git('log', '--format=%s', ...a).split('\n').filter(Boolean);
  return { name, git, commit, subjects, cwd: path.join(env.demo, name) };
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

async function open(name) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(env.url);
  url.searchParams.set('project', path.join(env.demo, name));
  await page.goto(url.href);
  const table = page.locator('.log-table');
  await table.locator('.vl-row').first().waitFor();
  const rows = table.locator('.vl-row');
  const row = (t) => rows.filter({ hasText: t }).first();
  const ui = {
    page, errors, table, rows, row,
    subjects: () => rows.locator('.log-subject-text').allTextContents(),
    selected: () => table.locator('.vl-selected .log-subject-text').allTextContents(),
    // 点在作者列，避开图元素与链接。
    click: (t, o) => row(t).locator('.log-author-cell').click(o),
    shows: (want, what) => until(async () => JSON.stringify(await ui.subjects()) === JSON.stringify(want), what ?? JSON.stringify(want)),
    menu: (t) => page.locator('[role=menu]').last().getByRole('menuitem', { name: t }).or(page.locator('[role=menu]').last().getByRole('menuitemcheckbox', { name: t })).first(),
    files: () => page.locator('.log-changes [role=treeitem]').allTextContents(),
    details: page.locator('.log-details'),
    filter: (id) => page.locator(`[data-filter="${id}"] button`).first(),
    shot: (n) => shots && page.screenshot({ path: path.join(shots, `${n}.png`) }),
  };
  return ui;
}

const ALL = ['HEAD', '--branches', '--remotes', '--tags', '--date-order'];

describe('提交表', () => {
  it('窄窗口改为上下排列，各栏内容仍可辨认', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    const width = (sel) => ui.page.locator(sel).evaluate((e) => e.getBoundingClientRect().width);
    await ui.click('Add page 9');
    for (const w of [640, 760, 1000]) {
      await ui.page.setViewportSize({ width: w, height: 700 });
      await until(async () => (await width('.log-details')) >= 120 && (await width('.log-changes')) >= 120, `${w} 宽时详情与改动文件`);
      // 标题的可用宽度约 10 个字符以上
      await until(async () => (await ui.row('Add page 9').locator('.log-subject-text').evaluate((e) => e.getBoundingClientRect().width)) >= 80, `${w} 宽时提交标题`);
      await ui.shot(`narrow-${w}`);
    }
    // 1000 宽时分支面板仍在，当前分支名不被传入传出计数盖住
    const badge = ui.page.locator('.log-branches [role=treeitem]', { has: ui.page.locator('.br-io') }).first();
    const covered = await badge.evaluate((row) => row.querySelector('.br-io').getBoundingClientRect().left < row.querySelector('.tr-text').getBoundingClientRect().right - 0.5);
    assert.equal(covered, false);
    // 很窄时分支面板收成竖条，点开后可用；变宽后恢复，不改动设置
    await ui.page.setViewportSize({ width: 640, height: 700 });
    await ui.page.locator('.log-branches').waitFor({ state: 'detached' });
    await ui.page.getByRole('button', { name: 'Show Git Branches' }).click();
    await ui.page.locator('.log-branches [role=treeitem]').first().waitFor();
    await ui.page.locator('.log-branches').getByRole('button', { name: /^Hide/ }).click();
    await ui.page.locator('.log-branches').waitFor({ state: 'detached' });
    await ui.page.setViewportSize({ width: 1400, height: 700 });
    await ui.page.locator('.log-branches').waitFor();
    assert.deepEqual(ui.errors, []);
  });

  it('内容与 git 一致；新提交后保持选择', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    await ui.shows(r.subjects(...ALL));
    await ui.click('Add page 9');
    await until(async () => (await ui.files()).some((f) => f.includes('page9.ts')));
    assert.match(await ui.details.innerText(), /Add page 9/);
    r.commit('Brand new commit');
    await until(async () => (await ui.subjects())[0] === 'Brand new commit');
    assert.deepEqual(await ui.selected(), ['Add page 9']);
    r.git('commit', '-q', '--amend', '-m', 'Amended commit', '--only');
    await until(async () => (await ui.subjects())[0] === 'Amended commit' && !(await ui.subjects()).includes('Brand new commit'));
    assert.deepEqual(ui.errors, []);
  });

  it('首屏之后载入全部历史，滚动到底仍能看到最早的提交', async () => {
    const name = 'log-big';
    const cwd = path.join(env.demo, name);
    fs.mkdirSync(cwd);
    env.git(name, 'init', '-q');
    const n = 6000;
    let stream = '';
    for (let i = 1; i <= n; i++) stream += `commit refs/heads/main\nmark :${i}\ncommitter Dev <dev@example.com> ${1700000000 + i * 60} +0000\ndata <<E\nCommit ${i}\nE\n${i > 1 ? `from :${i - 1}\n` : ''}\n`;
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['fast-import', '--quiet'], { cwd, input: stream });
    env.git(name, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    const ui = await open(name);
    assert.equal((await ui.subjects())[0], `Commit ${n}`);
    await ui.click(`Commit ${n - 3}`);
    // 完整历史就绪后选择仍在，End 到达最早的提交。
    await until(async () => (await ui.page.locator('.log-main .log-progress').innerHTML()) === '', '载入完成', 15000);
    assert.deepEqual(await ui.selected(), [`Commit ${n - 3}`]);
    await ui.page.keyboard.press('End');
    await until(async () => (await ui.selected())[0] === 'Commit 1');
    await ui.page.keyboard.press('Home');
    await until(async () => (await ui.selected())[0] === `Commit ${n}`);
    // 快速滚动停下后可见行都有内容。
    const box = ui.table.locator('.vl-scroll');
    for (const p of [0.2, 0.9, 0.4, 0.7]) await box.evaluate((el, v) => void (el.scrollTop = el.scrollHeight * v), p);
    await until(async () => {
      const s = await ui.subjects();
      return s.length > 10 && s.length === (await ui.rows.count()) && s.every((x) => /^Commit \d+$/.test(x));
    });
  });

  it('复制修订号与行文本，左右键在父子提交间移动', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    await ui.click('Add page 5');
    await ui.click('Add page 7', { modifiers: [mod] });
    await until(async () => (await ui.selected()).length === 2);
    await ui.page.keyboard.press(mac ? 'Meta+Alt+Shift+KeyC' : 'Control+Alt+Shift+KeyC');
    const hash = (s) => r.git('log', '--format=%H', `--grep=^${s}$`, 'main');
    await until(async () => (await ui.page.evaluate(() => navigator.clipboard.readText())) === `${hash('Add page 5')} ${hash('Add page 7')}`);
    await ui.page.keyboard.press(`${mod}+KeyC`);
    await until(async () => /^Add page 7 .+\nAdd page 5 .+$/.test(await ui.page.evaluate(() => navigator.clipboard.readText())));
    await ui.click('Add page 7');
    await ui.page.keyboard.press('ArrowRight');
    await until(async () => (await ui.selected())[0] === 'Add page 6');
    await ui.page.keyboard.press('ArrowLeft');
    await until(async () => (await ui.selected())[0] === 'Add page 7');
    // 合并提交有两个父提交，需要选择。
    await ui.click("Merge branch 'feature/discount'");
    await ui.page.keyboard.press('ArrowRight');
    await ui.page.getByText('Select Parent to Navigate').waitFor();
    await ui.page.keyboard.press('Enter');
    await until(async () => !(await ui.selected())[0].startsWith('Merge'));
  });

  it('列、折叠线性分支与长边', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    const total = await ui.rows.count();
    await ui.page.locator('.log-toolbar-right').getByLabel('View Options').click();
    await ui.menu('Columns').click();
    await ui.menu('Hash').click();
    const short = r.git('rev-parse', '--short=8', 'HEAD');
    await until(async () => (await ui.rows.first().innerText()).includes(short));
    await ui.page.keyboard.press('Escape');
    await ui.page.keyboard.press('Escape');
    await ui.page.locator('.log-graph-options button').click();
    await ui.menu('Collapse Linear Branches').click();
    await until(async () => (await ui.rows.count()) < total);
    await ui.page.locator('.log-graph-options button').click();
    await ui.menu('Expand Linear Branches').click();
    await until(async () => (await ui.rows.count()) === total);
    // 点击图中的节点之间的连线会折叠该段，且不改变选择。
    await ui.click('Initial commit');
    const cell = await ui.row('Add page 5').locator('.log-graph').boundingBox();
    await ui.page.mouse.click(cell.x + 9.5, cell.y + 2);
    await until(async () => (await ui.rows.count()) < total);
    assert.deepEqual(await ui.selected(), ['Initial commit']);
    await ui.page.locator('.log-graph-options button').click();
    await ui.menu('First Parent').click();
    await ui.page.keyboard.press('Escape');
    await ui.filter('branch').click();
    await ui.page.keyboard.type('HEAD');
    await ui.page.keyboard.press('Enter');
    await ui.shows(r.subjects('--first-parent', 'main'));
    // 重新打开后设置仍在。
    await ui.page.waitForTimeout(700);
    await ui.page.reload();
    await ui.rows.first().waitFor();
    await ui.shows(r.subjects('--first-parent', 'main'));
    assert.ok((await ui.rows.first().innerText()).includes(short));
  });
});

describe('过滤', () => {
  it('文本、正则与哈希', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    const input = ui.page.locator('.log-text-filter input');
    await ui.table.locator('.vl-scroll').focus();
    await ui.page.keyboard.press(`${mod}+KeyL`);
    await until(() => input.evaluate((el) => el === document.activeElement));
    await input.fill('PAGE 1');
    assert.equal((await ui.subjects()).length > 10, true, '输入时不应立即过滤');
    await input.press('Enter');
    await ui.shows(r.subjects(...ALL, '-i', '--grep=page 1'));
    await ui.page.locator('.log-text-filter').getByLabel('Regex').click();
    await input.fill('page (1|2)$');
    await input.press('Enter');
    await ui.shows(['Add page 2', 'Add page 1']);
    await ui.page.locator('.log-text-filter').getByLabel('Regex').click();
    await input.fill('no such text');
    await input.press('Enter');
    await ui.page.getByText('No commits matching filters').waitFor();
    await ui.shot('empty');
    await ui.page.getByText('Reset filters').click();
    await ui.shows(r.subjects(...ALL));
    const hash = r.git('rev-parse', '--short=9', 'HEAD~3');
    await input.fill(hash);
    await input.press('Enter');
    await ui.shows([r.git('log', '-1', '--format=%s', 'HEAD~3')]);
    await input.press('Escape');
    await ui.shows(r.subjects(...ALL));
    await ui.page.keyboard.press(`${mod}+KeyL`);
    await until(() => ui.table.evaluate((el) => el.contains(document.activeElement)));
  });

  it('分支、用户、日期', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    await ui.filter('branch').click();
    await ui.shot('branch-popup');
    await ui.page.keyboard.type('feature/pay');
    await ui.page.keyboard.press('Enter');
    await ui.shows(r.subjects('--date-order', 'feature/payment'));
    await ui.filter('branch').click();
    await ui.page.getByRole('option', { name: 'Select…' }).click();
    const box = ui.page.locator('.log-multi-text');
    await box.fill('origin/main..main');
    await box.press(`${mod}+Enter`);
    await ui.shows(r.subjects('origin/main..main'));
    await ui.page.locator('[data-filter=branch]').getByLabel('Clear').click();
    await ui.filter('user').click();
    await ui.page.getByRole('option', { name: 'me', exact: true }).click();
    await ui.shows(r.subjects(...ALL, `--author=${r.git('config', 'user.email')}`));
    await ui.filter('user').click();
    await ui.page.getByRole('option', { name: 'Select…' }).click();
    await box.fill('Han');
    await ui.page.locator('.log-multi-list').getByRole('option', { name: 'Han Meimei' }).waitFor();
    await box.press('Enter');
    await until(async () => (await box.inputValue()) === 'Han Meimei');
    await box.press(`${mod}+Enter`);
    await ui.shows(r.subjects(...ALL, '--author=Han Meimei'));
    await ui.page.locator('[data-filter=user]').getByLabel('Clear').click();
    await ui.filter('date').click();
    await ui.menu('Select…').click();
    const last = r.git('log', '-1', '--format=%cd', '--date=format-local:%Y-%m-%d', 'HEAD~8');
    await ui.page.getByRole('checkbox', { name: 'Before:' }).click();
    await ui.page.locator('input[type=date]').nth(1).fill(last);
    await ui.shot('period');
    await ui.page.getByRole('button', { name: 'OK' }).click();
    await ui.shows(r.subjects(...ALL, `--before=${last} 23:59:59`));
    await ui.filter('date').click();
    await ui.menu('Last 7 days').click();
    await until(async () => (await ui.subjects()).length === r.subjects(...ALL, '--since=7.days').length);
  });

  it('路径：多行输入、目录树与只看受影响的更改', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    await ui.filter('paths').click();
    await ui.menu('Select…').click();
    const box = ui.page.locator('.log-multi-text');
    await box.fill('src/order.ts');
    await box.press(`${mod}+Enter`);
    await ui.shows(r.subjects(...ALL, '--full-history', '--simplify-merges', '--', 'src/order.ts'));
    await ui.click('Rename http.ts to httpClient.ts');
    await until(async () => (await ui.files()).some((f) => f.includes('httpClient.ts')));
    await ui.page.locator('.log-changes').getByLabel('Show Only Affected Changes').click();
    await until(async () => !(await ui.files()).some((f) => f.includes('httpClient.ts')) && (await ui.files()).some((f) => f.includes('order.ts')));
    await ui.filter('paths').click();
    await ui.menu('Select in Tree…').click();
    const tree = ui.page.getByRole('dialog').getByRole('tree');
    await tree.getByRole('treeitem', { name: 'package.json' }).waitFor();
    await ui.shot('path-tree');
    await ui.page.getByRole('button', { name: 'Cancel' }).click();
  });
});

describe('跳转与标签', () => {
  it('转到哈希、分支；被过滤的提交可重置过滤后查看', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    await ui.click('Add page 9');
    await ui.page.keyboard.press(`${mod}+KeyF`);
    const input = ui.page.locator('.log-goto input');
    await input.fill('feature/pay');
    await ui.page.locator('.log-goto [role=option]').first().waitFor();
    await ui.shot('goto');
    await ui.page.keyboard.press('ArrowDown');
    await ui.page.keyboard.press('Enter');
    await until(async () => (await ui.selected())[0] === '支付：接入微信支付');
    await until(() => ui.table.evaluate((el) => el.contains(document.activeElement)));
    await ui.page.keyboard.press(`${mod}+KeyF`);
    await input.fill('zzz');
    await input.press('Enter');
    await ui.page.getByText("'zzz' does not look like a commit hash").first().waitFor();
    await ui.filter('branch').click();
    await ui.page.keyboard.type('HEAD');
    await ui.page.keyboard.press('Enter');
    await until(async () => !(await ui.subjects()).includes('支付：接入微信支付'));
    await ui.table.locator('.vl-scroll').focus();
    await ui.page.keyboard.press(`${mod}+KeyF`);
    await input.fill(r.git('rev-parse', 'feature/payment'));
    await input.press('Enter');
    await ui.page.getByText('View and reset filters').first().click();
    await until(async () => (await ui.selected())[0] === '支付：接入微信支付');
  });

  it('新标签复制过滤条件，重启后恢复，关闭后不再恢复', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    await ui.filter('branch').click();
    await ui.page.keyboard.type('feature/pay');
    await ui.page.keyboard.press('Enter');
    await ui.shows(r.subjects('--date-order', 'feature/payment'));
    await ui.table.locator('.vl-scroll').focus();
    await ui.page.getByLabel('Open New Git Log Tab').click();
    const tab = ui.page.getByRole('tab', { name: 'Log: feature/payment' }).last();
    await tab.waitFor();
    const visible = ui.page.locator('.log-table:visible');
    await until(async () => (await visible.locator('.vl-row').count()) === r.subjects('feature/payment').length);
    await ui.page.locator('.log-view:visible [data-filter=branch]').getByLabel('Clear').click();
    await until(async () => (await visible.locator('.vl-row').count()) === r.subjects(...ALL).length);
    await ui.page.locator('.log-view:visible .log-text-filter input').fill('alipay|支付宝');
    await ui.page.locator('.log-view:visible .log-text-filter').getByLabel('Regex').click();
    await ui.page.getByRole('tab', { name: 'Log: alipay|支付宝' }).waitFor();
    await ui.page.waitForTimeout(700);
    await ui.page.reload();
    await ui.page.getByRole('tab', { name: 'Log: alipay|支付宝' }).click();
    await until(async () => (await visible.locator('.log-subject-text').allTextContents()).join() === '支付：接入支付宝');
    await ui.page.getByRole('tab', { name: 'Log: alipay|支付宝' }).click({ button: 'middle' });
    await until(async () => (await ui.page.getByRole('tab', { name: /alipay/ }).count()) === 0);
    await ui.page.waitForTimeout(700);
    await ui.page.reload();
    await ui.rows.first().waitFor();
    assert.equal(await ui.page.getByRole('tab', { name: /alipay/ }).count(), 0);
  });
});

describe('改动与详情', () => {
  it('合并提交、多选合成与差异', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    await ui.click("Merge branch 'feature/discount'");
    await ui.page.getByText('No merged conflicts.').waitFor();
    await ui.page.getByText('Show changes to parents').click();
    await until(async () => (await ui.files()).filter((f) => f.includes('Changes to ')).length === 2);
    await ui.shot('parents');
    await ui.click('Validate discount rate');
    await until(async () => (await ui.files()).some((f) => f.includes('discount.ts')));
    await ui.click('Add discount calculation', { modifiers: ['Shift'] });
    await until(async () => (await ui.details.locator('.log-details-commit').count()) === 2);
    await ui.shot('multi');
    const file = ui.page.locator('.log-changes [role=treeitem]', { hasText: 'discount.ts' });
    await until(async () => (await file.count()) === 1);
    await file.dblclick();
    await ui.page.getByRole('tab', { name: /discount\.ts/ }).waitFor();
    await ui.shot('diff');
  });

  it('消息中的哈希与 fixup 前缀跳到目标提交', async () => {
    const r = newRepo();
    const target = r.git('rev-parse', 'HEAD~2');
    r.commit(`Refer\n\nSee ${target.slice(0, 10)} and deadbeef00 and https://example.com/a.`);
    r.commit('fixup! Refer');
    const ui = await open(r.name);
    await ui.click('Refer', {});
    await ui.click('fixup! Refer');
    await until(async () => (await ui.details.innerText()).includes('fixup!'));
    await ui.row('fixup! Refer').locator('a').click();
    await until(async () => (await ui.selected())[0] === 'Refer');
    const link = ui.details.locator('.log-message a', { hasText: target.slice(0, 10) });
    await link.waitFor();
    assert.equal(await ui.details.locator('.log-message a', { hasText: 'deadbeef00' }).count(), 0);
    assert.equal(await ui.details.locator('.log-message a', { hasText: 'https://' }).innerText(), 'https://example.com/a');
    await link.click();
    await until(async () => (await ui.selected())[0] === r.git('log', '-1', '--format=%s', target));
    await until(async () => /In \d+ branch/.test(await ui.details.innerText()));
  });

  it('右键菜单的次序与禁用条件，标签与还原写入仓库', async () => {
    const r = newRepo();
    r.git('reset', '-q', '--hard');
    const ui = await open(r.name);
    await ui.click('Add page 9', { button: 'right' });
    await ui.menu('Copy Revision Number').waitFor();
    await ui.shot('menu');
    const items = (await ui.page.locator('[role=menu] [role=menuitem]').allInnerTexts()).map((t) => t.split('\n')[0]);
    const order = ['Copy Revision Number', 'Create Patch…', 'Cherry-Pick', 'Show Repository at Revision', 'Compare with Local', 'Reset Current Branch to Here…', 'Revert Commit', 'Undo Commit…', 'Edit Commit Message…', 'Fixup…', 'Squash Into…', 'Drop Commit', 'Interactively Rebase from Here…', 'Push All up to Here…', 'New Branch…', 'New Tag…', 'Go to Child Commit', 'Go to Parent Commit'];
    assert.deepEqual(items.filter((i) => order.includes(i)), order);
    // 已推送到受保护分支的提交不能改写；不是最后一个提交不能撤销。
    for (const name of ['Undo Commit…', 'Edit Commit Message…', 'Drop Commit']) assert.equal(await ui.menu(name).getAttribute('aria-disabled'), 'true', name);
    await ui.page.keyboard.press('Escape');
    await ui.click("Merge branch 'feature/discount'", { button: 'right' });
    assert.equal(await ui.menu('Revert Commit').getAttribute('aria-disabled'), 'true');
    await ui.page.keyboard.press('Escape');
    await ui.click('Add date helper', { button: 'right' });
    assert.notEqual(await ui.menu('Edit Commit Message…').getAttribute('aria-disabled'), 'true');
    await ui.menu('New Tag…').click();
    await ui.page.getByRole('dialog').locator('input').first().fill('from-log');
    await ui.page.keyboard.press('Enter');
    await until(() => r.git('tag', '-l', 'from-log') === 'from-log');
    assert.equal(r.git('rev-parse', 'from-log'), r.git('rev-parse', 'HEAD'));
    await until(async () => (await ui.row('Add date helper').locator('.log-ref-icon path').count()) > 0);
    await ui.click('Add date helper', { button: 'right' });
    await ui.menu('Revert Commit').click();
    await until(() => r.git('log', '-1', '--format=%s').startsWith('Revert "Add date helper"'));
    await until(async () => (await ui.subjects())[0].startsWith('Revert "Add date helper"'));
  });

  it('差异预览与焦点循环', async () => {
    const r = newRepo();
    const ui = await open(r.name);
    await ui.click('Add page 5');
    await until(async () => (await ui.files()).some((f) => f.includes('page5.ts')));
    await ui.page.locator('.log-changes').getByLabel('View Options').click();
    await ui.menu('Show Diff Preview').click();
    await ui.page.keyboard.press('Escape');
    await ui.page.locator('.log-changes [role=treeitem]', { hasText: 'page5.ts' }).click();
    await ui.page.locator('.log-view .cm-content', { hasText: 'Page 5' }).first().waitFor();
    await ui.shot('preview');
    await ui.table.locator('.vl-scroll').focus();
    const where = () => ui.page.evaluate(() => {
      const a = document.activeElement;
      return a.closest('.log-text-filter') ? 'text' : a.closest('.log-table') ? 'table' : a.closest('.log-changes') ? 'changes' : a.closest('.log-branches') ? 'branches' : a.className;
    });
    const seen = [];
    for (let i = 0; i < 4; i++) {
      await ui.page.keyboard.press('Tab');
      seen.push(await where());
    }
    assert.deepEqual(seen, ['changes', 'text', 'branches', 'table']);
  });

  it('未拣选提交高亮在分支过滤变化后取消', async () => {
    const r = newRepo();
    r.git('reset', '-q', '--hard');
    r.git('cherry-pick', 'feature/payment~1');
    const ui = await open(r.name);
    await ui.filter('branch').click();
    await ui.page.keyboard.type('feature/pay');
    await ui.page.keyboard.press('Enter');
    await until(async () => (await ui.subjects()).length === r.subjects('feature/payment').length);
    await ui.page.locator('.log-toolbar-right').getByLabel('View Options').click();
    await ui.menu('Not Cherry-Picked Commits').click();
    await until(async () => (await ui.row('支付：接入支付宝').getAttribute('class')).includes('log-gray'));
    assert.ok(!(await ui.row('支付：接入微信支付').getAttribute('class')).includes('log-gray'));
    await ui.shot('cherry');
    await ui.page.locator('[data-filter=branch]').getByLabel('Clear').click();
    await ui.page.getByText(/Highlighting of non-picked commits/).first().waitFor();
  });

  it('多仓库：按时间归并，根列与仓库过滤', async () => {
    const ui = await open('.');
    await until(async () => (await ui.subjects()).includes('Use fmt') && (await ui.subjects()).includes('Add date helper'));
    assert.ok((await ui.table.locator('.log-root').count()) > 5);
    await ui.shot('multi-root');
    await ui.table.locator('.log-root').first().click();
    await ui.table.locator('.log-root-named').first().waitFor();
    await ui.filter('paths').click();
    await ui.menu('shop-api').click({ modifiers: [mod] });
    await ui.page.keyboard.press('Escape');
    const want = env.git('shop-api', 'log', '--format=%s', '--branches', '--remotes', '--date-order').split('\n');
    await ui.shows(want);
    assert.equal(await ui.filter('paths').innerText(), 'shop-api');
  });

  it('空仓库显示空状态', async () => {
    fs.mkdirSync(path.join(env.demo, 'log-empty'));
    env.git('log-empty', 'init', '-q');
    const page = await context.newPage();
    const url = new URL(env.url);
    url.searchParams.set('project', path.join(env.demo, 'log-empty'));
    await page.goto(url.href);
    await page.getByText('No changes committed.').waitFor();
    await page.getByText('Commit local changes').waitFor();
  });
});
